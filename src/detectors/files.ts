import { extractFilePathFromInput, normalizeTargetPath } from "../state.ts";
import {
  computeReadSliceKey,
  estimateReadBytes,
  hasReadLimit,
  isFullReadInput,
  resolvePathForFs,
  type Detector,
  type DetectorContext,
} from "./types.ts";

function extractEditFields(input: Record<string, unknown>): { oldText?: string; newText?: string } {
  const oldText =
    typeof input.oldText === "string"
      ? input.oldText
      : typeof input.old_string === "string"
        ? input.old_string
        : typeof input.search === "string"
          ? input.search
          : undefined;

  const newText =
    typeof input.newText === "string"
      ? input.newText
      : typeof input.new_string === "string"
        ? input.new_string
        : typeof input.replace === "string"
          ? input.replace
          : undefined;

  return { oldText, newText };
}

export const writeNoopDetector: Detector = {
  id: "write-noop",
  check(ctx: DetectorContext) {
    const tool = ctx.current.tool;
    if (tool !== "write" && tool !== "edit") return null;

    if (tool === "edit") {
      const { oldText, newText } = extractEditFields(ctx.input);
      if (oldText !== undefined && newText !== undefined && oldText === newText) {
        return {
          detector: "write-noop",
          action: "block",
          detail: { summary: "Edit oldText equals newText (no-op edit)." },
        };
      }
    }

    const rawPath = extractFilePathFromInput(ctx.input);
    if (!rawPath) return null;
    const normPath = normalizeTargetPath(rawPath, ctx.cwd);
    const absPath = resolvePathForFs(rawPath, ctx.cwd);

    let nextContent: string | null = null;
    let currentContent: string | null = null;

    if (ctx.fs.readFileSync) {
      try {
        currentContent = ctx.fs.readFileSync(absPath);
      } catch {
        currentContent = null;
      }
    }

    if (tool === "write") {
      if (typeof ctx.input.content === "string") {
        nextContent = ctx.input.content;
      } else if (typeof ctx.input.text === "string") {
        nextContent = ctx.input.text;
      }
    } else if (tool === "edit" && currentContent !== null) {
      const { oldText, newText } = extractEditFields(ctx.input);
      if (oldText !== undefined && newText !== undefined && currentContent.includes(oldText)) {
        const isReplaceAll =
          ctx.input.replaceAll === true ||
          ctx.input.replace_all === true ||
          ctx.input.all === true;
        nextContent = isReplaceAll
          ? currentContent.split(oldText).join(newText)
          : currentContent.replace(oldText, () => newText);
      }
    }

    if (nextContent === null) return null;

    const nextHash = ctx.hasher(nextContent);
    if (currentContent !== null && nextHash === ctx.hasher(currentContent)) {
      return {
        detector: "write-noop",
        action: "block",
        detail: {
          path: normPath,
          summary: `Content for "${normPath}" is identical to the current file (no-op).`,
        },
      };
    }

    // Allow one clean revert (A -> B -> A), block ping-pong oscillation (A -> B -> A -> B)
    const historyList = ctx.state.writeHistoryByPath.get(normPath);
    if (historyList && historyList.length >= 3) {
      const last = historyList[historyList.length - 1];
      if (last.contentHash !== nextHash) {
        const priorMatchIdx = historyList.findIndex((entry) => entry.contentHash === nextHash);
        if (priorMatchIdx >= 0) {
          const priorSeenCount = historyList.filter((entry) => entry.contentHash === nextHash).length;
          const beforeSet = new Set(historyList.slice(0, priorMatchIdx).map((e) => e.contentHash));
          const hasAlternatingCycle = historyList
            .slice(priorMatchIdx + 1)
            .some((entry) => beforeSet.has(entry.contentHash));
          if (priorSeenCount >= 2 || hasAlternatingCycle) {
            return {
              detector: "write-noop",
              action: "block",
              detail: {
                path: normPath,
                summary: `Write/edit oscillates "${normPath}" back and forth between earlier states.`,
              },
            };
          }
        }
      }
    }

    return null;
  },
};

