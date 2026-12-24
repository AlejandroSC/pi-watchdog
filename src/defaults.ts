import type {
  BashLoopAction,
  GuardConfig,
  GuardMode,
  RoleConfigOverride,
  SubagentConfig,
} from "./types.ts";

export const WATCHDOG_PROTOCOL_VERSION = "1";

export const DEFAULT_ROLE_OVERRIDES: Record<string, RoleConfigOverride> = {
  // Intentionally empty: "standard" inherits top-level everyday defaults.
  standard: {},
  coder: {
    noWriteProgressThreshold: 100,
    compactionThrashThreshold: 5,
    paginationToolCap: 200,
    readOffsetMaxFactor: 12,
    maxTotalBlocks: 150,
    maxElapsedMsWarn: 1_800_000,
    exemptDetectors: [],
  },
  orchestrator: {
    noWriteProgressThreshold: 0,
    compactionThrashThreshold: 8,
    pollingMaxRepeats: 30,
    fanoutThreshold: 8,
    maxTotalBlocks: 200,
    maxElapsedMsWarn: 1_800_000,
    exemptDetectors: ["no-progress"],
  },
  reviewer: {
    noWriteProgressThreshold: 0,
    compactionThrashThreshold: 0,
    paginationToolCap: 200,
    readOffsetMaxFactor: 12,
    maxElapsedMsWarn: 1_800_000,
    exemptDetectors: ["no-progress", "write-noop", "edit-loop", "file-copy"],
  },
  researcher: {
    noWriteProgressThreshold: 0,
    compactionThrashThreshold: 0,
    paginationToolCap: 200,
    readOffsetMaxFactor: 12,
    maxElapsedMsWarn: 1_800_000,
    exemptDetectors: ["no-progress"],
  },
  "write-only": {
    noWriteProgressThreshold: 0,
    compactionThrashThreshold: 5,
    maxTotalBlocks: 150,
    maxElapsedMsWarn: 1_800_000,
    exemptDetectors: ["no-progress", "edit-loop", "read-offset"],
  },
};

export const DEFAULT_SUBAGENT_CONFIG: SubagentConfig = {
  enabled: true,
  maxDepth: 3,
  fanoutThreshold: 6,
  fanoutWindow: 12,
  pollingMaxRepeats: 20,
  roleBehavior: "auto",
  inferRoleFromTools: true,
  readTools: ["read", "grep", "find", "ls"],
  writeTools: ["write", "edit"],
  subagentTools: ["subagent", "task", "spawn_agent", "delegate"],
  pollingTools: ["subagent_status", "subagent_wait", "subagent_poll", "subagent_list"],
  exemptTools: ["subagent_reply", "subagent_steer", "subagent_stop", "subagent_resume"],
  exemptDetectorsByTool: {
    subagent: ["no-progress", "output-stall"],
    task: ["no-progress", "output-stall"],
    spawn_agent: ["no-progress", "output-stall"],
    delegate: ["no-progress", "output-stall"],
    subagent_status: ["no-progress", "output-stall"],
    subagent_wait: ["no-progress", "output-stall"],
    subagent_poll: ["no-progress", "output-stall"],
    subagent_list: ["no-progress", "output-stall"],
  },
  roleOverrides: cloneRoleOverrides(DEFAULT_ROLE_OVERRIDES),
  sharedRunFiles: true,
};

export const DEFAULT_CONFIG: GuardConfig = {
  mode: "observe",
  disablePrompt: false,
  disableStartupWarning: false,
  disableNotifications: false,
  maxConsecutiveBlocks: 5,
  maxTotalBlocks: 0,
  blockLoopThreshold: 3,
  maxWindowCalls: 40,
  repeatThreshold: 3,
  repeatMaxChangingOutput: 15,
  cycleRepeats: 3,
  frequencyThreshold: 10,
  frequencyWindow: 20,
  outputStallThreshold: 3,
  minOutputLength: 64,
  repeatedErrorThreshold: 3,
  editLoopThreshold: 3,
  fileCopyThreshold: 0,
  bashLoopAction: "warn",
  noWriteProgressThreshold: 50,
  readOffsetMaxFactor: 8,
  readStaleRereadThreshold: 4,
  writeOscillationHistory: 6,
  crossToolAliasing: true,
  paginationToolCap: 100,
  paraphraseDedup: false,
  interactiveCmdAction: "block",
  dangerousPathAction: "block",
  maxReadFileBytes: 5 * 1024 * 1024,
  maxArgBytes: 512 * 1024,
  validateToolNames: true,
  reasoningLoopThreshold: 3,
  emptyTurnThreshold: 3,
  compactionThrashThreshold: 0,
  streamLoopThreshold: 5,
  maxTurnsWarn: 0,
  maxElapsedMsWarn: 0,
  subagents: cloneSubagentConfig(DEFAULT_SUBAGENT_CONFIG),
  disableDetectors: [],
  ignoreTools: ["todo", "think", "reflect", "plan", "list_tools", "scratchpad"],
  auditLog: null,
  hashAuditPaths: true,
  auditMaxBytes: 2 * 1024 * 1024,
  auditMaxFiles: 20,
  auditMaxAgeDays: 14,
};

