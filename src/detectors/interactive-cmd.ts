import { tokenizeShellArgs } from "../state.ts";
import {
  extractBashCommand,
  extractGitSubcommand,
  stripShellStringsAndHeredocs,
  type Detector,
  type DetectorContext,
} from "./types.ts";

const INTERACTIVE_EDITORS_OR_PAGERS = new Set([
  "less",
  "more",
  "most",
  "man",
  "vim",
  "vi",
  "nvim",
  "nano",
  "pico",
  "emacs",
  "watch",
  "htop",
  "btop",
]);

const WRAPPER_BINS = new Set(["env", "command", "nohup", "nice", "ionice"]);

function isInteractiveSegment(seg: string, hasPipeAfter: boolean): boolean {
  const tokens = tokenizeShellArgs(seg);
  if (tokens.length === 0) return false;

  const isBackgrounded = tokens.some(
    (t) => t === "&" || (t.endsWith("&") && !t.endsWith(">&"))
  );
  if (isBackgrounded) return false;

  let idx = 0;
  let hasPagerEnv = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      if (tok.startsWith("GIT_PAGER=") || tok.startsWith("PAGER=")) {
        hasPagerEnv = true;
      }
      idx++;
      continue;
    }
    if (WRAPPER_BINS.has(tok)) {
      idx++;
      continue;
    }
    break;
  }

  const bin = tokens[idx];
  if (!bin) return false;

  // Wrapped in explicit `timeout <duration> ...` -> bounded
  if (bin === "timeout" || bin === "gtimeout") {
    return false;
  }

  const args = tokens.slice(idx + 1);

  if (INTERACTIVE_EDITORS_OR_PAGERS.has(bin)) {
    return true;
  }

  if (bin === "top" && !args.some((a) => a === "-b" || a === "-l" || a === "--batch")) {
    return true;
  }

  // `git log` / `git diff` / `git show` without `--no-pager`, `-P`, `core.pager`, PAGER env, or downstream pipe
  if (bin === "git") {
    const hasNoPagerFlag = args.some(
      (a, i) =>
        a === "--no-pager" ||
        a === "-P" ||
        (a === "-c" && /^core\.pager=/i.test(args[i + 1] ?? "")) ||
        /^-ccore\.pager=/i.test(a)
    );
    if (hasNoPagerFlag || hasPagerEnv || hasPipeAfter) return false;
    const sub = extractGitSubcommand(args);
    if (sub === "log" || sub === "diff" || sub === "show") {
      return true;
    }
    if (sub === "rebase" && args.some((a) => a === "-i" || a === "--interactive")) {
      return true;
    }
  }

  // Bare REPLs (python, node, irb, ruby, sqlite3, psql, mysql) without script/eval flags
  if (bin === "python" || bin === "python3" || bin === "node" || bin === "irb" || bin === "pry") {
    if (args.includes("-i") || args.includes("--interactive")) return true;
    if (args.length === 0) return true;
    const hasNonInteractiveFlag = args.some(
      (a) =>
        a === "-c" ||
        a === "-e" ||
        a === "-p" ||
        a === "-m" ||
        a === "-v" ||
        a === "--version" ||
        a === "-V" ||
        a === "--help" ||
        a === "-h" ||
        !a.startsWith("-")
    );
    if (!hasNonInteractiveFlag) return true;
  }

  if ((bin === "psql" || bin === "sqlite3" || bin === "mysql") && args.length === 0) {
    return true;
  }

  if (bin === "ssh" && !args.some((a) => a.includes("BatchMode=yes"))) {
    // Allow quick single remote command if BatchMode is set; interactive ssh without args or command prompts for TTY
    if (args.filter((a) => !a.startsWith("-")).length <= 1) {
      return true;
    }
  }

  if (bin === "sudo" && !args.includes("-n") && !args.includes("--non-interactive")) {
    return true;
  }

  if (bin === "docker" && args[0] === "run") {
    if (args.some((a) => a === "-it" || a === "-ti" || a === "--interactive" || /^-[a-zA-Z]*i[a-zA-Z]*t/.test(a))) {
      return true;
    }
  }

  if (
    bin === "tail" &&
    args.some(
      (a) =>
        a === "--follow" ||
        a.startsWith("--follow=") ||
        /^-(?:[a-zA-Z]*[fF]|[0-9]+[fF]|n[0-9]+[fF]|[fF][0-9]*)$/.test(a) ||
        /^-[a-zA-Z]*[fF]/.test(a)
    )
  ) {
    return true;
  }

  if (bin === "sleep" && args.length > 0) {
    const dur = args[0];
    const m = dur.match(/^(\d+(?:\.\d+)?)([smhd]?)$/);
    if (m) {
      const n = Number(m[1]);
      const unit = m[2] || "s";
      const secs = unit === "m" ? n * 60 : unit === "h" ? n * 3600 : unit === "d" ? n * 86400 : n;
      if (secs >= 300) return true;
    }
  }

  // Long-running foreground dev servers unless backgrounded (allow `vite build`, `vite optimize`, `--version`, `--help`)
  const joined = [bin, ...args].join(" ");
  if (
    /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?dev\b/.test(joined) ||
    /^(?:npx\s+)?(?:next\s+dev|webpack-dev-server|nodemon)\b/.test(joined)
  ) {
    return true;
  }
  if (/^(?:npx\s+)?vite\b/.test(joined)) {
    const subArgs = bin === "npx" ? args.slice(1) : args;
    const isOneShot = subArgs.some(
      (a) => a === "build" || a === "optimize" || a === "--version" || a === "-v" || a === "--help" || a === "-h"
    );
    if (!isOneShot) return true;
  }

  return false;
}

export const interactiveCmdDetector: Detector = {
  id: "interactive-cmd",
  check(ctx: DetectorContext) {
    if (ctx.current.tool !== "bash") return null;
    const actionMode = ctx.config.interactiveCmdAction;
    if (actionMode === "off") return null;

    const rawCmd = extractBashCommand(ctx.input);
    if (!rawCmd) return null;

    // Strip single-quoted and heredoc content so strings like `grep "npm run dev"` never trigger
    const cleaned = stripShellStringsAndHeredocs(rawCmd, { stripDoubleQuotes: true });
    // Keep track of whether segment feeds into a pipe or runs backgrounded via `&`
    const parts = cleaned.split(/(\|\||&&|\|&|(?<![><&])&(?!>|&)|[;\n|])/);
    for (let i = 0; i < parts.length; i += 2) {
      const seg = parts[i].trim();
      if (!seg) continue;
      const nextOp = parts[i + 1];
      if (nextOp === "&") continue;
      const hasPipeAfter = nextOp === "|" || nextOp === "|&";
      // Fallback check if trailing `&` survived (e.g., at end of segment)
      if (/(?:^|[^>&])&\s*$/.test(seg)) continue;
      if (isInteractiveSegment(seg, hasPipeAfter)) {
        return {
          detector: "interactive-cmd",
          action: actionMode === "block" ? "block" : "warn",
        };
      }
    }

    return null;
  },
};
