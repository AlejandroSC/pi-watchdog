import { findMatchingRoleKey } from "./defaults.ts";
import {
  computeReadSliceKey,
  estimateReadBytes,
  hasReadLimit,
  isFullReadInput,
  resolvePathForFs,
} from "./detectors/types.ts";
import { isDetectorDisabled } from "./path-role.ts";
import {
  extractResultContent,
  hashError,
  hashOutput,
  MAX_TRACKED_STATE_KEYS,
  setBoundedMap,
  type RunState,
  type ToolFingerprint,
} from "./state.ts";
import type {
  ExtensionContext,
  FileSystemAdapter,
  GuardConfig,
  HashFunction,
  ToolCallEvent,
  ToolResultEvent,
} from "./types.ts";

export function appendBounded<T>(list: T[], item: T, maxLen: number): void {
  list.push(item);
  if (list.length > maxLen) {
    list.splice(0, list.length - maxLen);
  }
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).length;
}

function wrapRawStringInput(raw: string, toolName: string): Record<string, unknown> {
  if (toolName === "bash") {
    return { command: raw, _rawString: raw };
  }
  return { _rawString: raw };
}

export function normalizeRawInput(
  rawInput: unknown,
  toolName = "unknown"
): {
  input: Record<string, unknown>;
  rawBytes: number;
  malformedReason?: string;
} {
  if (rawInput === null || rawInput === undefined) {
    return { input: {}, rawBytes: 2 };
  }

  if (typeof rawInput === "string") {
    const rawBytes = utf8ByteLength(rawInput);
    const trimmed = rawInput.trim();
    try {
      const parsed: unknown = JSON.parse(rawInput);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { input: parsed as Record<string, unknown>, rawBytes };
      }
      if (typeof parsed === "string") {
        return { input: wrapRawStringInput(parsed, toolName), rawBytes };
      }
      return {
        input: {},
        rawBytes,
        malformedReason: "Stringified tool arguments did not decode to a JSON object.",
      };
    } catch {
      // Tools/MCP adapters may pass plain raw strings (SQL, CLI commands, prose queries)
      // when arguments don't look like malformed JSON objects or arrays.
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        return { input: wrapRawStringInput(rawInput, toolName), rawBytes };
      }
      return {
        input: {},
        rawBytes,
        malformedReason: "Malformed JSON string passed as tool arguments.",
      };
    }
  }

  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    let rawBytes = 0;
    try {
      const serialized = JSON.stringify(obj);
      rawBytes = typeof serialized === "string" ? utf8ByteLength(serialized) : 0;
    } catch {
      rawBytes = 0;
    }
    return { input: obj, rawBytes };
  }

  return {
    input: {},
    rawBytes: 0,
    malformedReason: `Tool arguments must be an object (received ${typeof rawInput}).`,
  };
}

const PARALLEL_WRAPPER_TOOLS = new Set([
  "multi_tool_use.parallel",
  "parallel",
  "batch_tools",
]);

export function unwrapParallelInnerCalls(
  toolName: string,
  input: Record<string, unknown>,
  outerCallId: string,
  parentToolCallId?: string
): ToolCallEvent[] | null {
  if (!PARALLEL_WRAPPER_TOOLS.has(toolName)) return null;

  const list =
    (Array.isArray(input.tool_uses) && input.tool_uses) ||
    (Array.isArray(input.calls) && input.calls) ||
    (Array.isArray(input.tool_calls) && input.tool_calls) ||
    (Array.isArray(input.invocations) && input.invocations) ||
    null;

  if (!list || list.length === 0) return null;

  const out: ToolCallEvent[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawName =
      typeof obj.recipient_name === "string"
        ? obj.recipient_name
        : typeof obj.toolName === "string"
          ? obj.toolName
          : typeof obj.tool === "string"
            ? obj.tool
            : typeof obj.name === "string"
              ? obj.name
              : "unknown";
    const cleanName = rawName.replace(/^functions\./, "").trim() || "unknown";
    const innerInput =
      obj.parameters !== undefined
        ? obj.parameters
        : obj.input !== undefined
          ? obj.input
          : obj.arguments !== undefined
            ? obj.arguments
            : {};

    out.push({
      toolCallId: `${outerCallId}#${i + 1}`,
      parentToolCallId,
      toolName: cleanName,
      input: innerInput,
    });
  }

  return out.length > 0 ? out : null;
}

// Never exempt core safety/hang/budget checks for exemptTools or exemptDetectorsByTool wildcard "*";
// exempt loop/progress checks instead.
const SAFETY_CORE_DETECTORS = new Set([
  "arg-size",
  "malformed-tool",
  "dangerous-path",
  "interactive-cmd",
  "root-search",
  "subagent-depth",
  "subagent-fanout",
]);