export const readOffsetDetector: Detector = {
  id: "read-offset",
  check(ctx: DetectorContext) {
    if (ctx.current.tool !== "read") return null;
    if (!ctx.fs.statSync) return null;

    const rawPath = extractFilePathFromInput(ctx.input);
    if (!rawPath) return null;

    const absPath = resolvePathForFs(rawPath, ctx.cwd);
    let fileSize = 0;
    let mtimeMs: number | undefined;
    try {
      const st = ctx.fs.statSync(absPath);
      if (!st || !st.isFile || st.size <= 0) return null;
      fileSize = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      return null;
    }

    const normPath = normalizeTargetPath(rawPath, ctx.cwd);
    const prev = ctx.state.readCoverageByPath.get(normPath);
    if (!prev) return null;

    // External disk changes invalidate stale read coverage
    const mtimeChanged =
      mtimeMs !== undefined && prev.lastMtimeMs !== undefined && mtimeMs !== prev.lastMtimeMs;
    const sizeChanged = prev.fileSize !== undefined && fileSize !== prev.fileSize;
    if (mtimeChanged || sizeChanged) return null;

    const currentEditFailures = ctx.state.editFailuresByPath.get(normPath) ?? 0;
    const hasNewEditFailure = currentEditFailures > (prev.lastEditFailures ?? 0);
    const hasMtimeMatch = mtimeMs !== undefined && prev.lastMtimeMs !== undefined && mtimeMs === prev.lastMtimeMs;

    const staleThreshold = ctx.config.readStaleRereadThreshold;
    if (staleThreshold > 0 && hasMtimeMatch && !hasNewEditFailure) {
      const blockPriorCount = staleThreshold - 1;
      const warnPriorCount = staleThreshold >= 3 ? staleThreshold - 2 : -1;
      if (isFullReadInput(ctx.input)) {
        const fullCount = prev.fullReadCount ?? 0;
        if (fullCount >= blockPriorCount) {
          return {
            detector: "read-offset",
            action: "block",
            detail: {
              path: normPath,
              count: fullCount + 1,
              summary: `File ${normPath} is unchanged on disk since ${fullCount} prior full reads. Reuse earlier contents or edit directly.`,
            },
          };
        }
        if (warnPriorCount >= 0 && fullCount === warnPriorCount) {
          return {
            detector: "read-offset",
            action: "warn",
            detail: {
              path: normPath,
              count: fullCount + 1,
              summary: `File ${normPath} is unchanged on disk (mtime/size match) since ${fullCount} prior full reads; avoid redundant re-reads.`,
            },
          };
        }
      } else {
        const sliceKey = computeReadSliceKey(ctx.input);
        const sliceSeen = prev.sliceCounts?.[sliceKey] ?? 0;
        if (sliceSeen >= blockPriorCount) {
          return {
            detector: "read-offset",
            action: "block",
            detail: {
              path: normPath,
              count: sliceSeen + 1,
              summary: `Identical slice of ${normPath} requested ${sliceSeen + 1} times while disk metadata is unchanged.`,
            },
          };
        }
        if (warnPriorCount >= 0 && sliceSeen === warnPriorCount) {
          return {
            detector: "read-offset",
            action: "warn",
            detail: {
              path: normPath,
              count: sliceSeen + 1,
              summary: `Identical slice of ${normPath} requested ${sliceSeen + 1} times while disk metadata is unchanged.`,
            },
          };
        }
      }
    }

    if (ctx.config.readOffsetMaxFactor <= 0 || prev.readCount < 2 || fileSize < 256) return null;

    let contentForEst: string | null | undefined;
    if (hasReadLimit(ctx.input) && fileSize <= 256 * 1024 && ctx.fs.readFileSync) {
      try {
        contentForEst = ctx.fs.readFileSync(absPath);
      } catch {
        contentForEst = undefined;
      }
    }
    const incomingBytes = estimateReadBytes(ctx.input, fileSize, contentForEst);
    const projectedBytes = prev.bytesRead + incomingBytes;
    const limit = fileSize * ctx.config.readOffsetMaxFactor;

    if (projectedBytes > limit) {
      return {
        detector: "read-offset",
        action: "block",
        detail: {
          path: normPath,
          count: prev.readCount + 1,
          summary: `Cumulative reads on ${normPath} exceeded ${ctx.config.readOffsetMaxFactor}x its size without an edit. Synthesize what you read or edit now.`,
        },
      };
    }

    return null;
  },
};

