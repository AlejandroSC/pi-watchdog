import {
  extractBashCommand,
  extractSubshellCommands,
  isReadOnlyBashCommand,
  splitShellSegmentsQuoteAware,
  stripShellStringsAndHeredocs,
  type Detector,
  type DetectorContext,
} from "./types.ts";

export const argSizeDetector: Detector = {
  id: "arg-size",
  check(ctx: DetectorContext) {
    const limit = ctx.config.maxArgBytes;
    if (limit <= 0) return null;

    if (ctx.rawInputBytes > limit) {
      return {
        detector: "arg-size",
        action: "block",
        detail: {
          bytes: ctx.rawInputBytes,
          limitBytes: limit,
        },
      };
    }

    return null;
  },
};

const TOOLS_REQUIRING_ARGS = new Set(["read", "write", "edit", "bash", "grep", "find"]);

export const malformedToolDetector: Detector = {
  id: "malformed-tool",
  check(ctx: DetectorContext) {
    if (ctx.malformedReason) {
      return {
        detector: "malformed-tool",
        action: "block",
        detail: {
          summary: ctx.malformedReason,
          validTools: ctx.activeTools ? Array.from(ctx.activeTools) : undefined,
        },
      };
    }

    if (
      ctx.config.validateToolNames &&
      ctx.activeTools &&
      ctx.activeTools.size > 0 &&
      !ctx.activeTools.has(ctx.current.tool)
    ) {
      return {
        detector: "malformed-tool",
        action: "block",
        detail: {
          summary: `Unknown tool "${ctx.current.tool}". Use an active tool name.`,
          validTools: Array.from(ctx.activeTools),
        },
      };
    }

    // Repeated empty {} arguments for tools that require inputs
    if (TOOLS_REQUIRING_ARGS.has(ctx.current.tool) && Object.keys(ctx.input).length === 0) {
      const priorEmpty = ctx.history.some(
        (h) => h.tool === ctx.current.tool && h.argsKey === ctx.current.argsKey
      );
      if (priorEmpty) {
        return {
          detector: "malformed-tool",
          action: "block",
          detail: {
            summary: `Tool "${ctx.current.tool}" requires non-empty input arguments.`,
          },
        };
      }
    }

    return null;
  },
};

const FOR_LOOP_PATTERN = /(?:^|[;&|(\n{]\s*)for\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+in\b|\(\()/m;
const WHILE_UNTIL_PATTERN = /(?:^|[;&|(\n{]\s*)(?:while|until)\b[\s\S]{0,400}?(?:;|\n)\s*do\b/m;
const TEXT_LITERAL_BINS = new Set(["echo", "printf", "grep", "rg", "ag", "ack"]);

function hasShellLoopInText(text: string): boolean {
  return FOR_LOOP_PATTERN.test(text) || WHILE_UNTIL_PATTERN.test(text);
}

function getLeadingCommandBin(segment: string): string {
  const tokens = segment.trim().split(/\s+/);
  for (const tok of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    return tok.replace(/^['"]|['"]$/g, "");
  }
  return "";
}

export const bashLoopDetector: Detector = {
  id: "bash-loop",
  check(ctx: DetectorContext) {
    if (ctx.current.tool !== "bash") return null;
    if (ctx.config.bashLoopAction === "off") return null;

    const rawCmd = extractBashCommand(ctx.input);
    if (!rawCmd) return null;

    if (isReadOnlyBashCommand(rawCmd)) return null;

    const stripped = stripShellStringsAndHeredocs(rawCmd, { stripDoubleQuotes: true });
    const hasChainedOps = /(?:&&|\|\||[;\n|])/.test(stripped);
    if (
      !hasChainedOps &&
      /^\s*curl\b/.test(rawCmd) &&
      !/\s-(?:X\s*(?:POST|PUT|PATCH|DELETE)|d\b|--data)/.test(rawCmd)
    ) {
      return null;
    }

    const action = ctx.config.bashLoopAction === "block" ? "block" : "warn";
    if (hasShellLoopInText(stripped)) {
      return { detector: "bash-loop", action };
    }

    const noHeredocs = stripShellStringsAndHeredocs(rawCmd, {
      stripDoubleQuotes: false,
      stripSingleQuotes: false,
    });
    for (const seg of splitShellSegmentsQuoteAware(noHeredocs)) {
      if (TEXT_LITERAL_BINS.has(getLeadingCommandBin(seg))) continue;
      for (const inner of extractSubshellCommands(seg)) {
        const innerStripped = stripShellStringsAndHeredocs(inner, { stripDoubleQuotes: true });
        if (hasShellLoopInText(innerStripped)) {
          return { detector: "bash-loop", action };
        }
      }
    }

    return null;
  },
};