export const VALID_MODES = new Set<GuardMode>(["observe", "warn", "on", "off"]);
const VALID_BASH_ACTIONS = new Set<BashLoopAction>(["warn", "block", "off"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asEnum<T extends string>(
  value: unknown,
  valid: ReadonlySet<T>,
  fallback: T,
  key: string,
  onWarning?: (msg: string) => void
): T {
  if (value === undefined) return fallback;
  if (typeof value === "string" && valid.has(value as T)) return value as T;
  onWarning?.(`Ignored invalid ${key}: ${String(value)}`);
  return fallback;
}

function asPositiveInt(
  value: unknown,
  fallback: number,
  min = 1,
  key?: string,
  onWarning?: (msg: string) => void
): number {
  if (value === undefined) return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= min) {
    return value;
  }
  if (key) {
    onWarning?.(`Ignored invalid ${key}: ${String(value)} (expected integer >= ${min})`);
  }
  return fallback;
}

function asZeroOrMinInt(
  value: unknown,
  fallback: number,
  min = 2,
  key?: string,
  onWarning?: (msg: string) => void
): number {
  if (value === undefined) return fallback;
  if (typeof value === "number" && Number.isInteger(value) && (value === 0 || value >= min)) {
    return value;
  }
  if (key) {
    onWarning?.(`Ignored invalid ${key}: ${String(value)} (expected 0 or integer >= ${min})`);
  }
  return fallback;
}

function asPositiveNumber(
  value: unknown,
  fallback: number,
  min = 0.1,
  key?: string,
  onWarning?: (msg: string) => void
): number {
  if (value === undefined) return fallback;
  if (typeof value === "number" && Number.isFinite(value) && value >= min) {
    return value;
  }
  if (key) {
    onWarning?.(`Ignored invalid ${key}: ${String(value)} (expected number >= ${min})`);
  }
  return fallback;
}

function asBoolean(
  value: unknown,
  fallback: boolean,
  key: string,
  onWarning?: (msg: string) => void
): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  onWarning?.(`Ignored invalid ${key}: ${String(value)} (expected boolean)`);
  return fallback;
}

function asStringArray(
  value: unknown,
  fallback: string[],
  key?: string,
  onWarning?: (msg: string) => void
): string[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) {
    if (key) {
      onWarning?.(`Ignored invalid ${key}: expected array of strings`);
    }
    return [...fallback];
  }
  return value.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
}

function cloneExemptMap(src: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = [...v];
  }
  return out;
}

function mergeExemptMap(
  target: Record<string, string[]>,
  value: unknown,
  pathPrefix: string,
  onWarning?: (msg: string) => void
): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    onWarning?.(`Ignored invalid ${pathPrefix} (expected JSON object)`);
    return;
  }
  for (const [k, dets] of Object.entries(value)) {
    if (Array.isArray(dets)) {
      target[k] = asStringArray(dets, []);
    } else {
      onWarning?.(`Ignored invalid ${pathPrefix}.${k} (expected array of strings)`);
    }
  }
}

export function cloneRoleOverride(ov: RoleConfigOverride): RoleConfigOverride {
  const out: RoleConfigOverride = { ...ov };
  if (Array.isArray(ov.disableDetectors)) out.disableDetectors = [...ov.disableDetectors];
  if (Array.isArray(ov.ignoreTools)) out.ignoreTools = [...ov.ignoreTools];
  if (Array.isArray(ov.exemptTools)) out.exemptTools = [...ov.exemptTools];
  if (Array.isArray(ov.exemptDetectors)) out.exemptDetectors = [...ov.exemptDetectors];
  if (ov.exemptDetectorsByTool && isPlainObject(ov.exemptDetectorsByTool)) {
    out.exemptDetectorsByTool = cloneExemptMap(ov.exemptDetectorsByTool);
  }
  return out;
}

