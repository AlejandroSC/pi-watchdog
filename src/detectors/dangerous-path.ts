import { extractFilePathFromInput, tokenizeShellArgs } from "../state.ts";
import {
  extractBashCommand,
  extractSubshellCommands,
  extractSubshells,
  hasReadLimit,
  resolvePathForFs,
  splitShellSegmentsQuoteAware,
  stripShellStringsAndHeredocs,
  type Detector,
  type DetectorContext,
} from "./types.ts";

const BLACKLISTED_DEVICE_PATHS = new Set([
  "/dev/random",
  "/dev/urandom",
  "/dev/zero",
  "/dev/full",
  "/dev/stdin",
  "/dev/tty",
  "/dev/ptmx",
  "/proc/kcore",
]);

const BINARY_EXTENSIONS = new Set([
  ".bin", ".exe", ".dll", ".so", ".dylib", ".a", ".o", ".wasm",
  ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".mp3", ".mp4", ".wav", ".mov",
  ".pdf", ".sqlite", ".db", ".parquet",
]);

function isBlacklistedDevicePath(p: string): boolean {
  const norm = p.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/").toLowerCase();
  if (norm === "/dev/null") return false;
  if (BLACKLISTED_DEVICE_PATHS.has(norm)) return true;
  if (/^\/proc\/(?:\d+|self)\/mem$/.test(norm)) return true;
  return false;
}

function hasBinaryExtension(p: string): boolean {
  const lower = p.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return false;
  return BINARY_EXTENSIONS.has(lower.slice(dot));
}

function extractTokenPaths(token: string): string[] {
  const clean = token.trim();
  if (!clean) return [];
  const out: string[] = [];
  // Handle redirection prefixes like `>file`, `>>file`, `2>/dev/full`, `<file`
  const redirMatch = clean.match(/^(?:\d*>>?|<)(.+)$/);
  if (redirMatch?.[1]) {
    out.push(redirMatch[1]);
  }
  // Handle key=value args like `if=/dev/zero` or `of=/dev/full`
  const eqIdx = clean.indexOf("=");
  if (eqIdx > 0 && eqIdx < clean.length - 1) {
    out.push(clean.slice(eqIdx + 1));
  }
  out.push(clean);
  return out;
}