export function isDetectorExempt(
  detectorId: string,
  toolName: string,
  role: string,
  config: GuardConfig
): boolean {
  if (isDetectorDisabled(config, detectorId)) {
    return true;
  }

  if (config.subagents.exemptTools.includes(toolName) && !SAFETY_CORE_DETECTORS.has(detectorId)) {
    return true;
  }

  const perTool = config.subagents.exemptDetectorsByTool[toolName];
  if (perTool) {
    if (perTool.includes("*") && !SAFETY_CORE_DETECTORS.has(detectorId)) {
      return true;
    }
    if (perTool.includes(detectorId)) {
      return true;
    }
  }

  const roleKey = findMatchingRoleKey(config.subagents.roleOverrides, role);
  const perRole = roleKey ? config.subagents.roleOverrides[roleKey]?.exemptDetectors : undefined;
  if (perRole && (perRole.includes("*") || perRole.includes(detectorId))) {
    return true;
  }

  return false;
}

export function isConfiguredWriteTool(toolName: string, config: GuardConfig): boolean {
  return (
    toolName === "write" ||
    toolName === "edit" ||
    config.subagents.writeTools.includes(toolName)
  );
}

export function recordExecutedCall(state: RunState, config: GuardConfig, fp: ToolFingerprint): void {
  if (fp.parentToolCallId !== undefined) {
    const win = state.nestedWindows.get(fp.parentToolCallId) ?? [];
    setBoundedMap(state.nestedWindows, fp.parentToolCallId, win, 128);
    appendBounded(win, fp, config.maxWindowCalls);
  } else {
    const prevLen = state.calls.length;
    appendBounded(state.calls, fp, config.maxWindowCalls);
    if (prevLen === config.maxWindowCalls && state.outputStallOffset > 0) {
      state.outputStallOffset = Math.max(0, state.outputStallOffset - 1);
    }
  }

  // LIFO stack per toolCallId so rare host ID reuse across retries matches the latest in-flight call.
  state.pendingStacksByCallId ??= new Map();
  const stack = state.pendingStacksByCallId.get(fp.toolCallId) ?? [];
  stack.push(fp);
  if (stack.length > 32) {
    stack.splice(0, stack.length - 32);
  }
  setBoundedMap(
    state.pendingStacksByCallId,
    fp.toolCallId,
    stack,
    Math.max(64, config.maxWindowCalls * 4)
  );

  if (state.byCallId.has(fp.toolCallId)) {
    state.byCallId.delete(fp.toolCallId);
  }
  state.byCallId.set(fp.toolCallId, fp);

  const maxMapSize = Math.max(64, config.maxWindowCalls * 4);
  if (state.byCallId.size > maxMapSize) {
    // Pass 1: Evict completed (!pending) entries oldest-first so live in-flight pending calls stay tracked
    for (const [key, entry] of state.byCallId.entries()) {
      if (state.byCallId.size <= maxMapSize) break;
      if (!entry.pending) {
        state.byCallId.delete(key);
      }
    }
    // Pass 2: Hard safety ceiling if pending entries alone exceed 4x maxMapSize
    const hardCap = maxMapSize * 4;
    if (state.byCallId.size > hardCap) {
      for (const key of state.byCallId.keys()) {
        if (state.byCallId.size <= hardCap) break;
        state.byCallId.delete(key);
      }
    }
  }
}

export function collectPendingCalls(
  state: RunState,
  parentToolCallId: string | undefined
): ToolFingerprint[] {
  const pendingCalls: ToolFingerprint[] = [];
  const seenPending = new Set<ToolFingerprint>();
  if (state.pendingStacksByCallId) {
    for (const stack of state.pendingStacksByCallId.values()) {
      for (const existing of stack) {
        if (
          existing.pending &&
          existing.parentToolCallId === parentToolCallId &&
          existing.turnIndex === state.turnCount
        ) {
          seenPending.add(existing);
          pendingCalls.push(existing);
        }
      }
    }
  }
  for (const existing of state.byCallId.values()) {
    if (
      !seenPending.has(existing) &&
      existing.pending &&
      existing.parentToolCallId === parentToolCallId &&
      existing.turnIndex === state.turnCount
    ) {
      pendingCalls.push(existing);
    }
  }
  return pendingCalls;
}

