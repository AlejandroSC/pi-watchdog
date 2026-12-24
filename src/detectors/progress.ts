import { extractFilePathFromInput, normalizeTargetPath } from "../state.ts";
import type { Detector, DetectorContext } from "./types.ts";

function isWriteLikeTool(tool: string, writeTools: readonly string[]): boolean {
  return tool === "write" || tool === "edit" || writeTools.includes(tool);
}

export const noProgressDetector: Detector = {
  id: "no-progress",
  check(ctx: DetectorContext) {
    const threshold = ctx.config.noWriteProgressThreshold;
    if (threshold <= 0) return null;

    const writeTools = ctx.config.subagents.writeTools;

    // Never block an edit/write/subagent/polling call that is breaking or delegating progress
    if (isWriteLikeTool(ctx.current.tool, writeTools) || ctx.isPollingTool || ctx.isSubagentTool) {
      return null;
    }

    if (
      ctx.activeTools &&
      !ctx.activeTools.has("write") &&
      !ctx.activeTools.has("edit") &&
      !writeTools.some((t) => ctx.activeTools!.has(t))
    ) {
      return null;
    }

    if (ctx.state.callsSinceLastWrite >= threshold) {
      return {
        detector: "no-progress",
        action: "block",
        detail: {
          count: ctx.state.callsSinceLastWrite,
        },
      };
    }

    return null;
  },
};

export const editLoopDetector: Detector = {
  id: "edit-loop",
  check(ctx: DetectorContext) {
    const { current, input, state, config, cwd, activeTools } = ctx;
    if (config.editLoopThreshold <= 0) return null;
    if (!isWriteLikeTool(current.tool, config.subagents.writeTools)) return null;

    const rawPath = extractFilePathFromInput(input);
    if (!rawPath) return null;

    const normPath = normalizeTargetPath(rawPath, cwd);
    const failures = state.editFailuresByPath.get(normPath) ?? 0;

    if (failures >= config.editLoopThreshold) {
      return {
        detector: "edit-loop",
        detail: {
          count: failures,
          path: normPath,
          readAllowed: !activeTools || activeTools.has("read"),
        },
      };
    }

    return null;
  },
};

function hasTwoErrorOscillation(
  errorKeys: string[],
  requiredLength: number,
  singleDominanceThreshold: number
): boolean {
  if (errorKeys.length < requiredLength) return false;
  const counts = new Map<string, number>();
  for (let i = 0; i < requiredLength; i++) {
    const k = errorKeys[i];
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  if (counts.size !== 2) return false;
  let recurringClasses = 0;
  let maxCount = 0;
  for (const n of counts.values()) {
    if (n >= 2) recurringClasses += 1;
    if (n > maxCount) maxCount = n;
  }
  return recurringClasses >= 2 || maxCount >= singleDominanceThreshold;
}

export const repeatedErrorDetector: Detector = {
  id: "repeated-error",
  check(ctx: DetectorContext) {
    const { current, history, config } = ctx;
    const threshold = config.repeatedErrorThreshold;
    if (threshold <= 0) return null;

    if (history.length < threshold) return null;

    // 1. Consecutive identical errors across the last `threshold` completed calls
    const recent = history.slice(-threshold);
    if (
      recent.every((c) => c.isError && c.errorKey !== undefined) &&
      recent.every((c) => c.errorKey === recent[0].errorKey)
    ) {
      return {
        detector: "repeated-error",
        detail: { count: threshold },
      };
    }

    // 2. Identical or oscillating (E1 <-> E2) bash failure outputs across intermediate edit/write calls
    const writeTools = config.subagents.writeTools;
    const currentIsWriteLike = isWriteLikeTool(current.tool, writeTools);
    const oscThreshold = Math.max(4, threshold + 1);
    const bashErrorKeys: string[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const c = history[i];
      if (isWriteLikeTool(c.tool, writeTools)) continue;
      if (c.tool === "bash") {
        if (!c.isError || !c.errorKey) break;
        bashErrorKeys.push(c.errorKey);
        if (bashErrorKeys.length >= oscThreshold) break;
        continue;
      }
      break;
    }

    if (
      bashErrorKeys.length >= threshold &&
      bashErrorKeys.slice(0, threshold).every((k) => k === bashErrorKeys[0]) &&
      (current.tool === "bash" || currentIsWriteLike)
    ) {
      return {
        detector: "repeated-error",
        detail: { count: threshold },
      };
    }

    if (
      (current.tool === "bash" || currentIsWriteLike) &&
      hasTwoErrorOscillation(bashErrorKeys, oscThreshold, threshold)
    ) {
      return {
        detector: "repeated-error",
        detail: {
          count: oscThreshold,
          summary: `Command errors are oscillating between 2 recurring failure states over ${oscThreshold} runs across edits. Inspect the root cause or write an [ESCALATE] note.`,
        },
      };
    }

    // 3. Direct consecutive error oscillation (E1 <-> E2) across any tools
    if (history.length >= oscThreshold) {
      const recentOsc = history.slice(-oscThreshold);
      if (recentOsc.every((c) => c.isError && c.errorKey !== undefined)) {
        const keys = recentOsc.map((c) => c.errorKey!);
        if (hasTwoErrorOscillation(keys, oscThreshold, threshold)) {
          return {
            detector: "repeated-error",
            detail: {
              count: oscThreshold,
              summary: `Errors are oscillating between 2 recurring failure classes across ${oscThreshold} consecutive calls. Stop toggling and inspect root cause.`,
            },
          };
        }
      }
    }

    return null;
  },
};
