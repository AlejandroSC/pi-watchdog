import type { DetectorId } from "./detectors/types.ts";

export interface DetectorMatch {
  detector: DetectorId;
  action?: "warn" | "block" | "terminate";
  detail?: {
    count?: number;
    window?: number;
    fileName?: string;
    path?: string;
    summary?: string;
    validTools?: string[];
    depth?: number;
    maxDepth?: number;
    bytes?: number;
    limitBytes?: number;
    readAllowed?: boolean;
  };
}

/**
 * Sanitizes echoed values embedded inside WATCHDOG[...] messages so
 * untrusted tool inputs, filenames, or tool names cannot inject prompt delimiters,
 * control characters, or multi-line instructions back to the model.
 */
export function sanitizeReasonFragment(raw: string | undefined, maxLen = 48): string {
  if (!raw) return "";
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .replace(/[<>`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function formatBlockReason(match: DetectorMatch): string {
  const count = match.detail?.count;
  const window = match.detail?.window;

  switch (match.detector) {
    case "arg-size": {
      const kb = Math.round((match.detail?.bytes ?? 0) / 1024);
      const limitKb = Math.round((match.detail?.limitBytes ?? 0) / 1024);
      return `WATCHDOG[arg-size]:: Tool input (${kb} KB) exceeds limit (${limitKb} KB). Narrow the edit or write smaller chunks.`;
    }
    case "malformed-tool": {
      const base = sanitizeReasonFragment(match.detail?.summary, 96) || "Invalid or unknown tool invocation.";
      const valid = match.detail?.validTools?.slice(0, 10).map((t) => sanitizeReasonFragment(t, 24)).filter(Boolean);
      const suffix = valid && valid.length > 0 ? ` Valid tools: ${valid.join(", ")}.` : "";
      return `WATCHDOG[malformed-tool]:: ${base}${suffix}`;
    }
    case "dangerous-path":
      return "WATCHDOG[dangerous-path]:: Reading special devices, FIFOs, or oversized binary files is blocked. Inspect metadata or read a bounded text slice instead.";
    case "interactive-cmd":
      return "WATCHDOG[interactive-cmd]:: This command will wait for interactive input or run indefinitely. Use a non-interactive flag (e.g. --no-pager, -c) or a short timeout.";
    case "root-search":
      return "WATCHDOG[root-search]:: Searching from filesystem root wastes tokens. Narrow the search path to the project cwd.";
    case "file-copy": {
      const name = sanitizeReasonFragment(match.detail?.fileName, 40) || "this file";
      const n = count ?? 3;
      const ord = n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`;
      return `WATCHDOG[file-copy]:: ${name} would be the ${ord} numbered sibling file. Write one parameterized script that loops over all variants instead.`;
    }
    case "bash-loop":
      return "WATCHDOG[bash-loop]:: Hidden shell loop detected. Write one small parameterized script or run only the single target needed.";
    case "subagent-depth": {
      const d = match.detail?.depth ?? 0;
      const maxD = match.detail?.maxDepth ?? 3;
      return `WATCHDOG[subagent-depth]:: Subagent nesting depth (${d}) reached maxDepth (${maxD}). Execute directly or return findings to parent.`;
    }
    case "subagent-fanout":
      return `WATCHDOG[subagent-fanout]:: Issued ${count ?? 8} subagent delegations in the last ${window ?? 12} calls. Wait for active children or consolidate tasks.`;
    case "write-noop": {
      const summary = sanitizeReasonFragment(match.detail?.summary, 100);
      return `WATCHDOG[write-noop]:: ${summary || "Write/edit duplicates current file or oscillates between prior states."} Verify actual difference before editing.`;
    }
    case "read-offset": {
      const summary = sanitizeReasonFragment(match.detail?.summary, 110);
      return summary
        ? `WATCHDOG[read-offset]:: ${summary}`
        : "WATCHDOG[read-offset]:: Cumulative reads on this file exceeded the configured read-offset limit without an edit. Synthesize what you read or edit now.";
    }
    case "pagination-cap": {
      const summary = sanitizeReasonFragment(match.detail?.summary, 100);
      return `WATCHDOG[pagination-cap]:: ${summary || "Pagination limit or non-monotonic offset detected."} Stop paging and summarize current results.`;
    }
    case "paraphrase-dedup":
      return `WATCHDOG[paraphrase-dedup]:: Query or task repeats an earlier call with reworded phrasing (${count ?? 3}x). Synthesize existing results instead.`;
    case "repeat":
      return `WATCHDOG[repeat]:: This exact call ran ${count ?? 3} times with unchanged output. Change approach or write an [ESCALATE] note.`;
    case "cycle":
      return "WATCHDOG[cycle]:: Repeating tool-call cycle detected with no progress. Step back, summarize what is known, or try a different strategy.";
    case "frequency":
      return `WATCHDOG[frequency]:: This call already ran ${count ?? 10} times in the last ${window ?? 20} steps. Stop re-checking and change approach.`;
    case "output-stall":
      return `WATCHDOG[output-stall]:: The last ${count ?? 3} read/search calls used different arguments but returned identical output. Reconsider your target or strategy.`;
    case "repeated-error": {
      const summary = sanitizeReasonFragment(match.detail?.summary, 120);
      if (summary) return `WATCHDOG[repeated-error]:: ${summary}`;
      return `WATCHDOG[repeated-error]:: The same error occurred ${count ?? 3} times without progress. Inspect the root cause or write an [ESCALATE] note.`;
    }
    case "edit-loop": {
      const hint = match.detail?.readAllowed === false
        ? "Verify exact input fields before editing, or escalate."
        : "Re-read only the target line range before editing, or escalate.";
      return `WATCHDOG[edit-loop]:: Edits to this file failed ${count ?? 3} times without a successful edit. ${hint}`;
    }
    case "no-progress":
      return `WATCHDOG[no-progress]:: No file changes in ${count ?? 50} calls. Stop exploring and make a concrete edit or write an [ESCALATE] note.`;
    case "block-loop":
      return `WATCHDOG[block-loop]:: Permanently blocked in this run after ${count ?? 3} retries of the same blocked call. Stopping to avoid deadlock.`;
    case "run-block-budget":
      return `WATCHDOG[run-block-budget]:: Reached run block budget (${count ?? 10} total blocks). Stopping run so work does not stall.`;
    case "external-cancel":
      return "WATCHDOG[external-cancel]:: Parent orchestrator requested cancellation for this run nonce. Stopping cleanly.";
    case "reasoning-loop":
      return `WATCHDOG[reasoning-loop]:: Repeated identical reasoning/assistant block ${count ?? 3} times without progress. Stopping run.`;
    case "empty-turn":
      return `WATCHDOG[empty-turn]:: Model emitted ${count ?? 3} consecutive empty or repeated no-tool turns. Escalating.`;
    case "compaction-thrash":
      return `WATCHDOG[compaction-thrash]:: Context compacted ${count ?? 3} times with no file progress. Reduce scope or escalate.`;
    case "stream-loop":
      return `WATCHDOG[stream-loop]:: Repeated identical streaming chunk/clause ${count ?? 5} times mid-turn. Aborting generation to save tokens.`;
    default:
      return `WATCHDOG[${match.detector}]:: Watchdog triggered. Change approach or write an [ESCALATE] note.`;
  }
}

export function formatCircuitBreakerReason(match: DetectorMatch, maxConsecutiveBlocks: number): string {
  return `WATCHDOG[circuit-breaker]:: Reached block-friction limit (${maxConsecutiveBlocks}, last: ${match.detector}) without a meaningful pivot. Stopping this run—report current findings and blockers.`;
}
