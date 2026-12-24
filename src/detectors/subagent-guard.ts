import type { Detector, DetectorContext } from "./types.ts";

function extractRequestedBatchSize(input: Record<string, unknown>): number {
  for (const key of ["tasks", "agents", "subagents", "items", "calls"]) {
    const val = input[key];
    if (Array.isArray(val) && val.length > 0) {
      return val.length;
    }
  }
  return 1;
}

function extractExplicitDepth(input: Record<string, unknown>): number | undefined {
  for (const key of ["depth", "subagentDepth", "nestingDepth"]) {
    const val = input[key];
    if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

export const subagentDepthDetector: Detector = {
  id: "subagent-depth",
  check(ctx: DetectorContext) {
    if (!ctx.config.subagents.enabled) return null;
    if (!ctx.isSubagentTool) return null;

    const maxDepth = ctx.config.subagents.maxDepth;
    const explicitDepth = extractExplicitDepth(ctx.input);
    const effectiveDepth = Math.max(ctx.depth, explicitDepth ?? 0);

    if (effectiveDepth >= maxDepth) {
      return {
        detector: "subagent-depth",
        action: "block",
        detail: {
          depth: effectiveDepth,
          maxDepth,
        },
      };
    }

    return null;
  },
};

export const subagentFanoutDetector: Detector = {
  id: "subagent-fanout",
  check(ctx: DetectorContext) {
    if (!ctx.config.subagents.enabled) return null;
    if (!ctx.isSubagentTool) return null;

    const fanoutCap = ctx.config.subagents.fanoutThreshold;
    if (fanoutCap <= 0) return null;

    const subTools = new Set(ctx.config.subagents.subagentTools);
    const fanoutWindow = ctx.config.subagents.fanoutWindow;
    const recentWindow = fanoutWindow <= 1 ? [] : ctx.history.slice(-(fanoutWindow - 1));
    const counted = new Set(recentWindow.filter((c) => subTools.has(c.tool)));
    for (const p of ctx.pendingCalls) {
      if (subTools.has(p.tool)) counted.add(p);
    }
    const incomingCount = extractRequestedBatchSize(ctx.input);
    const projected = counted.size + incomingCount;

    if (projected > fanoutCap) {
      return {
        detector: "subagent-fanout",
        action: "block",
        detail: {
          count: projected,
          window: ctx.config.subagents.fanoutWindow,
        },
      };
    }

    return null;
  },
};
