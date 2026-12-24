import { dangerousPathDetector } from './detectors/dangerous-path.ts';
import { fileCopyDetector, readOffsetDetector, writeNoopDetector } from './detectors/files.ts';
import { interactiveCmdDetector } from './detectors/interactive-cmd.ts';
import {
  cycleDetector,
  frequencyDetector,
  outputStallDetector,
  paginationCapDetector,
  paraphraseDedupDetector,
  repeatDetector
} from './detectors/loops.ts';
import { editLoopDetector, noProgressDetector, repeatedErrorDetector } from './detectors/progress.ts';
import { rootSearchDetector } from './detectors/root-search.ts';
import { argSizeDetector, bashLoopDetector, malformedToolDetector } from './detectors/safety.ts';
import { subagentDepthDetector, subagentFanoutDetector } from './detectors/subagent-guard.ts';
import {
  extractNumericOffset,
  computeReadSliceKey,
  isReadOnlyToolCall,
  type Detector,
  type DetectorContext
} from './detectors/types.ts';
import {
  appendBounded,
  applyToolResultToState,
  collectPendingCalls,
  isConfiguredWriteTool,
  isDetectorExempt,
  normalizeRawInput,
  recordExecutedCall,
  seedWriteHistoryBaseline,
  unwrapParallelInnerCalls,
  updateReadCoverage
} from './guard-utils.ts';
import { formatBlockReason, formatCircuitBreakerReason, type DetectorMatch } from './guidance.ts';
import {
  computeCanonicalAction,
  computeParaphraseKey,
  extractFilePathFromInput,
  hashArgs,
  isDetectorDisabled,
  MAX_TRACKED_STATE_KEYS,
  normalizeTargetPath,
  queueInBandWarning,
  resolveActiveTools,
  resolveRoleAndConfig,
  setBoundedMap,
  sha256Hex,
  type RunState,
  type SessionStats,
  type ToolFingerprint
} from './state.ts';
import type {
  AuditSink,
  ExtensionContext,
  FileSystemAdapter,
  GuardConfig,
  HashFunction,
  ToolCallEvent,
  ToolCallResult,
  ToolResultEvent
} from './types.ts';

export const DEFAULT_DETECTORS: Detector[] = [
  argSizeDetector,
  malformedToolDetector,
  dangerousPathDetector,
  interactiveCmdDetector,
  rootSearchDetector,
  fileCopyDetector,
  bashLoopDetector,
  subagentDepthDetector,
  subagentFanoutDetector,
  writeNoopDetector,
  readOffsetDetector,
  paginationCapDetector,
  paraphraseDedupDetector,
  repeatDetector,
  cycleDetector,
  frequencyDetector,
  outputStallDetector,
  repeatedErrorDetector,
  editLoopDetector,
  noProgressDetector
];

export const NOOP_FS: FileSystemAdapter = {
  existsSync: () => false,
  readdirSync: () => []
};

export interface GuardDecisionTrace {
  toolCallId: string;
  toolName: string;
  argsKey: string;
  action: 'allow' | 'observe' | 'warn' | 'block' | 'terminate';
  detector?: string;
  reason?: string;
  consecutiveBlocks: number;
  nested: boolean;
}

export interface GuardControllerOptions {
  getConfig: () => GuardConfig;
  getState: () => RunState;
  getStats: () => SessionStats;
  getAuditSink?: () => AuditSink | null;
  getDepth?: () => number;
  checkExternalCancel?: () => boolean;
  onTrip?: (state: RunState, detector: string) => void;
  detectors?: Detector[];
  hasher?: HashFunction;
  fs?: FileSystemAdapter;
  now?: () => number;
  onError?: (err: unknown, phase: string) => void;
  onDecision?: (trace: GuardDecisionTrace) => void;
}

