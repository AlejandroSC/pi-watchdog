import {
  extractFilePathFromInput,
  isAbsoluteTargetPath,
  normalizePosixSegments,
  normalizeTargetPath,
} from "./path-role.ts";

type ParsedShellStage =
  | { kind: "read"; path: string }
  | { kind: "grep"; pattern: string; path?: string }
  | { kind: "slicer" };

function splitUnquotedPipes(cmd: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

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
      if (ch === "|" && cmd[i + 1] === "|") {
        // Logical OR || is not a read pipeline
        return null;
      }
      if (ch === ";" || ch === "&" || ch === ">" || ch === "\n") {
        return null;
      }
      if (ch === "|") {
        parts.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }

  if (inSingle || inDouble) return null;
  parts.push(current.trim());
  return parts.some((p) => p.length === 0) ? null : parts;
}

function stripBenignStderrRedirections(cmd: string): string {
  // Strip unquoted fd-only or /dev/null stderr suppressions like `2>/dev/null` or `2>&1`
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let i = 0;

  while (i < cmd.length) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      i += 1;
      continue;
    }
    if (!inSingle && !inDouble && (i === 0 || /\s/.test(cmd[i - 1]))) {
      const rest = cmd.slice(i);
      const match = rest.match(/^(?:\d*>\s*\/dev\/null|2>&1)(?=\s|$|\|)/);
      if (match) {
        out += " ";
        i += match[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return out.replace(/\s+/g, " ").trim();
}

export function tokenizeShellArgs(stage: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    if (escaped) {
      escaped = false;
      current += ch;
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
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseSingleReadOrGrepStage(
  stage: string,
  isDownstreamPipe: boolean
): ParsedShellStage | null {
  const trimmed = stage.trim();
  if (!trimmed || trimmed.length > 8192) return null;

  // 1. cat/head/tail/nl/tac/bat [<] <file> (and pipeline slicer form without file arg)
  const simpleMatch = trimmed.match(/^(cat|head|tail|nl|tac|bat)(?:\s+([\s\S]+))?$/);
  if (simpleMatch) {
    const bin = simpleMatch[1];
    const rest = (simpleMatch[2] ?? "").trim();
    const tokens = tokenizeShellArgs(rest.replace(/^<\s*/, ""));
    const positional: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "<") {
        if (tokens[i + 1]) positional.push(tokens[++i]);
        continue;
      }
      if (t.startsWith("<") && t.length > 1) {
        positional.push(t.slice(1));
        continue;
      }
      if (t.startsWith("-")) {
        const takesArg =
          ((bin === "head" || bin === "tail") &&
            (t === "-n" || t === "-c" || t === "--lines" || t === "--bytes")) ||
          (bin === "nl" && (t === "-b" || t === "-n" || t === "-w" || t === "-s"));
        if (takesArg && tokens[i + 1]) {
          i++;
        }
        continue;
      }
      positional.push(t);
    }
    if (positional.length === 1) {
      return { kind: "read", path: positional[0] };
    }
    if (
      positional.length === 0 &&
      isDownstreamPipe &&
      (bin === "head" || bin === "tail" || bin === "cat" || bin === "nl" || bin === "tac")
    ) {
      return { kind: "slicer" };
    }
    return null;
  }

  // 2. sed [-n] '<expr>' <file> or sed [-n] -e '<expr>' <file> or pipeline `| sed -n '...'`
  const sedMatch = trimmed.match(/^sed(?:\s+([\s\S]+))?$/);
  if (sedMatch) {
    const tokens = tokenizeShellArgs(sedMatch[1] ?? "");
    for (const t of tokens) {
      if (t === "--") break;
      if (t === "--in-place" || t.startsWith("--in-place=")) return null;
      if (t.startsWith("-") && !t.startsWith("--")) {
        for (let k = 1; k < t.length; k++) {
          const ch = t[k];
          if (ch === "i") return null;
          if (ch === "e" || ch === "f") break;
        }
      }
    }
    const positional: string[] = [];
    let hasScriptFlag = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (
        t === "-e" ||
        t === "-f" ||
        t === "--expression" ||
        t === "--file" ||
        /^-[a-zA-Z]*[ef]$/.test(t)
      ) {
        hasScriptFlag = true;
        if (tokens[i + 1] !== undefined) i++;
        continue;
      }
      if (t.startsWith("--expression=") || t.startsWith("--file=") || /^-[a-zA-Z]*[ef].+/.test(t)) {
        hasScriptFlag = true;
        continue;
      }
      if (t.startsWith("-")) continue;
      positional.push(t);
    }
    if (hasScriptFlag && positional.length === 1) {
      return { kind: "read", path: positional[0] };
    }
    if (!hasScriptFlag && positional.length === 2) {
      return { kind: "read", path: positional[1] };
    }
    if (
      isDownstreamPipe &&
      ((hasScriptFlag && positional.length === 0) || (!hasScriptFlag && positional.length === 1))
    ) {
      return { kind: "slicer" };
    }
    return null;
  }

  // 3. awk / gawk [flags] '<script>' <file> or awk -f <script.awk> <file>
  const awkMatch = trimmed.match(/^(?:awk|gawk)\s+([\s\S]+)$/);
  if (awkMatch) {
    const tokens = tokenizeShellArgs(awkMatch[1]);
    if (tokens.some((t) => t === "-i" || t.startsWith("--inplace"))) return null;
    const positional: string[] = [];
    let hasScriptFile = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if ((t === "-f" || t === "--file") && tokens[i + 1] !== undefined) {
        hasScriptFile = true;
        i++;
        continue;
      }
      if (/^-f.+/.test(t) || t.startsWith("--file=")) {
        hasScriptFile = true;
        continue;
      }
      if ((t === "-F" || t === "-v") && tokens[i + 1] !== undefined) {
        i++;
        continue;
      }
      if (t.startsWith("-")) continue;
      positional.push(t);
    }
    if (hasScriptFile && positional.length === 1) {
      return { kind: "read", path: positional[0] };
    }
    if (!hasScriptFile && positional.length === 2) {
      return { kind: "read", path: positional[1] };
    }
    if (
      isDownstreamPipe &&
      ((hasScriptFile && positional.length === 0) || (!hasScriptFile && positional.length === 1))
    ) {
      return { kind: "slicer" };
    }
    return null;
  }

  // 4. perl [-n|-p|-0777...] -e '<script>' <file> (reject -i inplace)
  const perlMatch = trimmed.match(/^perl\s+([\s\S]+)$/);
  if (perlMatch) {
    const tokens = tokenizeShellArgs(perlMatch[1]);
    for (const t of tokens) {
      if (t === "--") break;
      if (t.startsWith("-") && !t.startsWith("--")) {
        for (let k = 1; k < t.length; k++) {
          const ch = t[k];
          if (ch === "i") return null;
          if ("eEMmIFdxV0".includes(ch)) break;
        }
      }
    }
    const positional: string[] = [];
    let hasInlineExpr = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (/^-[A-Za-z0-9]*[eE]$/.test(t) && tokens[i + 1] !== undefined) {
        hasInlineExpr = true;
        i++;
        continue;
      }
      if (/^-[A-Za-z0-9]*[eE].+/.test(t)) {
        hasInlineExpr = true;
        continue;
      }
      if (t.startsWith("-")) continue;
      positional.push(t);
    }
    if (hasInlineExpr && positional.length === 1) {
      return { kind: "read", path: positional[0] };
    }
    if (!hasInlineExpr && positional.length === 2) {
      return { kind: "read", path: positional[1] };
    }
    return null;
  }

  // 5. dd if=<file> ... (only read-only when no of=<file> or of=/dev/stdout)
  const ddMatch = trimmed.match(/^dd\s+([\s\S]+)$/);
  if (ddMatch) {
    const tokens = tokenizeShellArgs(ddMatch[1]);
    let inFile: string | undefined;
    let writesFile = false;
    for (const t of tokens) {
      if (t.startsWith("if=") && t.length > 3) {
        inFile = t.slice(3);
      } else if (t.startsWith("of=") && t !== "of=/dev/stdout" && t !== "of=-") {
        writesFile = true;
      }
    }
    if (inFile && !writesFile) {
      return { kind: "read", path: inFile };
    }
    return null;
  }

  // 6. python/python3 -c "...open('file')..." (skip mutating snippets)
  const pyOpen = trimmed.match(/^python3?\s+-c\s+["'][\s\S]*?\bopen\(\s*["']([^"']+)["'][\s\S]*["']$/);
  if (
    pyOpen?.[1] &&
    !/\bopen\([^,)]+,\s*(?:mode\s*=\s*)?["'][^"']*[wax+][^"']*["']/.test(trimmed) &&
    !/\.(?:write|writelines|truncate)\s*\(/.test(trimmed) &&
    !/\b(?:unlink|remove|rename|replace|mkdir|makedirs|rmdir|rmtree|write_text|write_bytes|system|popen|Popen|run|check_output|check_call)\s*\(/.test(trimmed) &&
    !/\bsubprocess\b/.test(trimmed)
  ) {
    return { kind: "read", path: pyOpen[1] };
  }

  // 7. node/nodejs -e|-p "...readFileSync('file')..." / "...readFile('file')..." (skip mutating snippets)
  const nodeRead = trimmed.match(
    /^(?:node|nodejs)\s+(?:-[A-Za-z0-9_=-]+\s+)*-[ep]\s+["'][\s\S]*?\b(?:readFileSync|readFile)\(\s*["'`]([^"'`]+)["'`][\s\S]*["']$/
  );
  if (
    nodeRead?.[1] &&
    !/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rm|renameSync|rename|mkdirSync|mkdir|copyFileSync|copyFile|truncateSync|truncate|execSync|execFileSync|execFile|exec|spawnSync|spawn|child_process)\b/.test(
      trimmed
    )
  ) {
    return { kind: "read", path: nodeRead[1] };
  }

  // 8. rg / grep / ag / ack [-flags] <pattern> [path]
  const grepCmd = trimmed.match(/^(?:rg|grep|ag|ack)\s+([\s\S]+)$/);
  if (grepCmd) {
    const tokens = tokenizeShellArgs(grepCmd[1]);
    const positional: string[] = [];
    let explicitPattern: string | undefined;
    let hasPatternFile = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if ((t === "-e" || t === "--regexp") && tokens[i + 1]) {
        explicitPattern = tokens[++i];
        continue;
      }
      if ((t === "-f" || t === "--file") && tokens[i + 1]) {
        hasPatternFile = true;
        i++;
        continue;
      }
      if (t.startsWith("--file=")) {
        hasPatternFile = true;
        continue;
      }
      if (
        (t === "-A" ||
          t === "-B" ||
          t === "-C" ||
          t === "-m" ||
          t === "--max-count" ||
          t === "--after-context" ||
          t === "--before-context" ||
          t === "--context" ||
          t === "-g" ||
          t === "--glob" ||
          t === "-t" ||
          t === "--type") &&
        tokens[i + 1]
      ) {
        i++;
        continue;
      }
      if (t.startsWith("-")) continue;
      positional.push(t);
    }
    if (hasPatternFile && !explicitPattern) return null;
    const pattern = explicitPattern ?? positional[0];
    const target = explicitPattern ? positional[0] : positional[1];
    if (pattern) {
      return { kind: "grep", pattern, path: target };
    }
  }

  // 9. Harmless downstream pipeline slicers (sort, uniq, cut, wc, less, more, tr)
  if (isDownstreamPipe) {
    const bin = trimmed.split(/\s+/)[0];
    if (
      bin === "sort" ||
      bin === "uniq" ||
      bin === "cut" ||
      bin === "wc" ||
      bin === "less" ||
      bin === "more" ||
      bin === "tr"
    ) {
      return { kind: "slicer" };
    }
  }

  return null;
}

function resolveCanonicalShellPath(
  rawPath: string,
  cdDir: string | undefined,
  cwd: string | undefined
): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (isAbsoluteTargetPath(trimmed) || !cdDir) {
    return normalizeTargetPath(trimmed, cwd);
  }
  const cleanCd = normalizePosixSegments(cdDir).replace(/\/+$/, "");
  const combined = cleanCd && cleanCd !== "." ? `${cleanCd}/${trimmed}` : trimmed;
  return normalizeTargetPath(combined, cwd);
}

/**
 * Canonical-action map for cross-tool aliasing:
 * catches bypasses like read -> cat -> head -> sed -> awk -> perl -> dd -> python/node one-liners
 * as well as `cd dir && ...`, benign stderr redirections, and read/grep pipelines.
 */
export function computeCanonicalAction(
  toolName: string,
  input: Record<string, unknown>,
  cwd?: string
): string | undefined {
  if (toolName === "read") {
    const p = extractFilePathFromInput(input);
    return p ? `read:${normalizeTargetPath(p, cwd)}` : undefined;
  }
  if (toolName === "grep") {
    const pat =
      typeof input.pattern === "string"
        ? input.pattern.trim()
        : typeof input.query === "string"
          ? input.query.trim()
          : "";
    const p = extractFilePathFromInput(input);
    if (!pat) return undefined;
    return `grep:${pat}:${p ? normalizeTargetPath(p, cwd) : "."}`;
  }
  if (toolName !== "bash") return undefined;

  let cmd =
    typeof input.command === "string"
      ? input.command.trim()
      : typeof input.cmd === "string"
        ? input.cmd.trim()
        : typeof input.script === "string"
          ? input.script.trim()
          : "";
  if (!cmd) return undefined;

  cmd = stripBenignStderrRedirections(cmd);

  // Unwrap leading `cd <dir> && <rest>` cleanly so relative paths resolve against <dir> then project cwd
  let cdDir: string | undefined;
  const cdPrefix = cmd.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s'";&|]+))\s*&&\s*([\s\S]+)$/);
  if (cdPrefix) {
    cdDir = cdPrefix[1] ?? cdPrefix[2] ?? cdPrefix[3];
    cmd = cdPrefix[4].trim();
  }

  const stages = splitUnquotedPipes(cmd);
  if (!stages) return undefined;

  const first = parseSingleReadOrGrepStage(stages[0], false);
  if (!first || first.kind === "slicer") return undefined;

  if (stages.length === 1) {
    if (first.kind === "read") {
      return `read:${resolveCanonicalShellPath(first.path, cdDir, cwd)}`;
    }
    const p = first.path ? resolveCanonicalShellPath(first.path, cdDir, cwd) : ".";
    return `grep:${first.pattern}:${p}`;
  }

  // Multi-stage pipeline: every downstream stage must be a benign slicer or grep filter
  const grepPatterns: string[] = [];
  for (let i = 1; i < stages.length; i++) {
    const parsed = parseSingleReadOrGrepStage(stages[i], true);
    if (!parsed) return undefined;
    if (parsed.kind === "read") return undefined; // unexpected file read mid-pipe
    if (parsed.kind === "grep") {
      if (parsed.path) return undefined;
      grepPatterns.push(parsed.pattern);
    }
  }

  if (first.kind === "read") {
    const normFile = resolveCanonicalShellPath(first.path, cdDir, cwd);
    if (grepPatterns.length > 0) {
      return `grep:${grepPatterns.join("|")}:${normFile}`;
    }
    return `read:${normFile}`;
  }

  const normPath = first.path ? resolveCanonicalShellPath(first.path, cdDir, cwd) : ".";
  const combinedPattern =
    grepPatterns.length > 0 ? `${first.pattern}|${grepPatterns.join("|")}` : first.pattern;
  return `grep:${combinedPattern}:${normPath}`;
}