export function cloneRoleOverrides(
  src: Record<string, RoleConfigOverride>
): Record<string, RoleConfigOverride> {
  const out: Record<string, RoleConfigOverride> = {};
  for (const [role, ov] of Object.entries(src)) {
    out[role] = cloneRoleOverride(ov);
  }
  return out;
}

function parseRoleOverride(
  value: unknown,
  base: RoleConfigOverride | undefined,
  pathPrefix: string,
  onWarning?: (msg: string) => void
): RoleConfigOverride | null {
  if (!isPlainObject(value)) {
    onWarning?.(`Ignored invalid ${pathPrefix} (expected JSON object)`);
    return null;
  }
  const out: RoleConfigOverride = base ? cloneRoleOverride(base) : {};

  const setOpt = <K extends keyof RoleConfigOverride>(
    key: K,
    parse: (raw: unknown, fullKey: string) => RoleConfigOverride[K] | undefined
  ): void => {
    if (!(key in value)) return;
    const raw = value[key];
    if (raw === null) {
      out[key] = null;
      return;
    }
    if (raw === undefined) return;
    const parsed = parse(raw, `${pathPrefix}.${String(key)}`);
    if (parsed !== undefined) {
      out[key] = parsed;
    }
  };

  const expectEnum = <T extends string>(valid: ReadonlySet<T>) => (v: unknown, k: string): T | undefined => {
    if (typeof v === "string" && valid.has(v as T)) return v as T;
    onWarning?.(`Ignored invalid ${k}: ${String(v)}`);
    return undefined;
  };
  const expectBool = (v: unknown, k: string): boolean | undefined => {
    if (typeof v === "boolean") return v;
    onWarning?.(`Ignored invalid ${k}: ${String(v)} (expected boolean or null)`);
    return undefined;
  };
  const expectIntMin = (min: number) => (v: unknown, k: string): number | undefined => {
    if (typeof v === "number" && Number.isInteger(v) && v >= min) return v;
    onWarning?.(`Ignored invalid ${k}: ${String(v)} (expected integer >= ${min} or null)`);
    return undefined;
  };
  const expectZeroOrMinInt = (min: number) => (v: unknown, k: string): number | undefined => {
    if (typeof v === "number" && Number.isInteger(v) && (v === 0 || v >= min)) return v;
    onWarning?.(`Ignored invalid ${k}: ${String(v)} (expected 0, integer >= ${min}, or null)`);
    return undefined;
  };
  const expectNumberMin = (min: number) => (v: unknown, k: string): number | undefined => {
    if (typeof v === "number" && Number.isFinite(v) && v >= min) return v;
    onWarning?.(`Ignored invalid ${k}: ${String(v)} (expected number >= ${min} or null)`);
    return undefined;
  };
  const expectStrArray = (v: unknown, k: string): string[] | undefined => {
    if (Array.isArray(v)) return asStringArray(v, [], k, onWarning);
    onWarning?.(`Ignored invalid ${k}: expected array of strings or null`);
    return undefined;
  };

  setOpt("mode", expectEnum(VALID_MODES));
  setOpt("disablePrompt", expectBool);
  setOpt("disableStartupWarning", expectBool);
  setOpt("disableNotifications", expectBool);
  setOpt("maxConsecutiveBlocks", expectIntMin(0));
  setOpt("maxTotalBlocks", expectIntMin(0));
  setOpt("blockLoopThreshold", expectIntMin(0));
  setOpt("maxWindowCalls", expectIntMin(10));
  setOpt("repeatThreshold", expectZeroOrMinInt(2));
  setOpt("repeatMaxChangingOutput", expectZeroOrMinInt(2));
  setOpt("cycleRepeats", expectZeroOrMinInt(2));
  setOpt("frequencyThreshold", expectZeroOrMinInt(2));
  setOpt("frequencyWindow", expectIntMin(4));
  setOpt("outputStallThreshold", expectZeroOrMinInt(2));
  setOpt("minOutputLength", expectIntMin(1));
  setOpt("repeatedErrorThreshold", expectZeroOrMinInt(2));
  setOpt("editLoopThreshold", expectZeroOrMinInt(2));
  setOpt("fileCopyThreshold", expectZeroOrMinInt(2));
  setOpt("bashLoopAction", expectEnum(VALID_BASH_ACTIONS));
  setOpt("noWriteProgressThreshold", expectIntMin(0));
  setOpt("readOffsetMaxFactor", expectNumberMin(0));
  setOpt("readStaleRereadThreshold", expectZeroOrMinInt(2));
  setOpt("writeOscillationHistory", expectIntMin(2));
  setOpt("crossToolAliasing", expectBool);
  setOpt("paginationToolCap", expectIntMin(0));
  setOpt("paraphraseDedup", expectBool);
  setOpt("interactiveCmdAction", expectEnum(VALID_BASH_ACTIONS));
  setOpt("dangerousPathAction", expectEnum(VALID_BASH_ACTIONS));
  setOpt("maxReadFileBytes", expectIntMin(0));
  setOpt("maxArgBytes", expectIntMin(0));
  setOpt("validateToolNames", expectBool);
  setOpt("reasoningLoopThreshold", expectIntMin(0));
  setOpt("emptyTurnThreshold", expectIntMin(0));
  setOpt("compactionThrashThreshold", expectIntMin(0));
  setOpt("streamLoopThreshold", expectIntMin(0));
  setOpt("maxTurnsWarn", expectIntMin(0));
  setOpt("maxElapsedMsWarn", expectIntMin(0));
  setOpt("disableDetectors", expectStrArray);
  setOpt("ignoreTools", expectStrArray);
  setOpt("maxDepth", expectIntMin(0));
  setOpt("fanoutThreshold", expectIntMin(0));
  setOpt("fanoutWindow", expectIntMin(2));
  setOpt("pollingMaxRepeats", expectZeroOrMinInt(2));
  setOpt("exemptTools", expectStrArray);
  setOpt("exemptDetectors", expectStrArray);
  setOpt("exemptDetectorsByTool", (v, k) => {
    if (!isPlainObject(v)) {
      onWarning?.(`Ignored invalid ${k} (expected JSON object or null)`);
      return undefined;
    }
    const map: Record<string, string[]> =
      base?.exemptDetectorsByTool ? cloneExemptMap(base.exemptDetectorsByTool) : {};
    mergeExemptMap(map, v, k, onWarning);
    return map;
  });

  return out;
}

