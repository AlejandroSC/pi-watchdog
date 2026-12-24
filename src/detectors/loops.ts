import { extractFilePathFromInput, normalizeTargetPath, type ToolFingerprint } from "../state.ts";
import {
  extractNumericOffset,
  isReadOnlyToolCall,
  isSameOrAliasedCall,
  type Detector,
  type DetectorContext,
} from "./types.ts";

function hasRepeatedIdenticalError(consecutive: ToolFingerprint[], threshold: number): boolean {
  if (threshold <= 0 || consecutive.length < threshold) return false;
  const tail = consecutive.slice(0, threshold);
  return (
    tail.every((c) => c.isError && c.errorKey !== undefined) &&
    tail.every((c) => c.errorKey === tail[0].errorKey)
  );
}

export const repeatDetector: Detector = {
  id: "repeat",
  check(ctx: DetectorContext) {
    const { current, history, pendingCalls, config, isPollingTool } = ctx;
    const threshold = isPollingTool
      ? config.subagents.pollingMaxRepeats
      : config.repeatThreshold;
    const maxChanging = isPollingTool
      ? config.subagents.pollingMaxRepeats
      : config.repeatMaxChangingOutput;
    const aliasing = config.crossToolAliasing;

    if (!isPollingTool && threshold <= 0) return null;
    if (isPollingTool && threshold <= 0 && config.repeatThreshold <= 0) return null;

    // 1. Intra-batch parallel duplicate check (calls issued in same batch before tool_result)
    if (threshold > 0) {
      const pendingMatching = pendingCalls.filter((c) =>
        isSameOrAliasedCall(c, current, aliasing)
      );
      if (pendingMatching.length >= threshold) {
        return {
          detector: "repeat",
          detail: { count: pendingMatching.length },
        };
      }
    }

    // 2. Trailing consecutive identical (or canonically aliased) calls in executed history
    let streak = 0;
    const consecutive: ToolFingerprint[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i];
      if (isSameOrAliasedCall(entry, current, aliasing)) {
        streak++;
        consecutive.push(entry);
      } else {
        break;
      }
    }

    // Polling tools tolerate changing/healthy status polls up to pollingMaxRepeats,
    // but still stop early when repeating the exact same error.
    if (isPollingTool) {
      if (hasRepeatedIdenticalError(consecutive, config.repeatThreshold)) {
        return { detector: "repeat", detail: { count: streak } };
      }
      if (threshold <= 0) return null;
    }

    if (streak < threshold) return null;

    // High safety cap even when outputs keep changing (prevents unbounded polling)
    if (maxChanging > 0 && streak >= maxChanging) {
      return { detector: "repeat", detail: { count: streak } };
    }

    if (isPollingTool) return null;

    // Check recent `threshold` calls for unchanged output or unchanged error
    if (hasRepeatedIdenticalError(consecutive, threshold)) {
      return { detector: "repeat", detail: { count: streak } };
    }
    const tail = consecutive.slice(0, threshold);

    const allHaveOutput = tail.every((c) => c.outputKey !== undefined && (c.outputLen ?? 0) > 0);
    if (allHaveOutput && tail.every((c) => c.outputKey === tail[0].outputKey)) {
      return {
        detector: "repeat",
        detail: { count: streak },
      };
    }

    return null;
  },
};

function sameSignature(a: ToolFingerprint, b: ToolFingerprint): boolean {
  return a.tool === b.tool && a.argsKey === b.argsKey;
}

function sameOutcome(a: ToolFingerprint, b: ToolFingerprint): boolean {
  if (a.isError && b.isError && a.errorKey && b.errorKey) {
    return a.errorKey === b.errorKey;
  }
  if (!a.isError && !b.isError && a.outputKey && b.outputKey) {
    return a.outputKey === b.outputKey;
  }
  return false;
}

function matchesPeriodicCycle(sequence: ToolFingerprint[], period: number, repeats: number): boolean {
  const needed = period * repeats;
  if (sequence.length < needed) return false;

  const slice = sequence.slice(-needed);

  // Require at least 2 distinct tool+args fingerprints within a single period
  const uniqueSigs = new Set<string>();
  for (let p = 0; p < period; p++) {
    uniqueSigs.add(`${slice[p].tool}:${slice[p].argsKey}`);
  }
  if (uniqueSigs.size < 2) return false;

  // Verify strict periodic repetition across all cycles
  for (let i = period; i < needed; i++) {
    if (!sameSignature(slice[i], slice[i % period])) return false;
  }

  // Do not trigger if outputs at any phase are changing across completed cycles
  for (let p = 0; p < period; p++) {
    const phaseCalls: ToolFingerprint[] = [];
    for (let r = 0; r < repeats; r++) {
      const item = slice[r * period + p];
      if (item.outputKey !== undefined || item.errorKey !== undefined) {
        phaseCalls.push(item);
      }
    }
    if (phaseCalls.length >= 2) {
      const baseline = phaseCalls[0];
      for (let k = 1; k < phaseCalls.length; k++) {
        if (!sameOutcome(baseline, phaseCalls[k])) return false;
      }
    }
  }

  return true;
}

export const cycleDetector: Detector = {
  id: "cycle",
  check(ctx: DetectorContext) {
    const repeats = ctx.config.cycleRepeats;
    if (repeats <= 0) return null;
    const withCurrent = [...ctx.history, ctx.current];

    for (const period of [2, 3]) {
      if (matchesPeriodicCycle(withCurrent, period, repeats)) {
        return {
          detector: "cycle",
          detail: { count: repeats },
        };
      }
    }

    return null;
  },
};

