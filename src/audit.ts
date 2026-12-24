import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WATCHDOG_PROTOCOL_VERSION } from "./defaults.ts";
import { sha256Hex, type RunState } from "./state.ts";
import type { AuditEntry, AuditSink } from "./types.ts";

export function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedParent = path.resolve(parentDir);
  if (resolvedTarget === resolvedParent) return true;
  const relative = path.relative(resolvedParent, resolvedTarget);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function sanitizeSessionIdForFile(sessionKey: string | undefined): string {
  if (!sessionKey) return "";
  return sessionKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64);
}

export function resolveSafeAuditPath(
  configuredPath: string | boolean | null,
  cwd: string,
  homeDir = os.homedir(),
  onWarning?: (msg: string) => void,
  sessionKey?: string
): string | null {
  if (!configuredPath) return null;
  const safeSession = sanitizeSessionIdForFile(sessionKey);
  const defaultFileName = safeSession ? `watchdog-audit-${safeSession}.jsonl` : "watchdog-audit.jsonl";
  const safeFallback = path.join(homeDir, ".pi", "agent", "logs", defaultFileName);

  if (configuredPath === true) {
    return isPathInsideDir(safeFallback, cwd) ? null : safeFallback;
  }

  const trimmed = configuredPath.trim();
  if (!trimmed) return null;

  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;

  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(homeDir, expanded);
  const genericDefault = path.resolve(path.join(homeDir, ".pi", "agent", "logs", "watchdog-audit.jsonl"));

  if (resolved === genericDefault && safeSession) {
    return isPathInsideDir(safeFallback, cwd) ? null : safeFallback;
  }

  if (isPathInsideDir(resolved, cwd)) {
    onWarning?.(
      `Audit log path "${configuredPath}" is inside repo cwd; redirecting to "${safeFallback}" to prevent agent self-inspection.`
    );
    if (isPathInsideDir(safeFallback, cwd)) {
      return null;
    }
    return safeFallback;
  }

  return resolved;
}

export interface FileAuditSinkOptions {
  configuredPath: string | boolean | null;
  cwd: string;
  homeDir?: string;
  sessionKey?: string;
  maxBytes?: number;
  maxFiles?: number;
  maxAgeDays?: number;
  onWarning?: (msg: string) => void;
}

const WATCHDOG_AUDIT_FILE_RE = /^watchdog-audit(?:-[^/\\]+)?\.jsonl(?:\.1)?$/;

function getAuditBaseName(fileName: string): string {
  return fileName.endsWith(".1") ? fileName.slice(0, -2) : fileName;
}

function pruneAuditDirectory(
  logDir: string,
  activePath: string,
  maxFiles: number,
  maxAgeDays: number
): void {
  if (maxFiles <= 0 && maxAgeDays <= 0) return;
  try {
    const activeBase = path.basename(activePath);
    const activeRotated = `${activeBase}.1`;
    const entries = fs.readdirSync(logDir, { withFileTypes: true });
    const nowMs = Date.now();
    const maxAgeMs = maxAgeDays > 0 ? maxAgeDays * 24 * 60 * 60 * 1000 : 0;

    const groups = new Map<string, { mtimeMs: number; files: string[] }>();

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!WATCHDOG_AUDIT_FILE_RE.test(name)) continue;
      if (name === activeBase || name === activeRotated) continue;

      const full = path.join(logDir, name);
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }

      const ageMs = nowMs - st.mtimeMs;
      if (maxAgeMs > 0 && ageMs > maxAgeMs) {
        try {
          fs.unlinkSync(full);
        } catch {
          // ignore
        }
        continue;
      }

      const base = getAuditBaseName(name);
      const existing = groups.get(base);
      if (existing) {
        existing.mtimeMs = Math.max(existing.mtimeMs, st.mtimeMs);
        existing.files.push(full);
      } else {
        groups.set(base, { mtimeMs: st.mtimeMs, files: [full] });
      }
    }

    // Active file counts as 1 session slot when maxFiles > 0
    const allowedHistorical = maxFiles > 0 ? Math.max(0, maxFiles - 1) : Number.POSITIVE_INFINITY;
    if (groups.size <= allowedHistorical) return;

    const sorted = Array.from(groups.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = allowedHistorical; i < sorted.length; i++) {
      for (const filePath of sorted[i].files) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Non-fatal: never disrupt execution for log housekeeping
  }
}