interface NumberedFileParts {
  dir: string;
  stem: string;
  ext: string;
  fileName: string;
}

const LEGITIMATE_SEQUENTIAL_STEMS = new Set([
  "migration", "migrations", "step", "steps", "day", "week", "month", "year",
  "chapter", "part", "lesson", "slide", "stage", "phase", "shard", "chunk",
  "batch", "fixture", "fixtures", "seed", "seeds", "level", "tier", "page",
  "episode", "section", "module", "lab", "exercise", "ex", "v", "ver",
]);

const SCRATCH_SPRAWL_STEMS = new Set([
  "probe", "tmp", "temp", "scratch", "debug", "check", "verify", "repro",
  "attempt", "try", "copy", "backup", "bak", "old", "new", "draft", "test",
]);

function splitDirAndBase(normalizedPath: string): { dir: string; base: string } {
  const slashIdx = normalizedPath.lastIndexOf("/");
  if (slashIdx === -1) return { dir: ".", base: normalizedPath };
  return {
    dir: normalizedPath.slice(0, slashIdx) || "/",
    base: normalizedPath.slice(slashIdx + 1),
  };
}

function parseNumberedSibling(normalizedPath: string): NumberedFileParts | null {
  const { dir, base } = splitDirAndBase(normalizedPath);
  const match = base.match(/^(.+?[^0-9])[-_.]?(\d+)(\.[^/\\]+)?$/);
  if (!match) return null;

  const rawStem = match[1].replace(/[-_.]+$/, "");
  if (!rawStem) return null;

  const stemLower = rawStem.toLowerCase();
  const digits = match[2];

  if (LEGITIMATE_SEQUENTIAL_STEMS.has(stemLower)) return null;
  if (/^0\d+$/.test(digits) && !SCRATCH_SPRAWL_STEMS.has(stemLower)) return null;

  return {
    dir,
    stem: stemLower,
    ext: (match[3] ?? "").toLowerCase(),
    fileName: base,
  };
}

export const fileCopyDetector: Detector = {
  id: "file-copy",
  check(ctx: DetectorContext) {
    if (ctx.config.fileCopyThreshold <= 0) return null;
    if (ctx.current.tool !== "write") return null;

    const rawPath = extractFilePathFromInput(ctx.input);
    if (!rawPath) return null;

    const absPath = resolvePathForFs(rawPath, ctx.cwd);
    try {
      if (ctx.fs.existsSync(absPath)) return null;
    } catch {
      // Ignore fs check failure; proceed with history check.
    }

    const normTarget = normalizeTargetPath(rawPath, ctx.cwd);
    const parsed = parseNumberedSibling(normTarget);
    if (!parsed) return null;

    const matchingNames = new Set<string>([parsed.fileName.toLowerCase()]);

    const absDir = splitDirAndBase(absPath).dir;
    try {
      for (const entry of ctx.fs.readdirSync(absDir)) {
        const entryParsed = parseNumberedSibling(`${parsed.dir}/${entry}`);
        if (entryParsed && entryParsed.stem === parsed.stem && entryParsed.ext === parsed.ext) {
          matchingNames.add(entry.toLowerCase());
        }
      }
    } catch {
      // Directory may not exist yet on disk.
    }

    for (const prev of [...ctx.history, ...ctx.pendingCalls]) {
      if (prev.tool !== "write" || !prev.targetPath) continue;
      const prevParsed = parseNumberedSibling(prev.targetPath);
      if (
        prevParsed &&
        prevParsed.dir === parsed.dir &&
        prevParsed.stem === parsed.stem &&
        prevParsed.ext === parsed.ext
      ) {
        matchingNames.add(prevParsed.fileName.toLowerCase());
      }
    }

    if (matchingNames.size >= ctx.config.fileCopyThreshold) {
      return {
        detector: "file-copy",
        detail: {
          count: matchingNames.size,
          fileName: parsed.fileName,
          path: normTarget,
        },
      };
    }

    return null;
  },
};