export function cloneSubagentConfig(cfg: SubagentConfig): SubagentConfig {
  return {
    ...cfg,
    readTools: [...cfg.readTools],
    writeTools: [...cfg.writeTools],
    subagentTools: [...cfg.subagentTools],
    pollingTools: [...cfg.pollingTools],
    exemptTools: [...cfg.exemptTools],
    exemptDetectorsByTool: cloneExemptMap(cfg.exemptDetectorsByTool),
    roleOverrides: cloneRoleOverrides(cfg.roleOverrides),
  };
}

export function cloneConfig(cfg: GuardConfig): GuardConfig {
  return {
    ...cfg,
    subagents: cloneSubagentConfig(cfg.subagents),
    disableDetectors: [...cfg.disableDetectors],
    ignoreTools: [...cfg.ignoreTools],
  };
}

export function findMatchingRoleKey(
  map: Record<string, unknown> | undefined,
  role: string
): string | undefined {
  if (!map) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, role)) return role;
  const lower = role.toLowerCase();
  for (const k of Object.keys(map)) {
    if (k.toLowerCase() === lower) return k;
  }
  return undefined;
}

const effectiveConfigCache = new WeakMap<GuardConfig, Map<string, GuardConfig>>();

/**
 * Resolves the effective GuardConfig for a specific agent role by applying
 * `baseConfig.subagents.roleOverrides[role]` on top of `baseConfig`.
 * `null` or omitted fields inside a role override inherit the base value.
 * Memoized per baseConfig object identity so repeated calls avoid deep clones
 * while fresh config objects (e.g. reloads, mode updates, tests) invalidate automatically.
 * Callers must treat the returned config as immutable (to update settings, pass a new
 * baseConfig object or reassign the binding rather than mutating the cached instance).
 */