export function createFileAuditSink(opts: FileAuditSinkOptions): AuditSink {
  const safePath = resolveSafeAuditPath(
    opts.configuredPath,
    opts.cwd,
    opts.homeDir ?? os.homedir(),
    opts.onWarning,
    opts.sessionKey
  );
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxFiles = opts.maxFiles ?? 20;
  const maxAgeDays = opts.maxAgeDays ?? 14;

  let fd: number | null = null;
  let bytesWritten = 0;
  let closed = false;
  let prunedOnOpen = false;
  let lastAuditTsMs = 0;

  const rotateFileOnDisk = (): void => {
    if (!safePath) return;
    const rotated = `${safePath}.1`;
    try {
      fs.renameSync(safePath, rotated);
    } catch {
      // Ignore rename failure
    }
    bytesWritten = 0;
  };

  const ensureOpen = (): number | null => {
    if (closed || !safePath) return null;
    if (fd !== null) return fd;
    try {
      const logDir = path.dirname(safePath);
      fs.mkdirSync(logDir, { recursive: true });
      if (!prunedOnOpen) {
        prunedOnOpen = true;
        pruneAuditDirectory(logDir, safePath, maxFiles, maxAgeDays);
      }
      try {
        bytesWritten = fs.existsSync(safePath) ? fs.statSync(safePath).size : 0;
      } catch {
        bytesWritten = 0;
      }
      if (maxBytes > 0 && bytesWritten >= maxBytes) {
        rotateFileOnDisk();
      }
      fd = fs.openSync(safePath, "a");
      return fd;
    } catch (err) {
      opts.onWarning?.(
        `Failed to open audit log "${safePath}": ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  };

  const rotateIfNeeded = (): void => {
    if (!safePath || fd === null || maxBytes <= 0 || bytesWritten < maxBytes) return;
    try {
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      rotateFileOnDisk();
    } catch {
      // Ignore rotation failure
    }
  };

  return {
    write(entry: AuditEntry): void {
      rotateIfNeeded();
      const handle = ensureOpen();
      if (handle === null) return;
      try {
        const parsedTs = Date.parse(entry.timestamp);
        const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
        const monoTsMs = Math.max(tsMs, lastAuditTsMs);
        lastAuditTsMs = monoTsMs;
        const line = JSON.stringify({
          timestamp: monoTsMs === tsMs ? entry.timestamp : new Date(monoTsMs).toISOString(),
          ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
          ...(entry.runNonce ? { runNonce: entry.runNonce } : {}),
          ...(entry.depth !== undefined ? { depth: entry.depth } : {}),
          mode: entry.mode,
          detector: entry.detector,
          tool: entry.tool,
          argsKey: entry.argsKey,
          ...(entry.targetPathHash ? { targetPathHash: entry.targetPathHash } : {}),
          action: entry.action,
          consecutiveBlocks: entry.consecutiveBlocks,
          totalBlocksInRun: entry.totalBlocksInRun,
          turnCount: entry.turnCount,
          ...(entry.nested ? { nested: true } : {}),
        });
        const payload = line + "\n";
        fs.writeSync(handle, payload);
        bytesWritten += Buffer.byteLength(payload, "utf8");
      } catch {
        // Never allow audit failures to disrupt tool execution.
      }
    },
    close(): void {
      closed = true;
      if (fd !== null) {
        try {
          fs.fsyncSync(fd);
        } catch {
          // ignore fsync failure on close
        }
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
        fd = null;
      }
    },
  };
}

export function sanitizeRunNonce(runNonce: string | undefined): string {
  if (!runNonce) return "";
  const cleaned = runNonce
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  return cleaned;
}

export function resolveSafeRunNonceDir(runDir: string, runNonce: string): string | null {
  if (!runDir || !runNonce) return null;
  if (runNonce === "." || runNonce === ".." || /[\/\\]/.test(runNonce)) return null;
  const safeNonce = sanitizeRunNonce(runNonce);
  if (!safeNonce || safeNonce !== runNonce.trim()) return null;
  const resolvedBase = path.resolve(runDir);
  const resolvedDir = path.resolve(resolvedBase, safeNonce);
  if (resolvedDir === resolvedBase || !isPathInsideDir(resolvedDir, resolvedBase)) {
    return null;
  }
  return resolvedDir;
}

export function formatOneLineTripSummary(state: RunState, depth = 0): string {
  const status = state.tripped ? "tripped" : state.totalBlocksInRun > 0 ? "blocked" : "ok";
  const detector = sanitizeRunNonce(state.lastTripDetector) || "none";
  const nonce = sanitizeRunNonce(state.runNonce) || "unknown";
  return `[WATCHDOG_SUMMARY v=${WATCHDOG_PROTOCOL_VERSION} nonce=${nonce} depth=${depth} status=${status} blocks=${state.totalBlocksInRun} turns=${state.turnCount} detector=${detector}]`;
}

export interface RunCoordinationOptions {
  runDir: string;
  runNonce: string;
  cwd: string;
  workerId?: string;
}

export interface PruneRunDirsOptions {
  maxAgeMs?: number;
  maxDirs?: number;
  keepNonces?: string[];
  nowMs?: number;
}

const KNOWN_RUN_DIR_FILE_RE =
  /^(?:summary(?:-[a-zA-Z0-9._-]+)?\.json|cancel|summary\.lock|summary\.[a-zA-Z0-9._-]+\.tmp)$/;

let atomicTempSeq = 0;

function sleepSyncMs(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // fallback wait
    }
  }
}

function writeAtomicFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  const tmpPath = path.join(dir, `summary.${process.pid}.${++atomicTempSeq}.${rand}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function withAdvisoryLock(lockPath: string, fn: () => void): boolean {
  const maxWaitMs = 50;
  const staleLockMs = 5000;
  const start = Date.now();
  let lockFd: number | null = null;

  while (lockFd === null) {
    try {
      lockFd = fs.openSync(lockPath, "wx");
      break;
    } catch (err) {
      const code = err && typeof err === "object" ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "EEXIST") {
        return false;
      }
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleLockMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock released concurrently; retry
        continue;
      }
      if (Date.now() - start >= maxWaitMs) {
        return false;
      }
      sleepSyncMs(2);
    }
  }

  try {
    fn();
    return true;
  } finally {
    try {
      fs.closeSync(lockFd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

export function pruneStaleRunDirs(
  runDir: string,
  cwd: string,
  opts: PruneRunDirsOptions = {}
): void {
  if (!runDir || isPathInsideDir(runDir, cwd)) return;
  try {
    if (!fs.existsSync(runDir)) return;
    const maxAgeMs = opts.maxAgeMs ?? 24 * 60 * 60 * 1000;
    const maxDirs = opts.maxDirs ?? 50;
    const keep = new Set((opts.keepNonces ?? []).filter(Boolean));
    const nowMs = opts.nowMs ?? Date.now();

    const entries = fs.readdirSync(runDir, { withFileTypes: true });
    const candidates: Array<{ dirPath: string; mtimeMs: number }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (keep.has(entry.name)) continue;

      const subPath = path.join(runDir, entry.name);
      if (isPathInsideDir(cwd, subPath)) continue;
      let st: fs.Stats;
      let children: string[];
      try {
        st = fs.statSync(subPath);
        children = fs.readdirSync(subPath);
      } catch {
        continue;
      }

      // Only prune empty dirs or dirs containing solely pi-watchdog coordination artifacts
      if (children.some((c) => !KNOWN_RUN_DIR_FILE_RE.test(c))) {
        continue;
      }

      // Never prune a run directory with an active coordination lock
      if (children.includes("summary.lock")) {
        try {
          const lockSt = fs.statSync(path.join(subPath, "summary.lock"));
          const lockAge = Math.max(0, nowMs - lockSt.mtimeMs);
          if (lockSt.mtimeMs > nowMs || lockAge < 10_000) {
            continue;
          }
        } catch {
          // ignore
        }
      }

      let latestMtime = st.mtimeMs;
      for (const child of children) {
        try {
          const cst = fs.statSync(path.join(subPath, child));
          if (cst.mtimeMs > latestMtime) latestMtime = cst.mtimeMs;
        } catch {
          // ignore
        }
      }

      if (maxAgeMs > 0 && nowMs - latestMtime > maxAgeMs) {
        try {
          fs.rmSync(subPath, { recursive: true, force: true });
        } catch {
          // ignore
        }
        continue;
      }

      candidates.push({ dirPath: subPath, mtimeMs: latestMtime });
    }

    if (maxDirs > 0 && candidates.length > maxDirs) {
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = maxDirs; i < candidates.length; i++) {
        try {
          fs.rmSync(candidates[i].dirPath, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

export function isNonceCancelled(opts: RunCoordinationOptions): boolean {
  if (!opts.runDir || !opts.runNonce) return false;
  if (isPathInsideDir(opts.runDir, opts.cwd)) return false;
  const dir = resolveSafeRunNonceDir(opts.runDir, opts.runNonce);
  if (!dir) return false;
  try {
    const cancelPath = path.join(dir, "cancel");
    return fs.existsSync(cancelPath);
  } catch {
    return false;
  }
}

export function writeAtomicCancelSentinel(opts: RunCoordinationOptions, reason = "abort"): void {
  if (!opts.runDir || !opts.runNonce) return;
  if (isPathInsideDir(opts.runDir, opts.cwd)) return;
  const dir = resolveSafeRunNonceDir(opts.runDir, opts.runNonce);
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeAtomicFileSync(path.join(dir, "cancel"), `${reason.trim() || "abort"}\n`);
  } catch {
    // Non-fatal
  }
}

interface WorkerSummaryRecord {
  workerId: string;
  depth: number;
  tripped: boolean;
  totalBlocksInRun: number;
  turnCount: number;
  lastTripDetector?: string;
  summaryLine: string;
  updatedAt: string;
}

export function writeAtomicRunTripSummary(
  opts: RunCoordinationOptions,
  state: RunState,
  depth = 0
): void {
  if (!opts.runDir || !opts.runNonce) return;
  if (isPathInsideDir(opts.runDir, opts.cwd)) return;
  const dir = resolveSafeRunNonceDir(opts.runDir, opts.runNonce);
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });

    const safeWorkerId = sanitizeSessionIdForFile(opts.workerId) || `p${process.pid}-d${depth}`;
    const summaryLine = formatOneLineTripSummary(state, depth);
    const updatedAt = new Date().toISOString();
    const hashedSession = state.sessionKey ? sha256Hex(state.sessionKey).slice(0, 16) : undefined;

    const workerRecord: WorkerSummaryRecord = {
      workerId: safeWorkerId,
      depth,
      tripped: state.tripped,
      totalBlocksInRun: state.totalBlocksInRun,
      turnCount: state.turnCount,
      lastTripDetector: state.lastTripDetector,
      summaryLine,
      updatedAt,
    };

    // 1. Always write lock-free per-worker atomic shard so concurrent siblings never drop data
    const shardPath = path.join(dir, `summary-${safeWorkerId}.json`);
    writeAtomicFileSync(
      shardPath,
      JSON.stringify({
        version: WATCHDOG_PROTOCOL_VERSION,
        runNonce: opts.runNonce,
        ...(hashedSession ? { sessionKey: hashedSession } : {}),
        ...workerRecord,
      }) + "\n"
    );

    // 2. Merge monotonically into shared summary.json under an exclusive O_EXCL advisory lock
    const target = path.join(dir, "summary.json");
    const lockPath = path.join(dir, "summary.lock");
    withAdvisoryLock(lockPath, () => {
      let prev: Record<string, unknown> | null = null;
      if (fs.existsSync(target)) {
        try {
          const raw = fs.readFileSync(target, "utf8");
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            prev = parsed as Record<string, unknown>;
          }
        } catch {
          prev = null;
        }
      }

      const workersMap: Record<string, WorkerSummaryRecord> = {};
      if (prev?.workers && typeof prev.workers === "object" && !Array.isArray(prev.workers)) {
        for (const [k, v] of Object.entries(prev.workers as Record<string, unknown>)) {
          if (v && typeof v === "object") {
            workersMap[k] = v as WorkerSummaryRecord;
          }
        }
      }
      // Sweep per-worker shard files so any concurrent worker that hit lock wait is still merged cleanly
      try {
        for (const entryName of fs.readdirSync(dir)) {
          if (!/^summary-[a-zA-Z0-9._-]+\.json$/.test(entryName)) continue;
          try {
            const shardParsed = JSON.parse(fs.readFileSync(path.join(dir, entryName), "utf8"));
            if (
              shardParsed &&
              typeof shardParsed === "object" &&
              typeof shardParsed.workerId === "string"
            ) {
              const existing = workersMap[shardParsed.workerId];
              const incomingBlocks =
                typeof shardParsed.totalBlocksInRun === "number" ? shardParsed.totalBlocksInRun : 0;
              if (
                !existing ||
                Boolean(shardParsed.tripped) !== existing.tripped ||
                incomingBlocks >= (existing.totalBlocksInRun || 0)
              ) {
                const keepExistingTripped = Boolean(existing?.tripped) && !Boolean(shardParsed.tripped);
                workersMap[shardParsed.workerId] = {
                  workerId: shardParsed.workerId,
                  depth: typeof shardParsed.depth === "number" ? shardParsed.depth : 0,
                  tripped: Boolean(existing?.tripped) || Boolean(shardParsed.tripped),
                  totalBlocksInRun: Math.max(existing?.totalBlocksInRun || 0, incomingBlocks),
                  turnCount: Math.max(
                    existing?.turnCount || 0,
                    typeof shardParsed.turnCount === "number" ? shardParsed.turnCount : 0
                  ),
                  lastTripDetector: keepExistingTripped
                    ? existing?.lastTripDetector
                    : (shardParsed.lastTripDetector ?? existing?.lastTripDetector),
                  summaryLine: keepExistingTripped
                    ? (existing?.summaryLine ?? "")
                    : typeof shardParsed.summaryLine === "string"
                      ? shardParsed.summaryLine
                      : existing?.summaryLine ?? "",
                  updatedAt:
                    typeof shardParsed.updatedAt === "string"
                      ? shardParsed.updatedAt
                      : existing?.updatedAt ?? updatedAt,
                };
              }
            }
          } catch {
            // ignore partially written or unrelated shard
          }
        }
      } catch {
        // ignore readdir failure
      }
      const existingSelf = workersMap[safeWorkerId];
      const keepSelfTripped = Boolean(existingSelf?.tripped) && !workerRecord.tripped;
      workersMap[safeWorkerId] = keepSelfTripped
        ? {
            ...workerRecord,
            tripped: true,
            totalBlocksInRun: Math.max(existingSelf.totalBlocksInRun || 0, workerRecord.totalBlocksInRun),
            turnCount: Math.max(existingSelf.turnCount || 0, workerRecord.turnCount),
            lastTripDetector: existingSelf.lastTripDetector ?? workerRecord.lastTripDetector,
            summaryLine: existingSelf.summaryLine || workerRecord.summaryLine,
          }
        : workerRecord;

      const workerList = Object.values(workersMap);
      const anyTripped = Boolean(prev?.tripped) || workerList.some((w) => w.tripped);
      const summedBlocks = workerList.reduce((acc, w) => acc + (w.totalBlocksInRun || 0), 0);
      const prevBlocks = typeof prev?.totalBlocksInRun === "number" ? prev.totalBlocksInRun : 0;
      const mergedBlocks = Math.max(summedBlocks, prevBlocks, state.totalBlocksInRun);
      const mergedTurns = Math.max(
        typeof prev?.turnCount === "number" ? prev.turnCount : 0,
        state.turnCount,
        ...workerList.map((w) => w.turnCount || 0)
      );
      const trippedWorker = anyTripped ? workerList.find((w) => w.tripped) : undefined;
      const keepPrevTrippedContext = Boolean(prev?.tripped) && !state.tripped;
      const prevDet = typeof prev?.lastTripDetector === "string" ? prev.lastTripDetector : undefined;
      const mergedDetector = keepPrevTrippedContext
        ? (prevDet ?? trippedWorker?.lastTripDetector ?? state.lastTripDetector)
        : state.tripped
          ? state.lastTripDetector
          : (trippedWorker?.lastTripDetector ?? state.lastTripDetector ?? prevDet);
      const mergedSummaryLine = keepPrevTrippedContext && typeof prev?.summaryLine === "string"
        ? prev.summaryLine
        : !state.tripped && trippedWorker?.summaryLine
          ? trippedWorker.summaryLine
          : summaryLine;
      const mergedPayload = JSON.stringify({
        version: WATCHDOG_PROTOCOL_VERSION,
        runNonce: opts.runNonce,
        sessionKey: hashedSession ?? (typeof prev?.sessionKey === "string" ? prev.sessionKey : undefined),
        depth,
        tripped: anyTripped,
        totalBlocksInRun: mergedBlocks,
        turnCount: mergedTurns,
        lastTripDetector: mergedDetector,
        summaryLine: mergedSummaryLine,
        updatedAt,
        workers: workersMap,
      });
      writeAtomicFileSync(target, mergedPayload + "\n");
    });
  } catch {
    // Non-fatal: never interrupt agent execution for coordination writes
  }
}
