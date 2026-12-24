import type { DetectorMatch } from "../guidance.ts";
import { normalizePosixSegments, type RunState, type ToolFingerprint } from "../state.ts";
import type { FileSystemAdapter, GuardConfig, HashFunction } from "../types.ts";

export type DetectorId =
  | "arg-size"
  | "malformed-tool"
  | "dangerous-path"
  | "interactive-cmd"
  | "root-search"
  | "file-copy"
  | "bash-loop"
  | "subagent-depth"
  | "subagent-fanout"
  | "external-cancel"
  | "write-noop"
  | "read-offset"
  | "pagination-cap"
  | "paraphrase-dedup"
  | "repeat"
  | "cycle"
  | "frequency"
  | "output-stall"
  | "repeated-error"
  | "edit-loop"
  | "no-progress"
  | "block-loop"
  | "run-block-budget"
  | "reasoning-loop"
  | "empty-turn"
  | "compaction-thrash"
  | "stream-loop";

export interface DetectorContext {
  current: ToolFingerprint;
  input: Record<string, unknown>;
  history: ToolFingerprint[];
  pendingCalls: ToolFingerprint[];
  state: RunState;
  config: GuardConfig;
  cwd: string;
  fs: FileSystemAdapter;
  isNested: boolean;
  depth: number;
  role: string;
  activeTools: Set<string> | null;
  isSubagentTool: boolean;
  isPollingTool: boolean;
  rawInputBytes: number;
  malformedReason?: string;
  hasher: HashFunction;
}

export interface Detector {
  id: DetectorId;
  check(ctx: DetectorContext): DetectorMatch | null;
}

export function extractBashCommand(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  for (const key of ["command", "cmd", "script"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return null;
}

export function stripShellStringsAndHeredocs(
  cmd: string,
  options: { stripDoubleQuotes?: boolean; stripSingleQuotes?: boolean } = {}
): string {
  const stripSingle = options.stripSingleQuotes ?? true;
  const stripDouble = options.stripDoubleQuotes ?? false;

  // 1. Strip heredoc bodies: <<[-]?['"]?TAG['"]? ... \nTAG
  let out = "";
  const lines = cmd.split("\n");
  let activeHeredocTag: string | null = null;
  let heredocStripTabs = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (activeHeredocTag !== null) {
      const candidate = heredocStripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate.trim() === activeHeredocTag) {
        activeHeredocTag = null;
      }
      out += "\n";
      continue;
    }

    const hdMatch = line.match(/(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/);
    if (hdMatch) {
      heredocStripTabs = hdMatch[1] === "-";
      activeHeredocTag = hdMatch[3];
    }
    out += (i > 0 ? "\n" : "") + line;
  }

  // 2. Strip single-quoted literals (and optionally double-quoted literals & comments)
  let result = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < out.length; i++) {
    const ch = out[i];

    if (escaped) {
      escaped = false;
      if (!(inSingle && stripSingle) && !(inDouble && stripDouble)) {
        result += ch;
      }
      continue;
    }

    if (ch === "\\" && !inSingle) {
      escaped = true;
      if (!(inDouble && stripDouble)) {
        result += ch;
      }
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      if (stripSingle) {
        if (inSingle) result += "''";
        continue;
      }
      result += ch;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      if (stripDouble) {
        if (inDouble) result += '""';
        continue;
      }
      result += ch;
      continue;
    }

    if (
      !inSingle &&
      !inDouble &&
      ch === "#" &&
      (i === 0 || /[\s;&|(\n]/.test(out[i - 1]))
    ) {
      while (i < out.length && out[i] !== "\n") {
        i++;
      }
      if (i < out.length && out[i] === "\n") {
        result += "\n";
      }
      continue;
    }

    if (inSingle && stripSingle) continue;
    if (inDouble && stripDouble) continue;
    result += ch;
  }

  return result;
}

const GIT_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);

export function extractGitSubcommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      return args[i + 1];
    }
    if (GIT_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return arg;
  }
  return undefined;
}

const READ_ONLY_BASH_BINS = new Set([
  "cat",
  "head",
  "tail",
  "nl",
  "tac",
  "bat",
  "less",
  "more",
  "rg",
  "grep",
  "ag",
  "ack",
  "find",
  "fd",
  "fdfind",
  "ls",
  "tree",
  "wc",
  "stat",
  "file",
  "pwd",
  "which",
  "sed",
  "awk",
  "gawk",
  "cut",
  "sort",
  "uniq",
  "tr",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "remote",
  "describe",
]);

