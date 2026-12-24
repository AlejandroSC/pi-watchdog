import { sanitizeReasonFragment } from "./guidance.ts";
import type { RunState } from "./state.ts";
import type { BeforeAgentStartEvent, GuardConfig } from "./types.ts";

export const GUARD_PROMPT_SECTION_ID = "watchdog";
export const GUARD_DIGEST_SECTION_ID = "watchdog-digest";
export const GUARD_WARNINGS_SECTION_ID = "watchdog-warnings";

export const GUARD_PROMPT_TEXT = [
  "- Never repeat identical tool calls when output is unchanged; change approach.",
  "- Prefer one parameterized script over similar calls or numbered probe files.",
  "- Use non-interactive flags (--no-pager, -c, -e); avoid pagers or REPLs.",
  "- Follow block reasons directly; do not retry blocked calls.",
  "- Search only project cwd, never filesystem root.",
  "- After 2 identical failures, stop and write a short ESCALATE note.",
].join("\n");

const LOOP_PRONE_TOOLS = new Set(["bash", "read", "write", "edit", "grep", "find", "ls"]);

export function hasActiveLoopProneTools(
  selectedTools?: string[],
  hiddenTools?: string[]
): boolean {
  const hidden = new Set(hiddenTools ?? []);
  if (selectedTools === undefined) {
    for (const tool of LOOP_PRONE_TOOLS) {
      if (!hidden.has(tool)) return true;
    }
    return false;
  }
  for (const tool of selectedTools) {
    if (LOOP_PRONE_TOOLS.has(tool) && !hidden.has(tool)) {
      return true;
    }
  }
  return false;
}

export type PromptRunState = Partial<
  Pick<
    RunState,
    | "knownTools"
    | "hiddenTools"
    | "everActiveTools"
    | "promptReinjectPending"
    | "pendingInBandWarnings"
    | "blockedCalls"
    | "totalBlocksInRun"
    | "editFailuresByPath"
    | "writeHistoryByPath"
    | "calls"
    | "lastTripDetector"
  >
>;

/**
 * Builds a brief, deterministic summary of recent blocks, edit failures, and
 * written files to inject once immediately after context compaction (DeLoop) so
 * the resumed agent does not repeat forgotten failures.
 */
export function buildPostCompactionDigest(state: PromptRunState | undefined): string | null {
  if (!state) return null;

  const lines: string[] = [];

  const writtenPaths: string[] = [];
  if (state.writeHistoryByPath) {
    for (const p of state.writeHistoryByPath.keys()) {
      const clean = sanitizeReasonFragment(p, 48);
      if (clean && !writtenPaths.includes(clean)) writtenPaths.push(clean);
    }
  }
  if (state.calls) {
    for (const c of state.calls) {
      if ((c.tool === "write" || c.tool === "edit") && !c.isError && c.targetPath) {
        const clean = sanitizeReasonFragment(c.targetPath, 48);
        if (clean && !writtenPaths.includes(clean)) writtenPaths.push(clean);
      }
    }
  }
  if (writtenPaths.length > 0) {
    const shown = writtenPaths.slice(-5);
    const extra = writtenPaths.length > 5 ? ` (+${writtenPaths.length - 5} more)` : "";
    lines.push(`- Modified paths: ${shown.join(", ")}${extra}`);
  }

  const failedEdits: string[] = [];
  if (state.editFailuresByPath) {
    for (const [p, count] of state.editFailuresByPath.entries()) {
      if (count > 0) {
        const clean = sanitizeReasonFragment(p, 48);
        if (clean) failedEdits.push(`${clean} (${count}x)`);
      }
    }
  }
  if (failedEdits.length > 0) {
    lines.push(`- Failing edit targets: ${failedEdits.slice(-4).join(", ")}`);
  }

  const recentErrors: string[] = [];
  if (state.calls) {
    for (let i = state.calls.length - 1; i >= 0 && recentErrors.length < 4; i--) {
      const c = state.calls[i];
      if (!c.isError) continue;
      const t = sanitizeReasonFragment(c.tool, 24);
      const p = c.targetPath ? `(${sanitizeReasonFragment(c.targetPath, 32)})` : "";
      const label = `${t}${p}`;
      if (label && !recentErrors.includes(label)) {
        recentErrors.push(label);
      }
    }
  }
  if (recentErrors.length > 0) {
    lines.push(`- Recent failing calls: ${recentErrors.join(", ")}`);
  }

  const blockCount = state.totalBlocksInRun ?? state.blockedCalls?.length ?? 0;
  if (blockCount > 0) {
    const blockedTools: string[] = [];
    if (state.blockedCalls) {
      for (let i = state.blockedCalls.length - 1; i >= 0 && blockedTools.length < 4; i--) {
        const t = sanitizeReasonFragment(state.blockedCalls[i].tool, 24);
        if (t && !blockedTools.includes(t)) blockedTools.push(t);
      }
    }
    const lastDet = state.lastTripDetector
      ? `last=${sanitizeReasonFragment(state.lastTripDetector, 28)}`
      : "";
    const detail = [lastDet, blockedTools.length > 0 ? `tools=${blockedTools.join(",")}` : ""]
      .filter(Boolean)
      .join(", ");
    lines.push(`- Watchdog blocks before compaction: ${blockCount}${detail ? ` (${detail})` : ""}`);
  }

  if (lines.length === 0) return null;
  return [
    "Post-compaction run digest (avoid repeating prior dead ends):",
    ...lines,
  ].join("\n");
}