function segmentTargetsDangerousDevice(seg: string): boolean {
  const tokens = tokenizeShellArgs(seg);
  if (tokens.length === 0) return false;

  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  const bin = tokens[idx] ?? "";
  const isTextPrinter = bin === "echo" || bin === "printf";

  // Check explicit bounded reads per-segment (`dd if=/dev/zero ... count=...`, `head -c N /dev/urandom`),
  // while NEVER exempting output redirections (`>`, `>>`) to dangerous devices such as `/dev/full`.
  const isBoundedDd =
    bin === "dd" &&
    tokens.some((t) => /^count=\d+$/.test(t)) &&
    !tokens.some((t) => t.startsWith("of=") && isBlacklistedDevicePath(t.slice(3)));
  const isBoundedHead =
    bin === "head" &&
    tokens.some((t, i) => (t === "-c" && /^\d+$/.test(tokens[i + 1] ?? "")) || /^-c\d+$/.test(t));

  const isSearchTool =
    bin === "grep" || bin === "rg" || bin === "ag" || bin === "ack";
  const patternTokenIndices = new Set<number>();
  if (isSearchTool) {
    let sawExplicitPattern = false;
    let firstPositionalIdx = -1;
    for (let i = idx + 1; i < tokens.length; i++) {
      const arg = tokens[i];
      if (arg === "--") {
        if (!sawExplicitPattern && i + 1 < tokens.length) {
          patternTokenIndices.add(i + 1);
        }
        break;
      }
      if ((arg === "-e" || arg === "--regexp") && i + 1 < tokens.length) {
        sawExplicitPattern = true;
        patternTokenIndices.add(i + 1);
        i++;
        continue;
      }
      if (arg.startsWith("--regexp=")) {
        sawExplicitPattern = true;
        patternTokenIndices.add(i);
        continue;
      }
      if ((arg === "-A" || arg === "-B" || arg === "-C" || arg === "-m" || arg === "-g" || arg === "--glob" || arg === "-t" || arg === "--type" || arg === "-f" || arg === "--file") && i + 1 < tokens.length) {
        i++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (firstPositionalIdx === -1) {
        firstPositionalIdx = i;
        if (sawExplicitPattern) break;
      }
    }
    if (!sawExplicitPattern && firstPositionalIdx !== -1) {
      patternTokenIndices.add(firstPositionalIdx);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === ">" || t === ">>" || /^\d*>>?$/.test(t)) {
      const target = tokens[i + 1];
      if (target && isBlacklistedDevicePath(target)) return true;
    } else if (/^\d*>>?.+$/.test(t)) {
      const redirTarget = t.replace(/^\d*>>?/, "");
      if (isBlacklistedDevicePath(redirTarget)) return true;
    }
    if (isTextPrinter || isBoundedDd || isBoundedHead || patternTokenIndices.has(i)) {
      continue;
    }

    for (const candidate of extractTokenPaths(t)) {
      if (isBlacklistedDevicePath(candidate)) {
        return true;
      }
    }
  }

  return false;
}

function bashTargetsDangerousDevice(cmd: string, depth = 0): boolean {
  if (depth > 4) return false;
  const cleaned = stripShellStringsAndHeredocs(cmd, {
    stripDoubleQuotes: false,
    stripSingleQuotes: false,
  });
  for (const seg of splitShellSegmentsQuoteAware(cleaned)) {
    if (segmentTargetsDangerousDevice(seg)) {
      return true;
    }
  }
  for (const inner of extractSubshellCommands(cleaned)) {
    if (bashTargetsDangerousDevice(inner, depth + 1)) {
      return true;
    }
  }
  for (const sub of extractSubshells(cleaned)) {
    if (bashTargetsDangerousDevice(sub, depth + 1)) {
      return true;
    }
  }
  return false;
}

export const dangerousPathDetector: Detector = {
  id: "dangerous-path",
  check(ctx: DetectorContext) {
    const actionMode = ctx.config.dangerousPathAction;
    if (actionMode === "off") return null;

    if (ctx.current.tool === "bash") {
      const cmd = extractBashCommand(ctx.input);
      if (!cmd) return null;
      if (bashTargetsDangerousDevice(cmd)) {
        return {
          detector: "dangerous-path",
          action: actionMode === "block" ? "block" : "warn",
        };
      }
      return null;
    }

    if (ctx.current.tool !== "read" && ctx.current.tool !== "write" && ctx.current.tool !== "edit") {
      return null;
    }

    const rawPath = extractFilePathFromInput(ctx.input);
    if (!rawPath) return null;

    const normRaw = rawPath.trim().replace(/\\/g, "/").toLowerCase();
    if (normRaw === "/dev/null") {
      return null;
    }

    if (isBlacklistedDevicePath(rawPath)) {
      return {
        detector: "dangerous-path",
        action: actionMode === "block" ? "block" : "warn",
      };
    }

    if (ctx.fs.statSync) {
      const absPath = resolvePathForFs(rawPath, ctx.cwd);
      try {
        const st = ctx.fs.statSync(absPath);
        if (st) {
          if (st.isFIFO || st.isCharacterDevice || st.isBlockDevice || st.isSocket) {
            return {
              detector: "dangerous-path",
              action: actionMode === "block" ? "block" : "warn",
            };
          }
          if (ctx.current.tool === "read") {
            const maxBytes = ctx.config.maxReadFileBytes;
            if (maxBytes > 0 && st.size > maxBytes) {
              if (hasBinaryExtension(rawPath) || !hasReadLimit(ctx.input)) {
                return {
                  detector: "dangerous-path",
                  action: actionMode === "block" ? "block" : "warn",
                  detail: { bytes: st.size, limitBytes: maxBytes },
                };
              }
            }
          }
        }
      } catch {
        // Ignore stat error
      }
    }

    return null;
  },
};
