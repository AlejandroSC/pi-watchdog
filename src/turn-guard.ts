import { formatBlockReason } from "./guidance.ts";
import {
  isDetectorDisabled,
  monotonicNowMs,
  normalizeOutputText,
  queueInBandWarning,
  resolveRoleAndConfig,
  sha256Hex,
  type RunState,
} from "./state.ts";
import {
  createChannelStreamState,
  ingestDeltaChunk,
  peekTrailingRepeatCount,
  STREAM_MIN_TOTAL_CHARS,
  STREAM_SCAN_STEP_CHARS,
  syncSnapshotToChannel,
  type ChannelStreamState,
} from "./stream-loop.ts";
import type {
  ExtensionContext,
  GuardConfig,
  HashFunction,
  MessageUpdateEvent,
  SessionCompactEvent,
  TurnEndEvent,
} from "./types.ts";

export interface StreamTripInfo {
  action: "observe" | "warn" | "terminate";
  detector: "stream-loop";
  count: number;
  reason: string;
  channel: "thinking" | "text";
}

export interface TurnTripInfo {
  action: "observe" | "warn" | "terminate";
  detector: "reasoning-loop" | "empty-turn" | "compaction-thrash";
  reason: string;
}

export interface TurnGuardOptions {
  now?: () => number;
  hasher?: HashFunction;
  onStreamTrip?: (info: StreamTripInfo, state: RunState) => void;
  onTurnEvent?: (info: TurnTripInfo, state: RunState) => void;
}

const XML_THINKING_MATCH_RE = /<thinking>([\s\S]*?)<\/thinking>/gi;
const XML_THINKING_STRIP_RE = /<thinking>[\s\S]*?<\/thinking>/gi;

function extractXmlThinkingAndText(
  raw: string,
  thinkingTexts: string[],
  assistantTexts: string[]
): void {
  for (const m of raw.matchAll(XML_THINKING_MATCH_RE)) {
    if (m[1]?.trim()) thinkingTexts.push(m[1]);
  }
  const outside = raw.replace(XML_THINKING_STRIP_RE, "").trim();
  if (outside) assistantTexts.push(outside);
}

export function extractMessageReasoningParts(message: unknown): {
  thinkingTexts: string[];
  assistantTexts: string[];
  hasToolCallBlock: boolean;
  observable: boolean;
} {
  if (!message || typeof message !== "object") {
    return {
      thinkingTexts: [],
      assistantTexts: [],
      hasToolCallBlock: false,
      observable: typeof message === "string",
    };
  }

  const msg = message as Record<string, unknown>;
  const thinkingTexts: string[] = [];
  const assistantTexts: string[] = [];
  let hasToolCallBlock = false;

  if (typeof msg.thinking === "string" && msg.thinking.trim()) {
    thinkingTexts.push(msg.thinking);
  }

  const content = msg.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed) {
      // Extract <thinking>...</thinking> XML tags used on cross-model switch in pi-mono
      extractXmlThinkingAndText(trimmed, thinkingTexts, assistantTexts);
    }
    return { thinkingTexts, assistantTexts, hasToolCallBlock, observable: true };
  }

  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
        thinkingTexts.push(b.thinking);
      } else if (b.type === "thinking" && typeof b.text === "string" && b.text.trim()) {
        thinkingTexts.push(b.text);
      } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        extractXmlThinkingAndText(b.text, thinkingTexts, assistantTexts);
      } else if (b.type === "toolCall" || b.type === "tool_use") {
        hasToolCallBlock = true;
      }
    }
    return { thinkingTexts, assistantTexts, hasToolCallBlock, observable: true };
  }

  return {
    thinkingTexts,
    assistantTexts,
    hasToolCallBlock,
    observable: typeof msg.text === "string",
  };
}

function resetManualCompactionState(state: RunState, halveCallsSinceWrite: boolean): void {
  state.reasoningHashes = [];
  state.emptyTurnStreak = 0;
  state.lastNonToolTextHash = undefined;
  state.consecutiveBlocks = 0;
  state.cleanAllowedStreak = 0;
  state.readCoverageByPath.clear();
  if (halveCallsSinceWrite) {
    state.callsSinceLastWrite = Math.floor(state.callsSinceLastWrite / 2);
  }
}