function buildInBandWarningsText(warnings: string[] | undefined): string | null {
  if (!warnings || warnings.length === 0) return null;
  const lines = warnings
    .map((w) => sanitizeReasonFragment(w, 220))
    .filter(Boolean)
    .map((w) => `- ${w}`);
  if (lines.length === 0) return null;
  return [
    "Watchdog advisory warnings from your last step (change approach to avoid wasted turns):",
    ...lines,
  ].join("\n");
}

function stripFallbackSection(appendSystemPrompt: string | undefined, sectionId: string): string | undefined {
  if (!appendSystemPrompt) return appendSystemPrompt;
  const tagPattern = new RegExp(`\\n?<${sectionId}>[\\s\\S]*?</${sectionId}>\\n?`, "g");
  return appendSystemPrompt.replace(tagPattern, "\n").trim();
}

/**
 * Mutates event.systemPromptOptions in-place and returns undefined so Pi's
 * system prompt is never frozen (forceSystemPrompt stays false).
 * Order-independent: safe even if session_start never fired before before_agent_start.
 */
export function applyGuardPrompt(
  event: BeforeAgentStartEvent | undefined,
  config: Pick<GuardConfig, "mode" | "disablePrompt">,
  state?: PromptRunState
): undefined {
  const opts = event?.systemPromptOptions;
  if (!opts) return undefined;

  const isPostCompactionTurn = Boolean(state?.promptReinjectPending);
  const digestText = isPostCompactionTurn ? buildPostCompactionDigest(state) : null;

  const shouldInject =
    config.mode !== "off" &&
    !config.disablePrompt &&
    hasActiveLoopProneTools(opts.selectedTools, opts.hiddenTools);
  const shouldInjectDigest = shouldInject && digestText !== null;

  const warningsText =
    config.mode !== "off" ? buildInBandWarningsText(state?.pendingInBandWarnings) : null;
  const shouldInjectWarnings = warningsText !== null;

  if (state) {
    if (Array.isArray(opts.hiddenTools)) {
      state.hiddenTools = [...opts.hiddenTools];
    }
    if (Array.isArray(opts.selectedTools)) {
      state.knownTools = [...opts.selectedTools];
      state.everActiveTools ??= new Set<string>();
      const hidden = new Set(opts.hiddenTools ?? []);
      for (const tool of opts.selectedTools) {
        if (!hidden.has(tool)) {
          state.everActiveTools.add(tool);
        }
      }
    }
    if (shouldInject) {
      state.promptReinjectPending = false;
    }
    if (shouldInjectWarnings && state.pendingInBandWarnings) {
      state.pendingInBandWarnings.length = 0;
    }
  }

  if (opts.sections && typeof opts.sections === "object") {
    if (Array.isArray(opts.sections)) {
      const sections = opts.sections;
      const upsertSection = (id: string, content: string | null): void => {
        const idx = sections.findIndex((s) => s.header === id || s.title === id);
        if (content !== null) {
          const entry = { header: id, content };
          if (idx >= 0) sections[idx] = entry;
          else sections.push(entry);
        } else if (idx >= 0) {
          sections.splice(idx, 1);
        }
      };
      upsertSection(GUARD_PROMPT_SECTION_ID, shouldInject ? GUARD_PROMPT_TEXT : null);
      upsertSection(GUARD_DIGEST_SECTION_ID, shouldInjectDigest && digestText ? digestText : null);
      upsertSection(GUARD_WARNINGS_SECTION_ID, shouldInjectWarnings && warningsText ? warningsText : null);
      return undefined;
    }

    if (shouldInject) {
      opts.sections[GUARD_PROMPT_SECTION_ID] = GUARD_PROMPT_TEXT;
    } else {
      delete opts.sections[GUARD_PROMPT_SECTION_ID];
    }

    if (shouldInjectDigest && digestText) {
      opts.sections[GUARD_DIGEST_SECTION_ID] = digestText;
    } else {
      delete opts.sections[GUARD_DIGEST_SECTION_ID];
    }

    if (shouldInjectWarnings && warningsText) {
      opts.sections[GUARD_WARNINGS_SECTION_ID] = warningsText;
    } else {
      delete opts.sections[GUARD_WARNINGS_SECTION_ID];
    }
    return undefined;
  }

  // Fallback for older Pi hosts without systemPromptOptions.sections
  const block = `<${GUARD_PROMPT_SECTION_ID}>\n${GUARD_PROMPT_TEXT}\n</${GUARD_PROMPT_SECTION_ID}>`;
  if (shouldInject) {
    const existing = opts.appendSystemPrompt ?? "";
    if (!existing.includes(`<${GUARD_PROMPT_SECTION_ID}>`)) {
      opts.appendSystemPrompt = existing ? `${existing.trimEnd()}\n\n${block}` : block;
    }
  } else if (opts.appendSystemPrompt) {
    opts.appendSystemPrompt = stripFallbackSection(opts.appendSystemPrompt, GUARD_PROMPT_SECTION_ID);
  }

  if (shouldInjectDigest && digestText) {
    const cleaned = stripFallbackSection(opts.appendSystemPrompt, GUARD_DIGEST_SECTION_ID) ?? "";
    const digestBlock = `<${GUARD_DIGEST_SECTION_ID}>\n${digestText}\n</${GUARD_DIGEST_SECTION_ID}>`;
    opts.appendSystemPrompt = cleaned ? `${cleaned.trimEnd()}\n\n${digestBlock}` : digestBlock;
  } else if (opts.appendSystemPrompt) {
    opts.appendSystemPrompt = stripFallbackSection(opts.appendSystemPrompt, GUARD_DIGEST_SECTION_ID);
  }

  if (shouldInjectWarnings && warningsText) {
    const cleaned = stripFallbackSection(opts.appendSystemPrompt, GUARD_WARNINGS_SECTION_ID) ?? "";
    const warningsBlock = `<${GUARD_WARNINGS_SECTION_ID}>\n${warningsText}\n</${GUARD_WARNINGS_SECTION_ID}>`;
    opts.appendSystemPrompt = cleaned ? `${cleaned.trimEnd()}\n\n${warningsBlock}` : warningsBlock;
  } else if (opts.appendSystemPrompt) {
    opts.appendSystemPrompt = stripFallbackSection(opts.appendSystemPrompt, GUARD_WARNINGS_SECTION_ID);
  }

  return undefined;
}