export function isReadOnlyBashCommand(cmd: string): boolean {
  const singleStripped = stripShellStringsAndHeredocs(cmd, { stripDoubleQuotes: false }).trim();
  if (!singleStripped) return false;
  if (/\$\(|`|[<>]\(/.test(singleStripped)) return false;

  const cleaned = stripShellStringsAndHeredocs(cmd, { stripDoubleQuotes: true }).trim();
  if (!cleaned) return false;
  if (/[>()]/.test(cleaned)) return false;

  const segments = cleaned
    .split(/(?:&&|\|\||;|\||\n)/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    const bin = tokens[idx];
    if (!bin) return false;
    if (bin === "git") {
      const sub = extractGitSubcommand(tokens.slice(idx + 1));
      if (!sub || !READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
      continue;
    }
    if (
      bin === "sed" &&
      tokens.some(
        (t) =>
          t === "-i" ||
          t.startsWith("-i") ||
          t === "--in-place" ||
          t.startsWith("--in-place=")
      )
    ) {
      return false;
    }
    if (
      bin === "find" &&
      tokens.some(
        (t) =>
          t === "-delete" ||
          t === "-exec" ||
          t === "-execdir" ||
          t === "-ok" ||
          t === "-okdir" ||
          t === "-fprint" ||
          t === "-fprint0" ||
          t === "-fprintf" ||
          t === "-fls"
      )
    ) {
      return false;
    }
    if ((bin === "awk" || bin === "gawk") && tokens.some((t) => t === "-i" || t.startsWith("--inplace"))) {
      return false;
    }
    if (bin === "sort" && tokens.some((t) => t === "-o" || t.startsWith("--output"))) {
      return false;
    }
    if (!READ_ONLY_BASH_BINS.has(bin)) {
      return false;
    }
  }
  return true;
}

export function isReadOnlyToolCall(
  fp: ToolFingerprint,
  input?: Record<string, unknown>,
  readTools?: readonly string[]
): boolean {
  if (
    fp.tool === "read" ||
    fp.tool === "grep" ||
    fp.tool === "find" ||
    fp.tool === "ls" ||
    (readTools ? readTools.includes(fp.tool) : false)
  ) {
    return true;
  }
  if (fp.tool === "bash" && input) {
    const cmd = extractBashCommand(input);
    return cmd ? isReadOnlyBashCommand(cmd) : false;
  }
  return false;
}

export function isSameOrAliasedCall(
  a: ToolFingerprint,
  b: ToolFingerprint,
  crossToolAliasing: boolean
): boolean {
  if (a.tool === b.tool && a.argsKey === b.argsKey) return true;
  if (
    a.tool === "read" &&
    b.tool === "read" &&
    a.readSliceKey !== undefined &&
    b.readSliceKey !== undefined &&
    a.readSliceKey !== b.readSliceKey
  ) {
    return false;
  }
  if (crossToolAliasing && a.canonicalAction && b.canonicalAction) {
    return a.canonicalAction === b.canonicalAction;
  }
  return false;
}

export function extractNumericOffset(input: Record<string, unknown>): number | undefined {
  for (const key of ["offset", "page", "skip", "start", "startLine", "start_line"]) {
    const val = input[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return undefined;
}

const utf8Encoder = new TextEncoder();

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

export function estimateReadBytes(
  input: Record<string, unknown>,
  fileSize: number,
  fileContent?: string | null
): number {
  const maxBytes = toPositiveInt(input.maxBytes ?? input.max_bytes);
  if (maxBytes !== undefined) {
    return Math.min(fileSize, maxBytes);
  }

  const startLine = toNonNegativeInt(input.startLine ?? input.start_line);
  const endLine = toNonNegativeInt(input.endLine ?? input.end_line);

  const rawLimit =
    toPositiveInt(input.limit) ??
    toPositiveInt(input.lines) ??
    toPositiveInt(input.maxLines ?? input.max_lines) ??
    (startLine !== undefined && endLine !== undefined
      ? Math.max(1, endLine - startLine + 1)
      : undefined);

  if (rawLimit !== undefined && rawLimit > 0) {
    if (typeof fileContent === "string" && fileContent.length > 0) {
      const lines = fileContent.split("\n");
      const rawOffset = extractNumericOffset(input);
      const startIdx = rawOffset !== undefined && rawOffset >= 1 ? Math.floor(rawOffset) - 1 : 0;
      if (startIdx < lines.length) {
        const slice = lines.slice(startIdx, startIdx + Math.ceil(rawLimit)).join("\n");
        const sliceBytes = utf8Encoder.encode(slice).length;
        return Math.min(fileSize, Math.max(sliceBytes, Math.min(fileSize, 1)));
      }
    }
    // Conservative ~64 bytes/line estimate when file content isn't readable locally
    return Math.min(fileSize, rawLimit * 64);
  }
  return fileSize;
}

export function splitShellSegmentsQuoteAware(cmd: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      current += ch;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ";" || ch === "\n") {
        flush();
        continue;
      }
      if (ch === "|" || ch === "&") {
        if (ch === "&" && (cmd[i - 1] === ">" || cmd[i - 1] === "<" || cmd[i + 1] === ">")) {
          current += ch;
          continue;
        }
        flush();
        if (cmd[i + 1] === ch || (ch === "|" && cmd[i + 1] === "&")) i++;
        continue;
      }
    }
    current += ch;
  }
  flush();
  return segments;
}

export function extractSubshellCommands(cmd: string): string[] {
  const pattern = /\b(?:bash|sh|zsh)\s+(?:-[a-zA-Z-]+\s+)*-[a-zA-Z]*c\s+(?:"([^"]+)"|'([^']+)')/g;
  const out: string[] = [];
  for (const m of cmd.matchAll(pattern)) {
    const inner = m[1] ?? m[2] ?? "";
    if (inner) out.push(inner);
  }
  return out;
}

export function extractSubshells(cmd: string): string[] {
  const subshells: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;

    if (ch === "`") {
      let j = i + 1;
      let subEsc = false;
      while (j < cmd.length) {
        const c = cmd[j];
        if (subEsc) {
          subEsc = false;
        } else if (c === "\\") {
          subEsc = true;
        } else if (c === "`") {
          break;
        }
        j++;
      }
      if (j < cmd.length) {
        const inner = cmd.slice(i + 1, j);
        if (inner) subshells.push(inner);
        i = j;
      }
      continue;
    }

    const isDollarSub = ch === "$" && cmd[i + 1] === "(";
    const isBareSub = ch === "(" && !inDouble;
    if (isDollarSub || isBareSub) {
      const start = isDollarSub ? i + 2 : i + 1;
      let depth = 1;
      let j = start;
      let subSingle = false;
      let subDouble = false;
      let subEsc = false;
      while (j < cmd.length && depth > 0) {
        const c = cmd[j];
        if (subEsc) {
          subEsc = false;
        } else if (c === "\\" && !subSingle) {
          subEsc = true;
        } else if (c === "'" && !subDouble) {
          subSingle = !subSingle;
        } else if (c === '"' && !subSingle) {
          subDouble = !subDouble;
        } else if (!subSingle && !subDouble) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        }
        j++;
      }
      if (depth === 0) {
        subshells.push(cmd.slice(start, j - 1));
        i = j - 1;
      }
    }
  }
  return subshells;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return undefined;
}