export function resolveEffectiveConfig(baseConfig: GuardConfig, role: string): GuardConfig {
  let byRole = effectiveConfigCache.get(baseConfig);
  if (byRole) {
    const cached = byRole.get(role);
    if (cached) return cached;
  }

  const key = findMatchingRoleKey(baseConfig.subagents.roleOverrides, role);
  const ov = key ? baseConfig.subagents.roleOverrides[key] : undefined;
  const hasAny =
    Boolean(ov && typeof ov === "object" && !Array.isArray(ov)) &&
    Object.values(ov!).some((v) => v !== undefined && v !== null);

  if (!hasAny || !ov) {
    if (!byRole) {
      byRole = new Map();
      effectiveConfigCache.set(baseConfig, byRole);
    }
    byRole.set(role, baseConfig);
    return baseConfig;
  }

  const eff: GuardConfig = cloneConfig(baseConfig);
  if (ov.mode != null) eff.mode = ov.mode;
  if (ov.disablePrompt != null) eff.disablePrompt = ov.disablePrompt;
  if (ov.disableStartupWarning != null) eff.disableStartupWarning = ov.disableStartupWarning;
  if (ov.disableNotifications != null) eff.disableNotifications = ov.disableNotifications;
  if (ov.maxConsecutiveBlocks != null) eff.maxConsecutiveBlocks = ov.maxConsecutiveBlocks;
  if (ov.maxTotalBlocks != null) eff.maxTotalBlocks = ov.maxTotalBlocks;
  if (ov.blockLoopThreshold != null) eff.blockLoopThreshold = ov.blockLoopThreshold;
  if (ov.maxWindowCalls != null) eff.maxWindowCalls = ov.maxWindowCalls;
  if (ov.repeatThreshold != null) eff.repeatThreshold = ov.repeatThreshold;
  if (ov.repeatMaxChangingOutput != null) eff.repeatMaxChangingOutput = ov.repeatMaxChangingOutput;
  if (ov.cycleRepeats != null) eff.cycleRepeats = ov.cycleRepeats;
  if (ov.frequencyThreshold != null) eff.frequencyThreshold = ov.frequencyThreshold;
  if (ov.frequencyWindow != null) eff.frequencyWindow = ov.frequencyWindow;
  if (ov.outputStallThreshold != null) eff.outputStallThreshold = ov.outputStallThreshold;
  if (ov.minOutputLength != null) eff.minOutputLength = ov.minOutputLength;
  if (ov.repeatedErrorThreshold != null) eff.repeatedErrorThreshold = ov.repeatedErrorThreshold;
  if (ov.editLoopThreshold != null) eff.editLoopThreshold = ov.editLoopThreshold;
  if (ov.fileCopyThreshold != null) eff.fileCopyThreshold = ov.fileCopyThreshold;
  if (ov.bashLoopAction != null) eff.bashLoopAction = ov.bashLoopAction;
  if (ov.noWriteProgressThreshold != null) eff.noWriteProgressThreshold = ov.noWriteProgressThreshold;
  if (ov.readOffsetMaxFactor != null) eff.readOffsetMaxFactor = ov.readOffsetMaxFactor;
  if (ov.readStaleRereadThreshold != null) eff.readStaleRereadThreshold = ov.readStaleRereadThreshold;
  if (ov.writeOscillationHistory != null) eff.writeOscillationHistory = ov.writeOscillationHistory;
  if (ov.crossToolAliasing != null) eff.crossToolAliasing = ov.crossToolAliasing;
  if (ov.paginationToolCap != null) eff.paginationToolCap = ov.paginationToolCap;
  if (ov.paraphraseDedup != null) eff.paraphraseDedup = ov.paraphraseDedup;
  if (ov.interactiveCmdAction != null) eff.interactiveCmdAction = ov.interactiveCmdAction;
  if (ov.dangerousPathAction != null) eff.dangerousPathAction = ov.dangerousPathAction;
  if (ov.maxReadFileBytes != null) eff.maxReadFileBytes = ov.maxReadFileBytes;
  if (ov.maxArgBytes != null) eff.maxArgBytes = ov.maxArgBytes;
  if (ov.validateToolNames != null) eff.validateToolNames = ov.validateToolNames;
  if (ov.reasoningLoopThreshold != null) eff.reasoningLoopThreshold = ov.reasoningLoopThreshold;
  if (ov.emptyTurnThreshold != null) eff.emptyTurnThreshold = ov.emptyTurnThreshold;
  if (ov.compactionThrashThreshold != null) eff.compactionThrashThreshold = ov.compactionThrashThreshold;
  if (ov.streamLoopThreshold != null) eff.streamLoopThreshold = ov.streamLoopThreshold;
  if (ov.maxTurnsWarn != null) eff.maxTurnsWarn = ov.maxTurnsWarn;
  if (ov.maxElapsedMsWarn != null) eff.maxElapsedMsWarn = ov.maxElapsedMsWarn;
  if (ov.disableDetectors != null) eff.disableDetectors = [...ov.disableDetectors];
  if (ov.ignoreTools != null) eff.ignoreTools = [...ov.ignoreTools];
  if (ov.maxDepth != null) eff.subagents.maxDepth = ov.maxDepth;
  if (ov.fanoutThreshold != null) eff.subagents.fanoutThreshold = ov.fanoutThreshold;
  if (ov.fanoutWindow != null) eff.subagents.fanoutWindow = ov.fanoutWindow;
  if (ov.pollingMaxRepeats != null) eff.subagents.pollingMaxRepeats = ov.pollingMaxRepeats;
  if (ov.exemptTools != null) eff.subagents.exemptTools = [...ov.exemptTools];
  if (ov.exemptDetectorsByTool != null) {
    eff.subagents.exemptDetectorsByTool = {
      ...eff.subagents.exemptDetectorsByTool,
      ...cloneExemptMap(ov.exemptDetectorsByTool),
    };
  }

  if (!byRole) {
    byRole = new Map();
    effectiveConfigCache.set(baseConfig, byRole);
  }
  byRole.set(role, eff);
  return eff;
}

