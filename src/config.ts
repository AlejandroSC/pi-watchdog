import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeRunNonce } from "./audit.ts";
import { cloneConfig, DEFAULT_CONFIG, mergeConfig, WATCHDOG_PROTOCOL_VERSION } from "./defaults.ts";
import { generateRunNonce } from "./state.ts";
import type { GuardConfig, GuardMode, SubagentRuntimeEnv } from "./types.ts";

export { cloneConfig, DEFAULT_CONFIG, mergeConfig } from "./defaults.ts";

export interface LoadConfigOptions {
  cwd?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  onWarning?: (msg: string) => void;
}

export interface ConfigSnapshot {
  config: GuardConfig;
  subEnv: SubagentRuntimeEnv;
  globalConfigPath: string;
  globalConfigHash: string | null;
  projectConfigPath: string;
  projectConfigHash: string | null;
}

const MAX_CONFIG_FILE_BYTES = 1024 * 1024;

function readJsonFile(
  filePath: string,
  onWarning?: (msg: string) => void
): { data: unknown; rawHash: string | null } {
  let rawHash: string | null = null;
  try {
    if (!fs.existsSync(filePath)) return { data: undefined, rawHash: null };
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      onWarning?.(`Ignored non-regular config file ${filePath}`);
      return { data: undefined, rawHash: null };
    }
    if (st.size > MAX_CONFIG_FILE_BYTES) {
      onWarning?.(`Ignored oversized config ${filePath} (${st.size} bytes > ${MAX_CONFIG_FILE_BYTES})`);
      return { data: undefined, rawHash: null };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    rawHash = createHash("sha256").update(raw).digest("hex");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      onWarning?.(`Ignored non-object config in ${filePath}`);
      return { data: undefined, rawHash };
    }
    return { data: parsed, rawHash };
  } catch (err) {
    onWarning?.(`Failed to load ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return { data: undefined, rawHash };
  }
}

export function getFileHashIfExists(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return createHash("sha256").update(raw).digest("hex");
  } catch {
    return null;
  }
}

export function getDefaultAuditLogPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".pi", "agent", "logs", "watchdog-audit.jsonl");
}

export function getDefaultRunDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".pi", "agent", "logs", "runs");
}

function isTruthyFlag(val: string | undefined): boolean {
  if (!val) return false;
  const normalized = val.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isFalsyFlag(val: string | undefined): boolean {
  if (!val) return false;
  const normalized = val.trim().toLowerCase();
  return normalized === "0" || normalized === "false" || normalized === "no";
}

function parseOptionalInt(val: string | undefined): number | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function readSubagentRuntimeEnv(
  env: Record<string, string | undefined> = process.env,
  homeDir = os.homedir(),
  onWarning?: (msg: string) => void
): SubagentRuntimeEnv {
  const protoRaw = env.PI_WATCHDOG_PROTOCOL_VERSION?.trim();
  let versionMismatch = false;
  if (protoRaw && protoRaw !== WATCHDOG_PROTOCOL_VERSION) {
    versionMismatch = true;
    onWarning?.(
      `pi-watchdog protocol version mismatch (parent=${protoRaw}, local=${WATCHDOG_PROTOCOL_VERSION}); degrading optional coordination cleanly.`
    );
  }

  // Read both PI_WATCHDOG_DEPTH / PI_SUBAGENT_DEPTH (interoperable with pi-subagents)
  const depth =
    parseOptionalInt(env.PI_WATCHDOG_DEPTH) ??
    parseOptionalInt(env.PI_SUBAGENT_DEPTH) ??
    0;

  const maxDepth =
    parseOptionalInt(env.PI_WATCHDOG_MAX_DEPTH) ??
    parseOptionalInt(env.PI_SUBAGENT_MAX_DEPTH);

  const envMode = env.PI_WATCHDOG_MODE?.trim().toLowerCase();
  const modeOverride: GuardMode | undefined =
    envMode === "observe" || envMode === "warn" || envMode === "on" || envMode === "off"
      ? (envMode as GuardMode)
      : undefined;
  if (envMode && modeOverride === undefined) {
    onWarning?.(`Ignored invalid PI_WATCHDOG_MODE: ${env.PI_WATCHDOG_MODE}`);
  }

  const rawRunNonce = env.PI_WATCHDOG_RUN_NONCE?.trim();
  const safeRunNonce = sanitizeRunNonce(rawRunNonce);
  if (rawRunNonce && safeRunNonce !== rawRunNonce) {
    onWarning?.(`Sanitized unsafe PI_WATCHDOG_RUN_NONCE to "${safeRunNonce || "(generated)"}"`);
  }
  const runNonce = safeRunNonce || generateRunNonce();
  const parentNonce = sanitizeRunNonce(env.PI_WATCHDOG_PARENT_NONCE) || undefined;
  const roleHint =
    env.PI_WATCHDOG_ROLE?.trim() || env.PI_SUBAGENT_ROLE?.trim() || undefined;
  const budgetTurns = parseOptionalInt(env.PI_WATCHDOG_BUDGET_TURNS);
  const runDir = env.PI_WATCHDOG_RUN_DIR?.trim() || getDefaultRunDir(homeDir);

  return {
    protocolVersion: protoRaw || WATCHDOG_PROTOCOL_VERSION,
    depth,
    maxDepth,
    modeOverride,
    runNonce,
    parentNonce,
    roleHint,
    budgetTurns,
    runDir,
    versionMismatch,
  };
}

export function loadConfigSnapshot(options: LoadConfigOptions = {}): ConfigSnapshot {
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const onWarning = options.onWarning;

  let config = cloneConfig(DEFAULT_CONFIG);

  const globalPath = path.join(homeDir, ".pi", "agent", "watchdog.json");
  const globalResult = readJsonFile(globalPath, onWarning);
  if (globalResult.data !== undefined) {
    config = mergeConfig(config, globalResult.data, onWarning);
  }

  const projectPath = path.join(cwd, ".pi", "watchdog.json");
  const projectResult = readJsonFile(projectPath, onWarning);
  if (projectResult.data !== undefined) {
    config = mergeConfig(config, projectResult.data, onWarning);
  }

  const subEnv = readSubagentRuntimeEnv(env, homeDir, onWarning);
  if (subEnv.modeOverride !== undefined) {
    config.mode = subEnv.modeOverride;
  }

  if (isTruthyFlag(env.PI_WATCHDOG_DISABLE_PROMPT)) {
    config.disablePrompt = true;
  } else if (isFalsyFlag(env.PI_WATCHDOG_DISABLE_PROMPT)) {
    config.disablePrompt = false;
  }

  const envLog = env.PI_WATCHDOG_LOG?.trim();
  if (envLog !== undefined && envLog !== "") {
    if (isTruthyFlag(envLog)) {
      config.auditLog = getDefaultAuditLogPath(homeDir);
    } else if (isFalsyFlag(envLog)) {
      config.auditLog = null;
    } else {
      config.auditLog = envLog;
    }
  } else if (config.auditLog === true) {
    config.auditLog = getDefaultAuditLogPath(homeDir);
  }

  if (subEnv.maxDepth !== undefined) {
    config.subagents.maxDepth = subEnv.maxDepth;
  }
  if (subEnv.budgetTurns !== undefined && subEnv.budgetTurns >= 1) {
    config.maxTurnsWarn =
      config.maxTurnsWarn > 0
        ? Math.min(config.maxTurnsWarn, subEnv.budgetTurns)
        : subEnv.budgetTurns;
  }

  return {
    config,
    subEnv,
    globalConfigPath: globalPath,
    globalConfigHash: globalResult.rawHash,
    projectConfigPath: projectPath,
    projectConfigHash: projectResult.rawHash,
  };
}

export function loadConfig(options: LoadConfigOptions = {}): GuardConfig {
  return loadConfigSnapshot(options).config;
}