export function hasReadLimit(input: Record<string, unknown>): boolean {
  const start = toNonNegativeInt(input.startLine ?? input.start_line);
  const end = toNonNegativeInt(input.endLine ?? input.end_line);
  return (
    toPositiveInt(input.limit) !== undefined ||
    toPositiveInt(input.lines) !== undefined ||
    toPositiveInt(input.maxBytes ?? input.max_bytes) !== undefined ||
    toPositiveInt(input.maxLines ?? input.max_lines) !== undefined ||
    (start !== undefined && end !== undefined && end >= start)
  );
}

export function isFullReadInput(input: Record<string, unknown>): boolean {
  return (
    input.offset === undefined &&
    input.limit === undefined &&
    input.lines === undefined &&
    input.startLine === undefined &&
    input.endLine === undefined &&
    input.start_line === undefined &&
    input.end_line === undefined &&
    input.maxBytes === undefined &&
    input.max_bytes === undefined &&
    input.maxLines === undefined &&
    input.max_lines === undefined
  );
}

export function computeReadSliceKey(input: Record<string, unknown>): string {
  if (isFullReadInput(input)) return "full";
  return [
    String(input.offset ?? ""),
    String(input.limit ?? ""),
    String(input.lines ?? ""),
    String(input.startLine ?? input.start_line ?? ""),
    String(input.endLine ?? input.end_line ?? ""),
    String(input.maxBytes ?? input.max_bytes ?? ""),
    String(input.maxLines ?? input.max_lines ?? ""),
  ].join(":");
}

export function resolvePathForFs(rawPath: string, cwd: string): string {
  const norm = rawPath.trim().replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) {
    return normalizePosixSegments(norm);
  }
  const cleanCwd = normalizePosixSegments(cwd).replace(/\/+$/, "");
  const combined = cleanCwd ? `${cleanCwd}/${norm}` : norm;
  return normalizePosixSegments(combined);
}