function emitTurnAdvisoryOrTrip(
  detector: "reasoning-loop" | "empty-turn" | "compaction-thrash",
  reason: string,
  ctx: ExtensionContext | undefined,
  state: RunState,
  config: GuardConfig,
  onTurnEvent?: (info: TurnTripInfo, state: RunState) => void
): void {
  if (config.mode === "observe" || config.mode === "warn") {
    const action = config.mode === "warn" ? "warn" : "observe";
    if (!config.disableNotifications) {
      ctx?.ui?.notify?.(`[${action}] ${reason}`, "warning");
    }
    if (action === "warn") {
      queueInBandWarning(state, reason);
    }
    onTurnEvent?.({ action, detector, reason }, state);
    return;
  }

  if (!config.disableNotifications) {
    ctx?.ui?.notify?.(reason, "error");
  }
  state.tripped = true;
  state.lastTripDetector = detector;
  state.lastBlockReason = reason;
  state.pendingReasoningBlock = { detector, reason };
  onTurnEvent?.({ action: "terminate", detector, reason }, state);
}

export function createTurnGuard(options: TurnGuardOptions = {}) {
  const hasInjectedClock = typeof options.now === "function";
  const now = options.now ?? (() => monotonicNowMs());
  const hasher = options.hasher ?? sha256Hex;

  let compactionCycleActive = false;
  let disposed = false;

  let thinkingStream: ChannelStreamState = createChannelStreamState();
  let textStream: ChannelStreamState = createChannelStreamState();
  let streamTrippedThisMessage = false;

  function resetStreamBuffers(): void {
    thinkingStream = createChannelStreamState();
    textStream = createChannelStreamState();
    streamTrippedThisMessage = false;
  }

  function reset(): void {
    compactionCycleActive = false;
    resetStreamBuffers();
  }

  function dispose(): void {
    disposed = true;
    reset();
  }

  function handleMessageStart(): void {
    resetStreamBuffers();
  }

  function handleMessageEnd(): void {
    resetStreamBuffers();
  }

  function evaluateChannelState(
    channel: "thinking" | "text",
    ch: ChannelStreamState,
    observedMaxRepeat: number,
    sawBoundary: boolean,
    ctx: ExtensionContext | undefined,
    state: RunState,
    config: GuardConfig
  ): { triggered: boolean; aborted: boolean; reason?: string } {
    if (ch.rawChars < STREAM_MIN_TOTAL_CHARS) {
      return { triggered: false, aborted: false };
    }
    if (
      observedMaxRepeat < config.streamLoopThreshold &&
      ch.pendingChars < STREAM_SCAN_STEP_CHARS &&
      !sawBoundary
    ) {
      return { triggered: false, aborted: false };
    }

    ch.pendingChars = 0;
    const tailRepeat = peekTrailingRepeatCount(ch, config.streamLoopThreshold, hasher);
    const maxRepeat = Math.max(observedMaxRepeat, tailRepeat);
    if (maxRepeat < config.streamLoopThreshold) {
      return { triggered: false, aborted: false };
    }

    streamTrippedThisMessage = true;
    const reason = formatBlockReason({
      detector: "stream-loop",
      detail: { count: maxRepeat },
    });

    if (config.mode === "observe" || config.mode === "warn") {
      const action = config.mode === "warn" ? "warn" : "observe";
      if (!config.disableNotifications) {
        ctx?.ui?.notify?.(`[${action}] ${reason}`, "warning");
      }
      if (action === "warn") {
        queueInBandWarning(state, reason);
      }
      options.onStreamTrip?.(
        { action, detector: "stream-loop", count: maxRepeat, reason, channel },
        state
      );
      return { triggered: true, aborted: false, reason };
    }

    state.tripped = true;
    state.lastTripDetector = "stream-loop";
    state.lastBlockReason = reason;
    state.pendingReasoningBlock = { detector: "stream-loop", reason };
    if (!config.disableNotifications) {
      ctx?.ui?.notify?.(reason, "error");
    }
    options.onStreamTrip?.(
      { action: "terminate", detector: "stream-loop", count: maxRepeat, reason, channel },
      state
    );
    try {
      ctx?.abort?.();
    } catch {
      // Fail-open if host abort throws
    }

    return { triggered: true, aborted: true, reason };
  }

  function handleMessageUpdate(
    event: MessageUpdateEvent | undefined,
    ctx: ExtensionContext | undefined,
    state: RunState,
    baseConfig: GuardConfig
  ): { triggered: boolean; aborted: boolean; reason?: string } {
    if (disposed || !event) return { triggered: false, aborted: false };
    const { effective: config } = resolveRoleAndConfig(baseConfig, state);
    if (
      config.mode === "off" ||
      config.streamLoopThreshold <= 0 ||
      isDetectorDisabled(config, "stream-loop")
    ) {
      return { triggered: false, aborted: false };
    }
    const ame = event.assistantMessageEvent;
    if (ame && typeof ame === "object" && ame.type === "start") {
      resetStreamBuffers();
      return { triggered: false, aborted: false };
    }
    if (streamTrippedThisMessage) {
      return { triggered: false, aborted: false };
    }

    let checkThinking = false;
    let checkText = false;
    let thinkingMax = 0;
    let thinkingBoundary = false;
    let textMax = 0;
    let textBoundary = false;

    if (ame && typeof ame === "object") {
      const t = typeof ame.type === "string" ? ame.type : "";
      if (t === "thinking_start") {
        thinkingStream = createChannelStreamState();
      } else if (t === "text_start") {
        textStream = createChannelStreamState();
      } else if (t === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        const res = ingestDeltaChunk(
          "thinking",
          thinkingStream,
          ame.delta,
          config.streamLoopThreshold,
          hasher
        );
        thinkingMax = res.maxRepeat;
        thinkingBoundary = res.sawBoundary;
        checkThinking = true;
      } else if (t === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        const res = ingestDeltaChunk(
          "text",
          textStream,
          ame.delta,
          config.streamLoopThreshold,
          hasher
        );
        textMax = res.maxRepeat;
        textBoundary = res.sawBoundary;
        checkText = true;
      } else if ((t === "thinking_end" || t === "thinking") && typeof ame.content === "string") {
        const res = syncSnapshotToChannel(
          "thinking",
          thinkingStream,
          ame.content,
          config.streamLoopThreshold,
          hasher
        );
        thinkingStream = res.nextState;
        thinkingMax = res.maxRepeat;
        thinkingBoundary = res.sawBoundary;
        checkThinking = res.maxRepeat > 0 || res.sawBoundary || thinkingStream.pendingChars > 0;
      } else if ((t === "text_end" || t === "text") && typeof ame.content === "string") {
        const res = syncSnapshotToChannel(
          "text",
          textStream,
          ame.content,
          config.streamLoopThreshold,
          hasher
        );
        textStream = res.nextState;
        textMax = res.maxRepeat;
        textBoundary = res.sawBoundary;
        checkText = res.maxRepeat > 0 || res.sawBoundary || textStream.pendingChars > 0;
      }
    } else if (event.message !== undefined) {
      const parsed = extractMessageReasoningParts(event.message);
      if (parsed.thinkingTexts.length > 0) {
        const res = syncSnapshotToChannel(
          "thinking",
          thinkingStream,
          parsed.thinkingTexts.join("\n"),
          config.streamLoopThreshold,
          hasher
        );
        thinkingStream = res.nextState;
        thinkingMax = res.maxRepeat;
        thinkingBoundary = res.sawBoundary;
        checkThinking = res.maxRepeat > 0 || res.sawBoundary || thinkingStream.pendingChars > 0;
      }
      if (parsed.assistantTexts.length > 0) {
        const res = syncSnapshotToChannel(
          "text",
          textStream,
          parsed.assistantTexts.join("\n"),
          config.streamLoopThreshold,
          hasher
        );
        textStream = res.nextState;
        textMax = res.maxRepeat;
        textBoundary = res.sawBoundary;
        checkText = res.maxRepeat > 0 || res.sawBoundary || textStream.pendingChars > 0;
      }
    }

    if (checkThinking) {
      const res = evaluateChannelState(
        "thinking",
        thinkingStream,
        thinkingMax,
        thinkingBoundary,
        ctx,
        state,
        config
      );
      if (res.triggered) return res;
    }

    if (checkText) {
      const res = evaluateChannelState(
        "text",
        textStream,
        textMax,
        textBoundary,
        ctx,
        state,
        config
      );
      if (res.triggered) return res;
    }

    return { triggered: false, aborted: false };
  }

  function inspectTurnReasoning(
    event: TurnEndEvent,
    ctx: ExtensionContext,
    state: RunState,
    config: GuardConfig
  ): void {
    const hasToolResults = Array.isArray(event.toolResults) && event.toolResults.length > 0;
    const parsed = extractMessageReasoningParts(event.message);

    if (!parsed.observable) {
      if (
        !state.warnedHostTurnMessageGap &&
        config.reasoningLoopThreshold > 0 &&
        !isDetectorDisabled(config, "reasoning-loop") &&
        state.turnCount >= 3
      ) {
        state.warnedHostTurnMessageGap = true;
        if (!config.disableNotifications) {
          ctx.ui?.notify?.(
            "WATCHDOG[reasoning-loop]:: Host turn_end omitted event.message; reasoning-loop detection inactive for this host.",
            "info"
          );
        }
      }
      return;
    }

    // 1. Reasoning / thinking loop check (even when tool calls occurred or pure reasoning)
    if (
      config.reasoningLoopThreshold > 0 &&
      !isDetectorDisabled(config, "reasoning-loop") &&
      parsed.thinkingTexts.length > 0
    ) {
      const combinedThinking = normalizeOutputText(parsed.thinkingTexts.join("\n"));
      if (combinedThinking.length >= 64) {
        const hash = hasher(combinedThinking);
        state.reasoningHashes.push(hash);
        if (state.reasoningHashes.length > 20) {
          state.reasoningHashes.splice(0, state.reasoningHashes.length - 20);
        }
        const repeatCount = state.reasoningHashes.filter((h) => h === hash).length;
        if (repeatCount >= config.reasoningLoopThreshold) {
          const reason = formatBlockReason({
            detector: "reasoning-loop",
            detail: { count: repeatCount },
          });
          emitTurnAdvisoryOrTrip("reasoning-loop", reason, ctx, state, config, options.onTurnEvent);
          return;
        }
      }
    }

    // 2. Empty or repeated no-tool turn detection
    if (config.emptyTurnThreshold > 0 && !isDetectorDisabled(config, "empty-turn")) {
      const noTools = !hasToolResults && !parsed.hasToolCallBlock;
      if (noTools) {
        const text = normalizeOutputText(parsed.assistantTexts.join("\n"));
        if (text.length === 0) {
          state.emptyTurnStreak += 1;
          state.lastNonToolTextHash = undefined;
        } else {
          const textHash = hasher(text);
          if (state.lastNonToolTextHash === textHash) {
            state.emptyTurnStreak += 1;
          } else {
            state.emptyTurnStreak = 1;
            state.lastNonToolTextHash = textHash;
          }
        }

        if (state.emptyTurnStreak >= config.emptyTurnThreshold) {
          const reason = formatBlockReason({
            detector: "empty-turn",
            detail: { count: state.emptyTurnStreak },
          });
          emitTurnAdvisoryOrTrip("empty-turn", reason, ctx, state, config, options.onTurnEvent);
        }
      } else {
        state.emptyTurnStreak = 0;
        state.lastNonToolTextHash = undefined;
      }
    }
  }

  function handleCompact(
    event: SessionCompactEvent | undefined,
    ctx: ExtensionContext | undefined,
    state: RunState,
    baseConfig: GuardConfig,
    phase?: "before" | "after"
  ): void {
    const { effective: config } = resolveRoleAndConfig(baseConfig, state);
    // Passive reaction to compactions performed by the host or another extension
    state.promptReinjectPending = true;

    // Prevent double-counting when Pi emits session_before_compact followed by session_compact
    if (phase === "before") {
      if (compactionCycleActive) return;
      compactionCycleActive = true;
    } else if (phase === "after") {
      const alreadyCountedBefore = compactionCycleActive;
      compactionCycleActive = false;
      if (alreadyCountedBefore) {
        if (event?.reason === "manual") {
          resetManualCompactionState(state, false);
        }
        return;
      }
    }

    // Compaction evicts prior read outputs from context, so clear stale read coverage safely
    state.readCoverageByPath.clear();

    if (event?.reason === "manual") {
      resetManualCompactionState(state, true);
      return;
    }

    if (config.mode === "off") return;

    state.compactionsSinceWrite += 1;
    if (
      config.compactionThrashThreshold > 0 &&
      !isDetectorDisabled(config, "compaction-thrash") &&
      state.compactionsSinceWrite >= config.compactionThrashThreshold
    ) {
      const reason = formatBlockReason({
        detector: "compaction-thrash",
        detail: { count: state.compactionsSinceWrite },
      });
      emitTurnAdvisoryOrTrip("compaction-thrash", reason, ctx, state, config, options.onTurnEvent);
    }
  }

  function handleTurnEnd(
    event: TurnEndEvent,
    ctx: ExtensionContext,
    state: RunState,
    baseConfig: GuardConfig
  ): void {
    const { effective: config } = resolveRoleAndConfig(baseConfig, state);
    // Clear per-message stream buffers on turn boundary so stale chunks never carry over
    resetStreamBuffers();

    // Clear stale pre-compact latch at turn boundary so unmatched before_compact never stays stuck
    compactionCycleActive = false;

    // Clear any stale pending flags from previous turn so intra-batch repeat detection stays scoped
    for (const fp of state.byCallId.values()) {
      if (fp.pending && (fp.turnIndex ?? 0) <= state.turnCount) {
        fp.pending = false;
      }
    }
    if (state.pendingStacksByCallId) {
      for (const stack of state.pendingStacksByCallId.values()) {
        for (const fp of stack) {
          if (fp.pending && (fp.turnIndex ?? 0) <= state.turnCount) {
            fp.pending = false;
          }
        }
      }
    }
    if (state.wrapperChildrenByCallId) {
      for (const [outerId, children] of state.wrapperChildrenByCallId.entries()) {
        let allSettled = true;
        for (const child of children) {
          if (child.pending && (child.turnIndex ?? 0) <= state.turnCount) {
            child.pending = false;
          }
          if (child.pending) allSettled = false;
        }
        if (allSettled) {
          state.wrapperChildrenByCallId.delete(outerId);
        }
      }
    }

    state.turnCount += 1;

    if (config.mode === "off") return;

    inspectTurnReasoning(event, ctx, state, config);

    // Soft run warnings (once per run, disabled when threshold <= 0, never hard-blocking)
    if (!state.warnedTurn && config.maxTurnsWarn > 0 && state.turnCount > config.maxTurnsWarn) {
      state.warnedTurn = true;
      const msg = `WATCHDOG[turn-warn]:: Run reached ${state.turnCount} turns (threshold: ${config.maxTurnsWarn}).`;
      if (!config.disableNotifications) {
        ctx.ui?.notify?.(msg, "warning");
      }
      if (config.mode === "warn") {
        queueInBandWarning(state, msg);
      }
    }

    const elapsedBase = hasInjectedClock
      ? state.startedAt
      : (state.startedAtMonotonic ?? state.startedAt);
    const elapsedMs = Math.max(0, now() - elapsedBase);
    if (!state.warnedTime && config.maxElapsedMsWarn > 0 && elapsedMs > config.maxElapsedMsWarn) {
      state.warnedTime = true;
      const secs = Math.round(elapsedMs / 1000);
      const msg = `WATCHDOG[time-warn]:: Run elapsed ${secs}s without finishing.`;
      if (!config.disableNotifications) {
        ctx.ui?.notify?.(msg, "warning");
      }
      if (config.mode === "warn") {
        queueInBandWarning(state, msg);
      }
    }
  }

  return {
    handleTurnEnd,
    handleCompact,
    handleMessageStart,
    handleMessageUpdate,
    handleMessageEnd,
    reset,
    dispose,
  };
}
