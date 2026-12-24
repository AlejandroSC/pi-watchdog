import { findMatchingRoleKey, resolveEffectiveConfig } from "./defaults.ts";
import type { GuardConfig } from "./types.ts";

export function normalizePosixSegments(inputPath: string): string {
  const replaced = inputPath.trim().replace(/\\/g, "/");
  if (!replaced) return "";

  let prefix = "";
  let rest = replaced;
  const driveMatch = replaced.match(/^([A-Za-z]:)(\/.*|$)/);
  if (driveMatch) {
    prefix = driveMatch[1];
    rest = driveMatch[2] || "";
    if (rest.startsWith("/")) {
      prefix += "/";
      rest = rest.slice(1);
    }
  } else if (replaced.startsWith("/")) {
    prefix = "/";
    rest = replaced.replace(/^\/+/, "");
  }

  const isAbs = prefix === "/" || prefix.endsWith(":/");
  const parts = rest.split("/");
  const stack: string[] = [];

  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }

  if (prefix) {
    return `${prefix}${stack.join("/")}` || prefix;
  }
  return stack.join("/") || ".";
}

export function isAbsoluteTargetPath(norm: string): boolean {
  return norm.startsWith("/") || /^[A-Za-z]:\//.test(norm);
}

export function isCaseInsensitivePlatform(): boolean {
  return (
    typeof process !== "undefined" &&
    (process.platform === "win32" || process.platform === "darwin")
  );
}

export function normalizeTargetPath(
  rawPath: string,
  cwd?: string,
  caseInsensitive?: boolean
): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";

  const isWinPath =
    /^[A-Za-z]:/.test(trimmed) || (cwd ? /^[A-Za-z]:/.test(cwd.trim()) : false);
  const foldCase = caseInsensitive ?? (isWinPath || isCaseInsensitivePlatform());

  const finalize = (p: string): string => (foldCase ? p.toLowerCase() : p);

  if (cwd) {
    const normCwd = normalizePosixSegments(cwd);
    const resolvedTarget = isAbsoluteTargetPath(trimmed)
      ? normalizePosixSegments(trimmed)
      : normalizePosixSegments(
          normCwd && normCwd !== "." ? `${normCwd.replace(/\/+$/, "")}/${trimmed}` : trimmed
        );

    const foldedTarget = finalize(resolvedTarget);
    const foldedCwd = finalize(normCwd);

    if (foldedCwd && foldedCwd !== "/" && foldedCwd !== ".") {
      const cleanCwd = foldedCwd.replace(/\/+$/, "");
      if (foldedTarget === cleanCwd) return ".";
      if (foldedTarget.startsWith(`${cleanCwd}/`)) {
        return foldedTarget.slice(cleanCwd.length + 1);
      }
    } else if (foldedCwd === "/" && foldedTarget.startsWith("/")) {
      return foldedTarget.slice(1) || "/";
    }
    return foldedTarget;
  }

  return finalize(normalizePosixSegments(trimmed));
}

const FILE_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "filepath",
  "file",
  "target",
  "targetPath",
  "target_path",
  "filename",
  "fileName",
  "destination",
  "dest",
  "src",
  "source",
  "document",
] as const;

export function extractFilePathFromInput(
  input: Record<string, unknown> | undefined
): string | undefined {
  if (!input) return undefined;
  for (const key of FILE_PATH_KEYS) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export function resolveActiveTools(
  knownTools?: string[],
  hiddenTools?: string[]
): Set<string> | null {
  if (!knownTools) return null;
  const hidden = new Set(hiddenTools ?? []);
  const active = new Set<string>();
  for (const t of knownTools) {
    if (!hidden.has(t)) active.add(t);
  }
  return active;
}

export function isDetectorDisabled(config: GuardConfig, detectorId: string): boolean {
  return config.disableDetectors.includes("*") || config.disableDetectors.includes(detectorId);
}

export function inferAgentRole(
  config: GuardConfig,
  knownTools?: string[],
  hiddenTools?: string[],
  roleHint?: string,
  everActiveTools?: Set<string> | string[]
): string {
  const pinned = config.subagents.roleBehavior?.trim();
  if (pinned && pinned.toLowerCase() !== "auto") {
    return pinned;
  }

  const active = resolveActiveTools(knownTools, hiddenTools);
  let effectiveActive = active;
  if (everActiveTools) {
    const union = new Set<string>(active ?? []);
    for (const t of everActiveTools) {
      union.add(t);
    }
    if (union.size > 0) {
      effectiveActive = union;
    }
  }

  const hint = roleHint?.trim().toLowerCase();
  if (hint) {
    // 1. Exact case-insensitive match against configured roleOverrides keys
    const overrideKey = findMatchingRoleKey(config.subagents.roleOverrides, hint);
    if (overrideKey) return overrideKey;

    // 2. Built-in alias mapping
    if (
      hint.includes("review") ||
      hint.includes("scout") ||
      hint.includes("audit") ||
      hint.includes("read-only")
    ) {
      return "reviewer";
    }
    if (hint.includes("research") || hint.includes("explore")) {
      return "researcher";
    }
    if (hint.includes("write-only")) return "write-only";
    if (
      hint.includes("orchestr") ||
      hint.includes("coord") ||
      hint.includes("lead") ||
      hint.includes("planner")
    ) {
      return "orchestrator";
    }
    if (
      hint.includes("coder") ||
      hint.includes("implement") ||
      hint.includes("writer") ||
      hint.includes("worker")
    ) {
      if (
        effectiveActive &&
        effectiveActive.has("write") &&
        !effectiveActive.has("edit") &&
        !effectiveActive.has("bash") &&
        !config.subagents.readTools.some((t) => effectiveActive.has(t))
      ) {
        return "write-only";
      }
      return "coder";
    }
    if (hint === "standard") return "standard";

    // 3. Preserve unknown explicit hints normalized to lowercase so custom rules can target them
    return hint;
  }

  if (!config.subagents.inferRoleFromTools) return "standard";
  if (!effectiveActive || effectiveActive.size === 0) return "standard";

  const hasSubagentTool = config.subagents.subagentTools.some((t) => effectiveActive.has(t));
  if (hasSubagentTool) return "orchestrator";

  const hasRead = config.subagents.readTools.some((t) => effectiveActive.has(t));
  const hasWriteTool = config.subagents.writeTools.some((t) => effectiveActive.has(t));
  const hasWrite = effectiveActive.has("write");
  const hasEdit = effectiveActive.has("edit");
  const hasBash = effectiveActive.has("bash");

  if (!hasWriteTool && hasRead) {
    return "reviewer";
  }
  if (hasWrite && !hasEdit && !hasRead && !hasBash) {
    return "write-only";
  }
  if (hasWriteTool && !hasRead) {
    return "coder";
  }
  return "standard";
}

export interface RoleResolutionState {
  knownTools?: string[];
  hiddenTools?: string[];
  roleHint?: string;
  everActiveTools?: Set<string>;
  detectedRole?: string;
}

/**
 * Shared role inference + override resolution used consistently by guard,
 * turn-guard, and host lifecycle hooks.
 */
export function resolveRoleAndConfig(
  baseConfig: GuardConfig,
  state: RoleResolutionState
): { role: string; effective: GuardConfig } {
  const role = inferAgentRole(
    baseConfig,
    state.knownTools,
    state.hiddenTools,
    state.roleHint,
    state.everActiveTools && state.everActiveTools.size > 0 ? state.everActiveTools : undefined
  );
  state.detectedRole = role;
  return { role, effective: resolveEffectiveConfig(baseConfig, role) };
}