export function mergeConfig(
  base: GuardConfig,
  override: unknown,
  onWarning?: (msg: string) => void
): GuardConfig {
  const next = cloneConfig(base);
  if (!isPlainObject(override)) {
    if (override !== undefined) {
      onWarning?.("Ignored invalid pi-watchdog config (expected JSON object).");
    }
    return next;
  }

  next.mode = asEnum(override.mode, VALID_MODES, next.mode, "mode", onWarning);

  next.disablePrompt = asBoolean(override.disablePrompt, next.disablePrompt, "disablePrompt", onWarning);
  next.disableStartupWarning = asBoolean(
    override.disableStartupWarning,
    next.disableStartupWarning,
    "disableStartupWarning",
    onWarning
  );
  next.disableNotifications = asBoolean(
    override.disableNotifications,
    next.disableNotifications,
    "disableNotifications",
    onWarning
  );

  next.maxConsecutiveBlocks = asPositiveInt(override.maxConsecutiveBlocks, next.maxConsecutiveBlocks, 0, "maxConsecutiveBlocks", onWarning);
  next.maxTotalBlocks = asPositiveInt(override.maxTotalBlocks, next.maxTotalBlocks, 0, "maxTotalBlocks", onWarning);
  next.blockLoopThreshold = asPositiveInt(override.blockLoopThreshold, next.blockLoopThreshold, 0, "blockLoopThreshold", onWarning);
  next.maxWindowCalls = asPositiveInt(override.maxWindowCalls, next.maxWindowCalls, 10, "maxWindowCalls", onWarning);
  next.repeatThreshold = asZeroOrMinInt(override.repeatThreshold, next.repeatThreshold, 2, "repeatThreshold", onWarning);
  next.repeatMaxChangingOutput = asZeroOrMinInt(override.repeatMaxChangingOutput, next.repeatMaxChangingOutput, 2, "repeatMaxChangingOutput", onWarning);
  next.cycleRepeats = asZeroOrMinInt(override.cycleRepeats, next.cycleRepeats, 2, "cycleRepeats", onWarning);
  next.frequencyThreshold = asZeroOrMinInt(override.frequencyThreshold, next.frequencyThreshold, 2, "frequencyThreshold", onWarning);
  next.frequencyWindow = asPositiveInt(override.frequencyWindow, next.frequencyWindow, 4, "frequencyWindow", onWarning);
  next.outputStallThreshold = asZeroOrMinInt(override.outputStallThreshold, next.outputStallThreshold, 2, "outputStallThreshold", onWarning);
  next.minOutputLength = asPositiveInt(override.minOutputLength, next.minOutputLength, 1, "minOutputLength", onWarning);
  next.repeatedErrorThreshold = asZeroOrMinInt(override.repeatedErrorThreshold, next.repeatedErrorThreshold, 2, "repeatedErrorThreshold", onWarning);
  next.editLoopThreshold = asZeroOrMinInt(override.editLoopThreshold, next.editLoopThreshold, 2, "editLoopThreshold", onWarning);
  next.fileCopyThreshold = asZeroOrMinInt(override.fileCopyThreshold, next.fileCopyThreshold, 2, "fileCopyThreshold", onWarning);

  next.bashLoopAction = asEnum(override.bashLoopAction, VALID_BASH_ACTIONS, next.bashLoopAction, "bashLoopAction", onWarning);
  next.noWriteProgressThreshold = asPositiveInt(override.noWriteProgressThreshold, next.noWriteProgressThreshold, 0, "noWriteProgressThreshold", onWarning);
  next.readOffsetMaxFactor = asPositiveNumber(override.readOffsetMaxFactor, next.readOffsetMaxFactor, 0, "readOffsetMaxFactor", onWarning);
  next.readStaleRereadThreshold = asZeroOrMinInt(override.readStaleRereadThreshold, next.readStaleRereadThreshold, 2, "readStaleRereadThreshold", onWarning);
  next.writeOscillationHistory = asPositiveInt(override.writeOscillationHistory, next.writeOscillationHistory, 2, "writeOscillationHistory", onWarning);
  next.crossToolAliasing = asBoolean(override.crossToolAliasing, next.crossToolAliasing, "crossToolAliasing", onWarning);
  next.paginationToolCap = asPositiveInt(override.paginationToolCap, next.paginationToolCap, 0, "paginationToolCap", onWarning);
  next.paraphraseDedup = asBoolean(override.paraphraseDedup, next.paraphraseDedup, "paraphraseDedup", onWarning);

  next.interactiveCmdAction = asEnum(override.interactiveCmdAction, VALID_BASH_ACTIONS, next.interactiveCmdAction, "interactiveCmdAction", onWarning);
  next.dangerousPathAction = asEnum(override.dangerousPathAction, VALID_BASH_ACTIONS, next.dangerousPathAction, "dangerousPathAction", onWarning);

  next.maxReadFileBytes = asPositiveInt(override.maxReadFileBytes, next.maxReadFileBytes, 0, "maxReadFileBytes", onWarning);
  next.maxArgBytes = asPositiveInt(override.maxArgBytes, next.maxArgBytes, 0, "maxArgBytes", onWarning);
  next.validateToolNames = asBoolean(override.validateToolNames, next.validateToolNames, "validateToolNames", onWarning);

  next.reasoningLoopThreshold = asPositiveInt(override.reasoningLoopThreshold, next.reasoningLoopThreshold, 0, "reasoningLoopThreshold", onWarning);
  next.emptyTurnThreshold = asPositiveInt(override.emptyTurnThreshold, next.emptyTurnThreshold, 0, "emptyTurnThreshold", onWarning);
  next.compactionThrashThreshold = asPositiveInt(override.compactionThrashThreshold, next.compactionThrashThreshold, 0, "compactionThrashThreshold", onWarning);
  next.streamLoopThreshold = asPositiveInt(override.streamLoopThreshold, next.streamLoopThreshold, 0, "streamLoopThreshold", onWarning);

  next.maxTurnsWarn = asPositiveInt(override.maxTurnsWarn, next.maxTurnsWarn, 0, "maxTurnsWarn", onWarning);
  next.maxElapsedMsWarn = asPositiveInt(override.maxElapsedMsWarn, next.maxElapsedMsWarn, 0, "maxElapsedMsWarn", onWarning);

  if (override.disableDetectors !== undefined) {
    next.disableDetectors = asStringArray(override.disableDetectors, next.disableDetectors, "disableDetectors", onWarning);
  }
  if (override.ignoreTools !== undefined) {
    next.ignoreTools = asStringArray(override.ignoreTools, next.ignoreTools, "ignoreTools", onWarning);
  }

  if (override.auditLog !== undefined) {
    if (override.auditLog === null || override.auditLog === false) {
      next.auditLog = null;
    } else if (override.auditLog === true) {
      next.auditLog = true;
    } else if (typeof override.auditLog === "string") {
      next.auditLog = override.auditLog.trim() || null;
    } else {
      onWarning?.(`Ignored invalid auditLog: ${String(override.auditLog)} (expected boolean, string, or null)`);
    }
  }

  next.hashAuditPaths = asBoolean(override.hashAuditPaths, next.hashAuditPaths, "hashAuditPaths", onWarning);
  next.auditMaxBytes = asPositiveInt(override.auditMaxBytes, next.auditMaxBytes, 4096, "auditMaxBytes", onWarning);
  next.auditMaxFiles = asPositiveInt(override.auditMaxFiles, next.auditMaxFiles, 0, "auditMaxFiles", onWarning);
  next.auditMaxAgeDays = asPositiveInt(override.auditMaxAgeDays, next.auditMaxAgeDays, 0, "auditMaxAgeDays", onWarning);

  if (override.subagents !== undefined) {
    if (isPlainObject(override.subagents)) {
      const sa = override.subagents;
      next.subagents.enabled = asBoolean(sa.enabled, next.subagents.enabled, "subagents.enabled", onWarning);
      next.subagents.maxDepth = asPositiveInt(sa.maxDepth, next.subagents.maxDepth, 0, "subagents.maxDepth", onWarning);
      next.subagents.fanoutThreshold = asPositiveInt(sa.fanoutThreshold, next.subagents.fanoutThreshold, 0, "subagents.fanoutThreshold", onWarning);
      next.subagents.fanoutWindow = asPositiveInt(sa.fanoutWindow, next.subagents.fanoutWindow, 2, "subagents.fanoutWindow", onWarning);
      next.subagents.pollingMaxRepeats = asZeroOrMinInt(sa.pollingMaxRepeats, next.subagents.pollingMaxRepeats, 2, "subagents.pollingMaxRepeats", onWarning);
      if (sa.roleBehavior !== undefined) {
        if (typeof sa.roleBehavior === "string" && sa.roleBehavior.trim().length > 0) {
          next.subagents.roleBehavior = sa.roleBehavior.trim();
        } else {
          onWarning?.(`Ignored invalid subagents.roleBehavior: ${String(sa.roleBehavior)} (expected non-empty string)`);
        }
      }
      next.subagents.inferRoleFromTools = asBoolean(
        sa.inferRoleFromTools,
        next.subagents.inferRoleFromTools,
        "subagents.inferRoleFromTools",
        onWarning
      );
      if (sa.readTools !== undefined) {
        next.subagents.readTools = asStringArray(sa.readTools, next.subagents.readTools, "subagents.readTools", onWarning);
      }
      if (sa.writeTools !== undefined) {
        next.subagents.writeTools = asStringArray(sa.writeTools, next.subagents.writeTools, "subagents.writeTools", onWarning);
      }
      if (sa.subagentTools !== undefined) {
        next.subagents.subagentTools = asStringArray(sa.subagentTools, next.subagents.subagentTools, "subagents.subagentTools", onWarning);
      }
      if (sa.pollingTools !== undefined) {
        next.subagents.pollingTools = asStringArray(sa.pollingTools, next.subagents.pollingTools, "subagents.pollingTools", onWarning);
      }
      if (sa.exemptTools !== undefined) {
        next.subagents.exemptTools = asStringArray(sa.exemptTools, next.subagents.exemptTools, "subagents.exemptTools", onWarning);
      }
      mergeExemptMap(next.subagents.exemptDetectorsByTool, sa.exemptDetectorsByTool, "subagents.exemptDetectorsByTool", onWarning);
      if (sa.roleOverrides !== undefined) {
        if (isPlainObject(sa.roleOverrides)) {
          for (const [roleKey, rawOv] of Object.entries(sa.roleOverrides)) {
            const trimmedKey = roleKey.trim();
            if (!trimmedKey) continue;
            const targetKey = findMatchingRoleKey(next.subagents.roleOverrides, trimmedKey) ?? trimmedKey;
            if (rawOv === null) {
              delete next.subagents.roleOverrides[targetKey];
              continue;
            }
            const parsed = parseRoleOverride(
              rawOv,
              next.subagents.roleOverrides[targetKey],
              `subagents.roleOverrides.${trimmedKey}`,
              onWarning
            );
            if (parsed) {
              next.subagents.roleOverrides[targetKey] = parsed;
            }
          }
        } else {
          onWarning?.("Ignored invalid subagents.roleOverrides (expected JSON object)");
        }
      }
      next.subagents.sharedRunFiles = asBoolean(sa.sharedRunFiles, next.subagents.sharedRunFiles, "subagents.sharedRunFiles", onWarning);
    } else {
      onWarning?.("Ignored invalid subagents (expected JSON object)");
    }
  }

  return next;
}