export function updateReadCoverage(
  state: RunState,
  input: Record<string, unknown>,
  rawPath: string | undefined,
  targetPath: string,
  cwd: string,
  fsAdapter: FileSystemAdapter
): void {
  if (!fsAdapter.statSync) return;
  try {
    const abs = resolvePathForFs(rawPath ?? targetPath, cwd);
    const st = fsAdapter.statSync(abs);
    if (!st || !st.isFile || st.size <= 0) return;

    const contentForEst =
      hasReadLimit(input) && st.size <= 256 * 1024 ? fsAdapter.readFileSync?.(abs) : undefined;
    const estBytes = estimateReadBytes(input, st.size, contentForEst);
    const existing = state.readCoverageByPath.get(targetPath);
    const metadataChanged =
      existing !== undefined &&
      ((st.mtimeMs !== undefined &&
        existing.lastMtimeMs !== undefined &&
        st.mtimeMs !== existing.lastMtimeMs) ||
        (existing.fileSize !== undefined && st.size !== existing.fileSize));

    const prev =
      metadataChanged || !existing
        ? {
            bytesRead: 0,
            readCount: 0,
            fileSize: st.size,
            lastMtimeMs: st.mtimeMs,
            fullReadCount: 0,
            sliceCounts: {} as Record<string, number>,
            lastEditFailures: state.editFailuresByPath.get(targetPath) ?? 0,
          }
        : existing;

    prev.bytesRead += estBytes;
    prev.readCount += 1;
    prev.fileSize = st.size;
    if (st.mtimeMs !== undefined) prev.lastMtimeMs = st.mtimeMs;
    prev.lastEditFailures = state.editFailuresByPath.get(targetPath) ?? 0;

    if (isFullReadInput(input)) {
      prev.fullReadCount = (prev.fullReadCount ?? 0) + 1;
    } else {
      const sliceKey = computeReadSliceKey(input);
      prev.sliceCounts ??= {};
      if (prev.sliceCounts[sliceKey] === undefined) {
        const keys = Object.keys(prev.sliceCounts);
        if (keys.length >= 16) {
          delete prev.sliceCounts[keys[0]];
        }
      }
      prev.sliceCounts[sliceKey] = (prev.sliceCounts[sliceKey] ?? 0) + 1;
    }

    setBoundedMap(state.readCoverageByPath, targetPath, prev, MAX_TRACKED_STATE_KEYS);
  } catch {
    // Ignore stat failures
  }
}

export function seedWriteHistoryBaseline(
  state: RunState,
  rawPath: string | undefined,
  targetPath: string,
  cwd: string,
  timestamp: number,
  fsAdapter: FileSystemAdapter,
  hasher: HashFunction
): void {
  if (!fsAdapter.readFileSync) return;
  try {
    const existingHist = state.writeHistoryByPath.get(targetPath);
    if (!existingHist || existingHist.length === 0) {
      const abs = resolvePathForFs(rawPath ?? targetPath, cwd);
      const cur = fsAdapter.readFileSync(abs);
      if (cur !== null) {
        setBoundedMap(
          state.writeHistoryByPath,
          targetPath,
          [{ contentHash: hasher(cur), timestamp }],
          MAX_TRACKED_STATE_KEYS
        );
      }
    }
  } catch {
    // Ignore read failures
  }
}

export function recordMutationResult(
  state: RunState,
  targetPath: string | undefined,
  isError: boolean
): void {
  if (isError) {
    if (targetPath) {
      const prev = state.editFailuresByPath.get(targetPath) ?? 0;
      setBoundedMap(state.editFailuresByPath, targetPath, prev + 1, MAX_TRACKED_STATE_KEYS);
    }
  } else {
    if (targetPath) {
      setBoundedMap(state.editFailuresByPath, targetPath, 0, MAX_TRACKED_STATE_KEYS);
      state.readCoverageByPath.delete(targetPath);
    }
    // Successful file mutation resets no-progress, compaction thrash, and stale read-offset coverage
    state.callsSinceLastWrite = 0;
    state.compactionsSinceWrite = 0;
  }
}

function recordUpdatedFileHash(
  state: RunState,
  config: GuardConfig,
  toolName: string,
  targetPath: string | undefined,
  cwd: string,
  fsAdapter: FileSystemAdapter,
  hasher: HashFunction,
  now: () => number
): void {
  if ((toolName !== "edit" && toolName !== "write") || !targetPath || !fsAdapter.readFileSync) {
    return;
  }
  try {
    const abs = resolvePathForFs(targetPath, cwd);
    const updated = fsAdapter.readFileSync(abs);
    if (updated === null) return;
    const hist = state.writeHistoryByPath.get(targetPath) ?? [];
    const h = hasher(updated);
    if (hist.length === 0 || hist[hist.length - 1].contentHash !== h) {
      appendBounded(hist, { contentHash: h, timestamp: now() }, config.writeOscillationHistory);
      setBoundedMap(state.writeHistoryByPath, targetPath, hist, MAX_TRACKED_STATE_KEYS);
    }
  } catch {
    // Ignore read failures
  }
}