export function createGuardController(options: GuardControllerOptions) {
  const detectors = options.detectors ?? DEFAULT_DETECTORS;
  const hasher = options.hasher ?? sha256Hex;
  const fsAdapter = options.fs ?? NOOP_FS;
  const now = options.now ?? (() => Date.now());

  function emitAudit(
    config: GuardConfig,
    state: RunState,
    fp: ToolFingerprint,
    detector: string,
    action: 'observe' | 'warn' | 'block' | 'terminate',
    nested: boolean
  ): void {
    const sink = options.getAuditSink?.();
    if (!sink) return;
    sink.write({
      timestamp: new Date(fp.timestamp).toISOString(),
      sessionKey: state.sessionKey,
      runNonce: state.runNonce,
      depth: options.getDepth?.() ?? 0,
      mode: config.mode,
      detector,
      tool: fp.tool,
      argsKey: fp.argsKey,
      targetPathHash: fp.targetPath && config.hashAuditPaths ? hasher(fp.targetPath).slice(0, 16) : undefined,
      action,
      consecutiveBlocks: state.consecutiveBlocks,
      totalBlocksInRun: state.totalBlocksInRun,
      turnCount: state.turnCount,
      nested
    });
  }

  function terminateCall(
    config: GuardConfig,
    state: RunState,
    ctx: ExtensionContext | undefined,
    fp: ToolFingerprint,
    detector: string,
    reason: string,
    isNested: boolean,
    notify = true
  ): ToolCallResult {
    state.tripped = true;
    state.lastTripDetector = detector;
    state.lastBlockReason = reason;
    emitAudit(config, state, fp, detector, 'terminate', isNested);
    options.onTrip?.(state, detector);
    if (notify && !config.disableNotifications) {
      ctx?.ui?.notify?.(reason, 'error');
    }
    options.onDecision?.({
      toolCallId: fp.toolCallId,
      toolName: fp.tool,
      argsKey: fp.argsKey,
      action: 'terminate',
      detector,
      reason,
      consecutiveBlocks: state.consecutiveBlocks,
      nested: isNested
    });
    return { block: true, terminate: true, reason };
  }

  function trackExecutedCallEffects(
    state: RunState,
    config: GuardConfig,
    fp: ToolFingerprint,
    input: Record<string, unknown>,
    rawPath: string | undefined,
    cwd: string,
    isPollingTool: boolean,
    isSubagentTool: boolean,
    isWriteTool: boolean,
    collectedChildren?: ToolFingerprint[]
  ): void {
    recordExecutedCall(state, config, fp);
    collectedChildren?.push(fp);

    setBoundedMap(state.toolCallCounts, fp.tool, (state.toolCallCounts.get(fp.tool) ?? 0) + 1, MAX_TRACKED_STATE_KEYS);
    const isNonReadOnlyBash = fp.tool === 'bash' && !isReadOnlyToolCall(fp, input, config.subagents.readTools);
    if (!isPollingTool && !isSubagentTool && !isWriteTool && !isNonReadOnlyBash) {
      state.callsSinceLastWrite += 1;
    }

    const numericOffset = extractNumericOffset(input);
    if (numericOffset !== undefined) {
      const key = `${fp.tool}:${fp.targetPath ?? '_'}`;
      const prevOffset = state.lastOffsetByToolPath.get(key);
      if (prevOffset !== undefined && numericOffset < prevOffset) {
        setBoundedMap(
          state.backwardsOffsetByToolPath,
          key,
          (state.backwardsOffsetByToolPath.get(key) ?? 0) + 1,
          MAX_TRACKED_STATE_KEYS
        );
      }
      setBoundedMap(state.lastOffsetByToolPath, key, numericOffset, MAX_TRACKED_STATE_KEYS);
    }

    if (fp.tool === 'read' && fp.targetPath) {
      updateReadCoverage(state, input, rawPath, fp.targetPath, cwd, fsAdapter);
    }

    if ((fp.tool === 'write' || fp.tool === 'edit') && fp.targetPath) {
      seedWriteHistoryBaseline(state, rawPath, fp.targetPath, cwd, fp.timestamp, fsAdapter, hasher);
    }
  }

  function evaluateSingleCall(
    event: ToolCallEvent,
    ctx: ExtensionContext | undefined,
    depthWrapper: number,
    collectedChildren?: ToolFingerprint[]
  ): ToolCallResult | undefined {
    const baseConfig = options.getConfig();
    const state = options.getState();
    const stats = options.getStats();
    const activeTools = resolveActiveTools(state.knownTools, state.hiddenTools);
    state.everActiveTools ??= new Set<string>();
    if (activeTools) {
      for (const t of activeTools) {
        state.everActiveTools.add(t);
      }
    }
    if (activeTools !== null || state.everActiveTools.size > 0) {
      for (const prev of state.calls) {
        state.everActiveTools.add(prev.tool);
      }
    }
    const { role, effective: config } = resolveRoleAndConfig(baseConfig, state);
    if (config.mode === 'off') return undefined;

    const toolName = (event.toolName ?? event.tool ?? 'unknown').trim() || 'unknown';
    if (config.ignoreTools.includes(toolName)) {
      return undefined;
    }

    const cwd = ctx?.cwd ?? '.';
    const { input, rawBytes, malformedReason } = normalizeRawInput(event.input, toolName);

    // Parallel wrapper unwrapping (e.g. multi_tool_use.parallel)
    if (depthWrapper < 3) {
      const unwrapped = unwrapParallelInnerCalls(toolName, input, event.toolCallId, event.parentToolCallId);
      if (unwrapped) {
        const children: ToolFingerprint[] = collectedChildren ?? [];
        for (const inner of unwrapped) {
          const innerRes = evaluateSingleCall(inner, ctx, depthWrapper + 1, children);
          if (innerRes?.block) {
            // Outer wrapper will be blocked; clear pending on already-recorded siblings
            for (const c of children) {
              c.pending = false;
            }
            return innerRes;
          }
        }
        if (depthWrapper === 0 && children.length > 0) {
          state.wrapperChildrenByCallId ??= new Map();
          setBoundedMap(
            state.wrapperChildrenByCallId,
            event.toolCallId,
            children,
            Math.max(64, config.maxWindowCalls * 2)
          );
        }
        return undefined;
      }
    }

    const isNested = event.parentToolCallId !== undefined;

    // Check external cancellation file (shared-fs run coordination) or pending reasoning-loop lock
    if (options.checkExternalCancel?.()) {
      const reason = formatBlockReason({ detector: 'external-cancel', action: 'terminate' });
      const stub: ToolFingerprint = {
        toolCallId: event.toolCallId,
        tool: toolName,
        argsKey: hashArgs(toolName, input, hasher),
        blocked: true,
        timestamp: now()
      };
      return terminateCall(config, state, ctx, stub, 'external-cancel', reason, isNested, true);
    }

    if (state.pendingReasoningBlock) {
      const { detector, reason } = state.pendingReasoningBlock;
      state.pendingReasoningBlock = undefined;
      if (config.mode === 'on') {
        const stub: ToolFingerprint = {
          toolCallId: event.toolCallId,
          tool: toolName,
          argsKey: hashArgs(toolName, input, hasher),
          blocked: true,
          timestamp: now()
        };
        return terminateCall(config, state, ctx, stub, detector, reason, isNested, false);
      }
    }

    const argsKey = hashArgs(toolName, input, hasher);
    const rawPath = extractFilePathFromInput(input);
    const targetPath = rawPath ? normalizeTargetPath(rawPath, cwd) : undefined;
    const canonicalAction = config.crossToolAliasing ? computeCanonicalAction(toolName, input, cwd) : undefined;
    const paraphraseKey = config.paraphraseDedup ? computeParaphraseKey(toolName, input, hasher) : undefined;

    const fp: ToolFingerprint = {
      toolCallId: event.toolCallId,
      parentToolCallId: event.parentToolCallId,
      tool: toolName,
      argsKey,
      canonicalAction,
      paraphraseKey,
      pending: true,
      turnIndex: state.turnCount,
      targetPath,
      readSliceKey: toolName === 'read' ? computeReadSliceKey(input) : undefined,
      timestamp: now()
    };

    const history = isNested ? (state.nestedWindows.get(event.parentToolCallId!) ?? []) : state.calls;
    const pendingCalls = collectPendingCalls(state, event.parentToolCallId);

    const isSubagentTool = config.subagents.subagentTools.includes(toolName);
    const isPollingTool = config.subagents.pollingTools.includes(toolName);
    const isWriteTool = isConfiguredWriteTool(toolName, config);

    const detectorCtx: DetectorContext = {
      current: fp,
      input,
      history,
      pendingCalls,
      state,
      config,
      cwd,
      fs: fsAdapter,
      isNested,
      depth: options.getDepth?.() ?? 0,
      role,
      activeTools,
      isSubagentTool,
      isPollingTool,
      rawInputBytes: rawBytes,
      malformedReason,
      hasher
    };

    const warnMatches: DetectorMatch[] = [];
    let blockMatch: DetectorMatch | null = null;

    for (const detector of detectors) {
      if (isDetectorExempt(detector.id, toolName, role, config)) {
        continue;
      }
      try {
        const match = detector.check(detectorCtx);
        if (!match) continue;
        if (match.action === 'warn') {
          warnMatches.push(match);
          continue;
        }
        blockMatch = match;
        break;
      } catch (err) {
        options.onError?.(err, `detector:${detector.id}`);
      }
    }

    for (const warnMatch of warnMatches) {
      stats.totalWarnings += 1;
      const warnReason = formatBlockReason(warnMatch);
      emitAudit(config, state, fp, warnMatch.detector, 'warn', isNested);
      if (!config.disableNotifications) {
        ctx?.ui?.notify?.(warnReason, 'warning');
      }
      if (config.mode === 'warn' || (config.mode === 'on' && !blockMatch)) {
        queueInBandWarning(state, warnReason);
      }
      if (!blockMatch) {
        options.onDecision?.({
          toolCallId: fp.toolCallId,
          toolName,
          argsKey,
          action: 'warn',
          detector: warnMatch.detector,
          reason: warnReason,
          consecutiveBlocks: state.consecutiveBlocks,
          nested: isNested
        });
      }
    }

    if (blockMatch) {
      const reason = formatBlockReason(blockMatch);
      if (config.mode === 'observe' || config.mode === 'warn') {
        const isWarnMode = config.mode === 'warn';
        const action = isWarnMode ? 'warn' : 'observe';
        stats.totalWarnings += 1;
        state.consecutiveBlocks = 0;
        state.cleanAllowedStreak = 0;
        emitAudit(config, state, fp, blockMatch.detector, action, isNested);
        if (!config.disableNotifications) {
          ctx?.ui?.notify?.(`[${action}] ${reason}`, isWarnMode ? 'warning' : 'info');
        }
        if (isWarnMode) {
          queueInBandWarning(state, reason);
        }
        if (blockMatch.detector === 'output-stall') {
          state.outputStallOffset = state.calls.length + 1;
        }
        trackExecutedCallEffects(
          state,
          config,
          fp,
          input,
          rawPath,
          cwd,
          isPollingTool,
          isSubagentTool,
          isWriteTool,
          collectedChildren
        );
        options.onDecision?.({
          toolCallId: fp.toolCallId,
          toolName,
          argsKey,
          action,
          detector: blockMatch.detector,
          reason,
          consecutiveBlocks: 0,
          nested: isNested
        });
        return undefined;
      }

      // mode === "on": enforce block, keep blockedCalls separate from executed history!
      state.consecutiveBlocks += 1;
      state.cleanAllowedStreak = 0;
      state.totalBlocksInRun += 1;
      stats.totalBlocked += 1;
      fp.blocked = true;
      fp.pending = false;
      appendBounded(state.blockedCalls, fp, config.maxWindowCalls);

      const keyBlockCount = (state.blockedCountsByKey.get(argsKey) ?? 0) + 1;
      setBoundedMap(state.blockedCountsByKey, argsKey, keyBlockCount, MAX_TRACKED_STATE_KEYS);

      if (blockMatch.detector === 'output-stall') {
        state.outputStallOffset = state.calls.length;
      }

      // Escalation check 1: retrying the exact same blocked call -> block-loop terminate
      if (
        config.blockLoopThreshold > 0 &&
        !isDetectorDisabled(config, 'block-loop') &&
        keyBlockCount >= config.blockLoopThreshold
      ) {
        return terminateCall(
          config,
          state,
          ctx,
          fp,
          'block-loop',
          formatBlockReason({ detector: 'block-loop', detail: { count: keyBlockCount } }),
          isNested
        );
      }

      // Escalation check 2: per-run block budget exhausted -> terminate
      if (
        config.maxTotalBlocks > 0 &&
        !isDetectorDisabled(config, 'run-block-budget') &&
        state.totalBlocksInRun >= config.maxTotalBlocks
      ) {
        return terminateCall(
          config,
          state,
          ctx,
          fp,
          'run-block-budget',
          formatBlockReason({ detector: 'run-block-budget', detail: { count: state.totalBlocksInRun } }),
          isNested
        );
      }

      // Escalation check 3: consecutive blocks circuit breaker -> terminate
      if (config.maxConsecutiveBlocks > 0 && state.consecutiveBlocks >= config.maxConsecutiveBlocks) {
        return terminateCall(
          config,
          state,
          ctx,
          fp,
          blockMatch.detector,
          formatCircuitBreakerReason(blockMatch, config.maxConsecutiveBlocks),
          isNested
        );
      }

      state.lastBlockReason = reason;
      state.lastTripDetector = blockMatch.detector;
      emitAudit(config, state, fp, blockMatch.detector, 'block', isNested);
      options.onTrip?.(state, blockMatch.detector);
      if (!config.disableNotifications) {
        ctx?.ui?.notify?.(reason, 'warning');
      }
      options.onDecision?.({
        toolCallId: fp.toolCallId,
        toolName,
        argsKey,
        action: 'block',
        detector: blockMatch.detector,
        reason,
        consecutiveBlocks: state.consecutiveBlocks,
        nested: isNested
      });
      return { block: true, reason };
    }

    // Allowed: asymmetric friction decay prevents `block -> single read -> block` circuit-breaker evasion.
    if (config.mode === 'on') {
      if (isWriteTool || isSubagentTool) {
        state.consecutiveBlocks = 0;
        state.cleanAllowedStreak = 0;
      } else if (state.consecutiveBlocks > 0) {
        state.cleanAllowedStreak += 1;
        if (state.cleanAllowedStreak >= 2) {
          state.consecutiveBlocks = Math.max(0, state.consecutiveBlocks - 1);
          state.cleanAllowedStreak = 0;
        }
      } else {
        state.cleanAllowedStreak = 0;
      }
    }
    trackExecutedCallEffects(
      state,
      config,
      fp,
      input,
      rawPath,
      cwd,
      isPollingTool,
      isSubagentTool,
      isWriteTool,
      collectedChildren
    );

    if (warnMatches.length === 0) {
      options.onDecision?.({
        toolCallId: fp.toolCallId,
        toolName,
        argsKey,
        action: 'allow',
        consecutiveBlocks: state.consecutiveBlocks,
        nested: isNested
      });
    }

    return undefined;
  }

  function handleToolCall(event: ToolCallEvent, ctx?: ExtensionContext): ToolCallResult | undefined {
    try {
      return evaluateSingleCall(event, ctx, 0);
    } catch (err) {
      options.onError?.(err, 'tool_call');
      return undefined;
    }
  }

  function handleToolResult(event: ToolResultEvent, ctx?: ExtensionContext): void {
    try {
      const state = options.getState();
      const { effective } = resolveRoleAndConfig(options.getConfig(), state);
      applyToolResultToState(event, ctx, effective, state, fsAdapter, hasher, now);
    } catch (err) {
      options.onError?.(err, 'tool_result');
    }
  }

  return {
    handleToolCall,
    handleToolResult
  };
}
