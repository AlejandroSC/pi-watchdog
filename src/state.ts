export {
  canonicalStringify,
  computeParaphraseKey,
  extractResultContent,
  hashArgs,
  hashError,
  hashOutput,
  normalizeErrorText,
  normalizeOutputText,
  sha256Hex,
  stripAnsi,
} from "./hash.ts";
export {
  extractFilePathFromInput,
  inferAgentRole,
  isCaseInsensitivePlatform,
  isDetectorDisabled,
  normalizePosixSegments,
  normalizeTargetPath,
  resolveActiveTools,
  resolveRoleAndConfig,
  type RoleResolutionState,
} from "./path-role.ts";
export { computeCanonicalAction, tokenizeShellArgs } from "./canonical-action.ts";

export type ToolFingerprint = {
  toolCallId: string;
  parentToolCallId?: string;
  tool: string;
  argsKey: string;
  canonicalAction?: string;
  paraphraseKey?: string;
  outputKey?: string;
  outputLen?: number;
  errorKey?: string;
  isError?: boolean;
  blocked?: boolean;
  pending?: boolean;
  turnIndex?: number;
  targetPath?: string;
  readSliceKey?: string;
  timestamp: number;
};

export interface ReadCoverageStats {
  bytesRead: number;
  readCount: number;
  fileSize?: number;
  lastMtimeMs?: number;
  fullReadCount?: number;
  sliceCounts?: Record<string, number>;
  lastEditFailures?: number;
}

export interface WriteHistoryEntry {
  contentHash: string;
  timestamp: number;
}

export interface RunState {
  runNonce: string;
  sessionKey?: string;
  calls: ToolFingerprint[];
  blockedCalls: ToolFingerprint[];
  byCallId: Map<string, ToolFingerprint>;
  nestedWindows: Map<string, ToolFingerprint[]>;
  editFailuresByPath: Map<string, number>;
  blockedCountsByKey: Map<string, number>;
  readCoverageByPath: Map<string, ReadCoverageStats>;
  writeHistoryByPath: Map<string, WriteHistoryEntry[]>;
  toolCallCounts: Map<string, number>;
  lastOffsetByToolPath: Map<string, number>;
  backwardsOffsetByToolPath: Map<string, number>;
  pendingStacksByCallId?: Map<string, ToolFingerprint[]>;
  wrapperChildrenByCallId?: Map<string, ToolFingerprint[]>;
  reasoningHashes: string[];
  emptyTurnStreak: number;
  lastNonToolTextHash?: string;
  compactionsSinceWrite: number;
  callsSinceLastWrite: number;
  pendingReasoningBlock?: { detector: string; reason: string };
  knownTools?: string[];
  hiddenTools?: string[];
  everActiveTools?: Set<string>;
  detectedRole?: string;
  roleHint?: string;
  outputStallOffset: number;
  consecutiveBlocks: number;
  cleanAllowedStreak: number;
  totalBlocksInRun: number;
  turnCount: number;
  startedAt: number;
  startedAtMonotonic?: number;
  warnedTurn: boolean;
  warnedTime: boolean;
  warnedStartupMode: boolean;
  warnedConfigTamper: boolean;
  warnedHostTurnMessageGap: boolean;
  pendingInBandWarnings: string[];
  promptReinjectPending: boolean;
  configHash?: string;
  tripped: boolean;
  lastBlockReason?: string;
  lastTripDetector?: string;
}

export interface SessionStats {
  totalBlocked: number;
  totalWarnings: number;
}

export const MAX_TRACKED_STATE_KEYS = 512;

export function monotonicNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return Math.floor(performance.now());
  }
  return Date.now();
}

export function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxKeys = MAX_TRACKED_STATE_KEYS
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (maxKeys > 0 && map.size >= maxKeys) {
    const excess = map.size - maxKeys + 1;
    let removed = 0;
    for (const oldest of map.keys()) {
      map.delete(oldest);
      removed++;
      if (removed >= excess) break;
    }
  }
  map.set(key, value);
}

export function generateRunNonce(): string {
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return `${Date.now().toString(36)}-${rand}`;
}

export function createRunState(now = Date.now(), runNonce = generateRunNonce()): RunState {
  return {
    runNonce,
    sessionKey: undefined,
    calls: [],
    blockedCalls: [],
    byCallId: new Map(),
    nestedWindows: new Map(),
    editFailuresByPath: new Map(),
    blockedCountsByKey: new Map(),
    readCoverageByPath: new Map(),
    writeHistoryByPath: new Map(),
    toolCallCounts: new Map(),
    lastOffsetByToolPath: new Map(),
    backwardsOffsetByToolPath: new Map(),
    pendingStacksByCallId: new Map(),
    wrapperChildrenByCallId: new Map(),
    reasoningHashes: [],
    emptyTurnStreak: 0,
    lastNonToolTextHash: undefined,
    compactionsSinceWrite: 0,
    callsSinceLastWrite: 0,
    pendingReasoningBlock: undefined,
    knownTools: undefined,
    hiddenTools: undefined,
    everActiveTools: new Set<string>(),
    detectedRole: undefined,
    roleHint: undefined,
    outputStallOffset: 0,
    consecutiveBlocks: 0,
    cleanAllowedStreak: 0,
    totalBlocksInRun: 0,
    turnCount: 0,
    startedAt: now,
    startedAtMonotonic: monotonicNowMs(),
    warnedTurn: false,
    warnedTime: false,
    warnedStartupMode: false,
    warnedConfigTamper: false,
    warnedHostTurnMessageGap: false,
    pendingInBandWarnings: [],
    promptReinjectPending: false,
    configHash: undefined,
    tripped: false,
    lastBlockReason: undefined,
    lastTripDetector: undefined,
  };
}

export function clearRunState(state: RunState): void {
  state.calls.length = 0;
  state.blockedCalls.length = 0;
  state.byCallId.clear();
  state.nestedWindows.clear();
  state.editFailuresByPath.clear();
  state.blockedCountsByKey.clear();
  state.readCoverageByPath.clear();
  state.writeHistoryByPath.clear();
  state.toolCallCounts.clear();
  state.lastOffsetByToolPath.clear();
  state.backwardsOffsetByToolPath.clear();
  state.pendingStacksByCallId?.clear();
  state.wrapperChildrenByCallId?.clear();
  state.reasoningHashes.length = 0;
  state.everActiveTools?.clear();
  state.emptyTurnStreak = 0;
  state.lastNonToolTextHash = undefined;
  state.compactionsSinceWrite = 0;
  state.callsSinceLastWrite = 0;
  state.pendingReasoningBlock = undefined;
  state.outputStallOffset = 0;
  state.consecutiveBlocks = 0;
  state.cleanAllowedStreak = 0;
  state.totalBlocksInRun = 0;
  state.turnCount = 0;
  state.tripped = false;
  state.lastBlockReason = undefined;
  state.lastTripDetector = undefined;
  state.warnedTurn = false;
  state.warnedTime = false;
  state.warnedStartupMode = false;
  state.pendingInBandWarnings.length = 0;
  state.promptReinjectPending = false;
}

export function queueInBandWarning(state: RunState, message: string, maxItems = 8): void {
  const clean = message.trim();
  if (!clean) return;
  if (state.pendingInBandWarnings.includes(clean)) return;
  state.pendingInBandWarnings.push(clean);
  if (state.pendingInBandWarnings.length > maxItems) {
    state.pendingInBandWarnings.splice(0, state.pendingInBandWarnings.length - maxItems);
  }
}

export function createSessionStats(): SessionStats {
  return {
    totalBlocked: 0,
    totalWarnings: 0,
  };
}