export const frequencyDetector: Detector = {
  id: "frequency",
  check(ctx: DetectorContext) {
    const { current, history, config, isPollingTool } = ctx;
    if (config.frequencyThreshold <= 0) return null;
    if (isPollingTool && config.subagents.pollingMaxRepeats <= 0) return null;
    const windowSize = config.frequencyWindow;
    const threshold = isPollingTool
      ? Math.max(config.frequencyThreshold, config.subagents.pollingMaxRepeats + 1)
      : config.frequencyThreshold;

    const recent = windowSize <= 1 ? [] : history.slice(-(windowSize - 1));
    const priorMatches = recent.filter((c) =>
      isSameOrAliasedCall(c, current, config.crossToolAliasing)
    );

    const totalCount = priorMatches.length + 1;
    if (totalCount < threshold) return null;

    // Exempt legitimate polling if every prior execution produced a distinct output
    const completedPrior = priorMatches.filter(
      (c) => c.outputKey !== undefined || c.errorKey !== undefined
    );
    const maxChanging = isPollingTool
      ? config.subagents.pollingMaxRepeats
      : config.repeatMaxChangingOutput;

    if (completedPrior.length >= 2 && (maxChanging <= 0 || totalCount <= maxChanging)) {
      const distinctOutcomes = new Set(
        completedPrior.map((c) => (c.isError ? `E:${c.errorKey}` : `O:${c.outputKey}`))
      );
      if (distinctOutcomes.size === completedPrior.length) return null;
    }

    return {
      detector: "frequency",
      detail: {
        count: totalCount,
        window: windowSize,
      },
    };
  },
};

export const outputStallDetector: Detector = {
  id: "output-stall",
  check(ctx: DetectorContext) {
    const { current, input, history, state, config } = ctx;
    const threshold = config.outputStallThreshold;
    if (threshold <= 0) return null;

    const readTools = config.subagents.readTools;
    if (!isReadOnlyToolCall(current, input, readTools)) return null;

    const windowHistory = history.slice(state.outputStallOffset);
    const completedReads = windowHistory.filter(
      (c) =>
        !c.isError &&
        c.outputKey !== undefined &&
        (c.outputLen ?? 0) >= config.minOutputLength &&
        (c.tool === "read" ||
          c.tool === "grep" ||
          c.tool === "find" ||
          c.tool === "ls" ||
          c.tool === "bash" ||
          readTools.includes(c.tool))
    );

    if (completedReads.length < threshold) return null;

    const recent = completedReads.slice(-threshold);
    const firstOutput = recent[0].outputKey;
    if (!recent.every((c) => c.outputKey === firstOutput)) return null;

    const distinctArgs = new Set(recent.map((c) => `${c.tool}:${c.argsKey}`));
    if (distinctArgs.size < 2) return null;

    return {
      detector: "output-stall",
      detail: { count: threshold },
    };
  },
};

export const paraphraseDedupDetector: Detector = {
  id: "paraphrase-dedup",
  check(ctx: DetectorContext) {
    if (!ctx.config.paraphraseDedup) return null;
    const pKey = ctx.current.paraphraseKey;
    if (!pKey) return null;

    const matching = ctx.history.filter(
      (h) => h.tool === ctx.current.tool && h.paraphraseKey === pKey
    );

    const threshold = ctx.config.repeatThreshold > 0 ? ctx.config.repeatThreshold : 3;
    if (matching.length >= threshold) {
      return {
        detector: "paraphrase-dedup",
        action: "block",
        detail: {
          count: matching.length + 1,
        },
      };
    }

    return null;
  },
};

function hasPaginationInputs(input: Record<string, unknown>): boolean {
  for (const key of ["cursor", "pageToken", "nextToken", "next_cursor", "page", "offset", "skip"]) {
    if (input[key] !== undefined && input[key] !== null) return true;
  }
  return false;
}

export const paginationCapDetector: Detector = {
  id: "pagination-cap",
  check(ctx: DetectorContext) {
    const cap = ctx.config.paginationToolCap;

    // 1. Per-tool-per-run cap for search / paginated tools (exclude core edit/write/read/bash)
    if (cap > 0) {
      const count = ctx.state.toolCallCounts.get(ctx.current.tool) ?? 0;
      const isCoreLocalTool =
        ctx.current.tool === "read" ||
        ctx.current.tool === "write" ||
        ctx.current.tool === "edit" ||
        ctx.current.tool === "bash" ||
        ctx.config.subagents.writeTools.includes(ctx.current.tool);

      if (!isCoreLocalTool && count >= cap) {
        return {
          detector: "pagination-cap",
          action: "block",
          detail: {
            count: count + 1,
            summary: `Tool "${ctx.current.tool}" hit per-run cap (${cap} calls).`,
          },
        };
      }
    }

    // 2. Repeated backwards offset jumps for paginated API / read calls on same path/tool
    if (hasPaginationInputs(ctx.input)) {
      const offset = extractNumericOffset(ctx.input);
      const rawPath = extractFilePathFromInput(ctx.input);
      const key = `${ctx.current.tool}:${rawPath ? normalizeTargetPath(rawPath, ctx.cwd) : "_"}`;
      const prevOffset = ctx.state.lastOffsetByToolPath.get(key);
      if (offset !== undefined && prevOffset !== undefined && offset < prevOffset) {
        const priorBackwards = ctx.state.backwardsOffsetByToolPath.get(key) ?? 0;
        if (priorBackwards + 1 >= 3) {
          return {
            detector: "pagination-cap",
            action: "block",
            detail: {
              summary: `Non-monotonic offset (${offset} < ${prevOffset}) repeated on "${ctx.current.tool}".`,
            },
          };
        }
      }
    }

    return null;
  },
};