export function applyToolResultToState(
  event: ToolResultEvent,
  ctx: ExtensionContext | undefined,
  config: GuardConfig,
  state: RunState,
  fsAdapter: FileSystemAdapter,
  hasher: HashFunction,
  now: () => number
): void {
  const wrapperChildren = state.wrapperChildrenByCallId?.get(event.toolCallId);
  if (wrapperChildren && wrapperChildren.length > 0) {
    state.wrapperChildrenByCallId?.delete(event.toolCallId);
    const exitCode = event.details?.exitCode;
    const outerIsError =
      Boolean(event.isError) ||
      event.success === false ||
      (typeof exitCode === "number" && exitCode !== 0);
    const detailsResults = Array.isArray((event.details as Record<string, unknown> | undefined)?.results)
      ? ((event.details as Record<string, unknown>).results as unknown[])
      : null;
    const isResultShapedArray = (arr: unknown[]): boolean =>
      arr.every((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false;
        const o = item as Record<string, unknown>;
        return "content" in o || "isError" in o || "details" in o || "success" in o;
      });
    const positionalArray =
      detailsResults && detailsResults.length === wrapperChildren.length
        ? detailsResults
        : Array.isArray(event.content) &&
            event.content.length === wrapperChildren.length &&
            isResultShapedArray(event.content)
          ? event.content
          : null;
    const { text: outerText, rawLength: outerLen } = extractResultContent(event.content);
    const outerErrorKey = outerIsError
      ? hashError(outerText || "parallel:error", hasher)
      : undefined;

    for (let i = 0; i < wrapperChildren.length; i++) {
      const child = wrapperChildren[i];
      if (!child.pending) continue; // already settled via individual child tool_result
      child.pending = false;
      const childStack = state.pendingStacksByCallId?.get(child.toolCallId);
      if (childStack) {
        const idx = childStack.indexOf(child);
        if (idx >= 0) childStack.splice(idx, 1);
        if (childStack.length === 0) state.pendingStacksByCallId?.delete(child.toolCallId);
      }
      if (positionalArray) {
        const item = positionalArray[i];
        const itemObj =
          item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
        const childContent = itemObj && "content" in itemObj ? itemObj.content : item;
        const childExit =
          itemObj?.details && typeof itemObj.details === "object"
            ? (itemObj.details as Record<string, unknown>).exitCode
            : undefined;
        const childIsError =
          outerIsError ||
          Boolean(itemObj?.isError) ||
          itemObj?.success === false ||
          (typeof childExit === "number" && childExit !== 0);
        const { text: cText, rawLength: cLen } = extractResultContent(childContent);
        child.isError = childIsError;
        child.outputLen = cLen;
        if (childIsError) {
          child.errorKey = hashError(cText || outerText || `${child.tool}:error`, hasher);
        } else {
          child.outputKey = hashOutput(cText, hasher);
        }
      } else {
        child.isError = outerIsError;
        child.outputLen = wrapperChildren.length === 1 ? outerLen : undefined;
        if (outerIsError) {
          child.errorKey = outerErrorKey;
        }
      }

      if (isConfiguredWriteTool(child.tool, config)) {
        const childErr = Boolean(child.isError);
        recordMutationResult(state, child.targetPath, childErr);
        if (!childErr) {
          recordUpdatedFileHash(
            state,
            config,
            child.tool,
            child.targetPath,
            ctx?.cwd ?? ".",
            fsAdapter,
            hasher,
            now
          );
        }
      }
    }
    return;
  }

  const stack = state.pendingStacksByCallId?.get(event.toolCallId);
  let fp: ToolFingerprint | undefined;
  if (stack && stack.length > 0) {
    fp = stack.pop();
    if (stack.length > 0) {
      state.byCallId.set(event.toolCallId, stack[stack.length - 1]);
    } else {
      state.pendingStacksByCallId?.delete(event.toolCallId);
      if (fp) state.byCallId.set(event.toolCallId, fp);
    }
  } else {
    fp = state.byCallId.get(event.toolCallId);
  }
  if (!fp || !fp.pending) return; // already processed via wrapper result

  fp.pending = false;
  const { text, rawLength } = extractResultContent(event.content);
  const exitCode = event.details?.exitCode;
  const isError =
    Boolean(event.isError) ||
    event.success === false ||
    (typeof exitCode === "number" && exitCode !== 0);

  fp.isError = isError;
  fp.outputLen = rawLength;

  if (isError) {
    fp.errorKey = hashError(text || `${fp.tool}:error`, hasher);
  } else {
    fp.outputKey = hashOutput(text, hasher);
  }

  if (isConfiguredWriteTool(fp.tool, config)) {
    recordMutationResult(state, fp.targetPath, isError);
    if (!isError) {
      recordUpdatedFileHash(
        state,
        config,
        fp.tool,
        fp.targetPath,
        ctx?.cwd ?? ".",
        fsAdapter,
        hasher,
        now
      );
    }
  }
}

