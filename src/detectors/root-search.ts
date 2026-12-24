import { tokenizeShellArgs } from "../state.ts";
import type { Detector, DetectorContext } from "./types.ts";
import {
  extractBashCommand,
  extractSubshells,
  splitShellSegmentsQuoteAware,
  stripShellStringsAndHeredocs,
} from "./types.ts";

const SEARCH_BINS = new Set(["find", "grep", "rg", "ag", "ack", "fd", "fdfind", "du", "tree"]);
const WRAPPER_BINS = new Set(["sudo", "env", "command", "time", "nohup", "nice", "ionice"]);

function isRootPathToken(token: string): boolean {
  const unquoted = token.replace(/^['"]|['"]$/g, "").trim();
  if (!unquoted) return false;
  if (
    unquoted === "/" ||
    unquoted === "/." ||
    unquoted === "/*" ||
    unquoted === "~" ||
    unquoted === "~/" ||
    unquoted === "$HOME" ||
    unquoted === "${HOME}" ||
    unquoted === "$HOME/" ||
    unquoted === "${HOME}/"
  ) {
    return true;
  }
  if (/^[A-Za-z]:[/\\]?$/.test(unquoted)) {
    return true;
  }
  return false;
}

function hasShallowDepthFlag(tokens: string[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (
      t === "--max-depth=0" ||
      t === "--max-depth=1" ||
      t === "-maxdepth=1" ||
      t === "-d1" ||
      t === "-L1"
    ) {
      return true;
    }
    if (
      (t === "-maxdepth" || t === "--max-depth" || t === "-d" || t === "--depth" || t === "-L") &&
      (tokens[i + 1] === "0" || tokens[i + 1] === "1")
    ) {
      return true;
    }
  }
  return false;
}

function hasRecursiveLsFlag(tokens: string[]): boolean {
  return tokens.some((t) => {
    if (t === "--recursive") return true;
    if (t.startsWith("-") && !t.startsWith("--") && t.includes("R")) return true;
    return false;
  });
}

function inspectBashCommandForRootSearch(rawCmd: string, depth = 0): boolean {
  if (depth > 4) return false;
  const cleaned = stripShellStringsAndHeredocs(rawCmd, {
    stripDoubleQuotes: false,
    stripSingleQuotes: false,
  });

  for (const sub of extractSubshells(cleaned)) {
    if (inspectBashCommandForRootSearch(sub, depth + 1)) {
      return true;
    }
  }

  const segments = splitShellSegmentsQuoteAware(cleaned);

  let atRoot = false;

  for (const seg of segments) {
    const tokens = tokenizeShellArgs(seg);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || WRAPPER_BINS.has(tok)) {
        idx++;
        continue;
      }
      break;
    }
    const bin = tokens[idx];
    if (!bin) continue;

    if (bin === "cd") {
      const target = tokens[idx + 1] ?? "~";
      atRoot = isRootPathToken(target);
      continue;
    }

    const isLsRecursive = bin === "ls" && hasRecursiveLsFlag(tokens.slice(idx + 1));
    if (!SEARCH_BINS.has(bin) && !isLsRecursive) {
      continue;
    }

    const args = tokens.slice(idx + 1);
    if (hasShallowDepthFlag(args)) {
      continue;
    }

    const positional: string[] = [];
    let afterDoubleDash = false;
    let hasExplicitPattern = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith("-")) {
        if (arg === "-e" || arg === "-f" || arg === "--regexp" || arg === "--file" || arg.startsWith("--regexp=") || arg.startsWith("--file=")) {
          hasExplicitPattern = true;
        }
        // Skip option values for common flags like -name, -e, -f, -t, -g
        if (
          arg === "-name" ||
          arg === "-iname" ||
          arg === "-path" ||
          arg === "-type" ||
          arg === "-e" ||
          arg === "-f" ||
          arg === "--regexp" ||
          arg === "--file" ||
          arg === "-m" ||
          arg === "-g" ||
          arg === "--glob" ||
          arg === "-t" ||
          arg === "--type"
        ) {
          i++;
        }
        continue;
      }
      positional.push(arg);
    }

    const isPatternFirstBin = bin === "grep" || bin === "rg" || bin === "ag" || bin === "ack";
    const pathArgs =
      isPatternFirstBin && !hasExplicitPattern && positional.length > 0
        ? positional.slice(1)
        : positional;

    if (pathArgs.some((p) => isRootPathToken(p))) {
      return true;
    }

    if (atRoot) {
      // e.g. `cd / && find .`, `cd / && du`, `cd / && tree`, `cd / && rg pattern`, or `cd ~ && grep -r foo .`
      const targetsDotOrImplicit =
        positional.includes(".") ||
        positional.includes("./") ||
        ((bin === "find" || bin === "du" || bin === "tree" || isLsRecursive) &&
          positional.length === 0) ||
        ((bin === "fd" || bin === "fdfind") && positional.length <= 1) ||
        ((bin === "grep" || bin === "rg" || bin === "ag" || bin === "ack") &&
          pathArgs.length === 0);
      if (targetsDotOrImplicit) {
        return true;
      }
    }
  }

  return false;
}

export const rootSearchDetector: Detector = {
  id: "root-search",
  check(ctx: DetectorContext) {
    const { current, input } = ctx;

    if (current.tool === "find" || current.tool === "grep" || current.tool === "ls") {
      const depthVal = input.maxDepth ?? input.max_depth ?? input.depth;
      if (depthVal === 1 || depthVal === 0) return null;
      if (current.tool === "ls" && input.recursive !== true) return null;

      const candidates: string[] = [];
      for (const key of ["path", "dir", "directory", "root", "cwd", "searchPath"]) {
        if (typeof input[key] === "string") {
          candidates.push(input[key] as string);
        }
      }
      if (Array.isArray(input.paths)) {
        for (const p of input.paths) {
          if (typeof p === "string") candidates.push(p);
        }
      }
      if (candidates.some((p) => isRootPathToken(p))) {
        return { detector: "root-search" };
      }
      return null;
    }

    if (current.tool === "bash") {
      const cmd = extractBashCommand(input);
      if (cmd && inspectBashCommandForRootSearch(cmd)) {
        return { detector: "root-search" };
      }
    }

    return null;
  },
};
