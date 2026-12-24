export type GuardMode = "observe" | "warn" | "on" | "off";
export type BashLoopAction = "warn" | "block" | "off";
export type BuiltinAgentRole =
  | "standard"
  | "reviewer"
  | "researcher"
  | "coder"
  | "write-only"
  | "orchestrator";
export type AgentRole = "auto" | BuiltinAgentRole | (string & {});

export interface RoleConfigOverride {
  mode?: GuardMode | null;
  disablePrompt?: boolean | null;
  disableStartupWarning?: boolean | null;
  disableNotifications?: boolean | null;
  maxConsecutiveBlocks?: number | null;
  maxTotalBlocks?: number | null;
  blockLoopThreshold?: number | null;
  maxWindowCalls?: number | null;
  repeatThreshold?: number | null;
  repeatMaxChangingOutput?: number | null;
  cycleRepeats?: number | null;
  frequencyThreshold?: number | null;
  frequencyWindow?: number | null;
  outputStallThreshold?: number | null;
  minOutputLength?: number | null;
  repeatedErrorThreshold?: number | null;
  editLoopThreshold?: number | null;
  fileCopyThreshold?: number | null;
  bashLoopAction?: BashLoopAction | null;
  noWriteProgressThreshold?: number | null;
  readOffsetMaxFactor?: number | null;
  readStaleRereadThreshold?: number | null;
  writeOscillationHistory?: number | null;
  crossToolAliasing?: boolean | null;
  paginationToolCap?: number | null;
  paraphraseDedup?: boolean | null;
  interactiveCmdAction?: BashLoopAction | null;
  dangerousPathAction?: BashLoopAction | null;
  maxReadFileBytes?: number | null;
  maxArgBytes?: number | null;
  validateToolNames?: boolean | null;
  reasoningLoopThreshold?: number | null;
  emptyTurnThreshold?: number | null;
  compactionThrashThreshold?: number | null;
  streamLoopThreshold?: number | null;
  maxTurnsWarn?: number | null;
  maxElapsedMsWarn?: number | null;
  disableDetectors?: string[] | null;
  ignoreTools?: string[] | null;
  maxDepth?: number | null;
  fanoutThreshold?: number | null;
  fanoutWindow?: number | null;
  pollingMaxRepeats?: number | null;
  exemptTools?: string[] | null;
  exemptDetectors?: string[] | null;
  exemptDetectorsByTool?: Record<string, string[]> | null;
}

export interface SubagentConfig {
  enabled: boolean;
  maxDepth: number;
  fanoutThreshold: number;
  fanoutWindow: number;
  pollingMaxRepeats: number;
  roleBehavior: AgentRole;
  inferRoleFromTools: boolean;
  readTools: string[];
  writeTools: string[];
  subagentTools: string[];
  pollingTools: string[];
  exemptTools: string[];
  exemptDetectorsByTool: Record<string, string[]>;
  roleOverrides: Record<string, RoleConfigOverride>;
  sharedRunFiles: boolean;
}

export interface GuardConfig {
  mode: GuardMode;
  disablePrompt: boolean;
  disableStartupWarning: boolean;
  disableNotifications: boolean;
  maxConsecutiveBlocks: number;
  maxTotalBlocks: number;
  blockLoopThreshold: number;
  maxWindowCalls: number;
  repeatThreshold: number;
  repeatMaxChangingOutput: number;
  cycleRepeats: number;
  frequencyThreshold: number;
  frequencyWindow: number;
  outputStallThreshold: number;
  minOutputLength: number;
  repeatedErrorThreshold: number;
  editLoopThreshold: number;
  fileCopyThreshold: number;
  bashLoopAction: BashLoopAction;
  noWriteProgressThreshold: number;
  readOffsetMaxFactor: number;
  readStaleRereadThreshold: number;
  writeOscillationHistory: number;
  crossToolAliasing: boolean;
  paginationToolCap: number;
  paraphraseDedup: boolean;
  interactiveCmdAction: BashLoopAction;
  dangerousPathAction: BashLoopAction;
  maxReadFileBytes: number;
  maxArgBytes: number;
  validateToolNames: boolean;
  reasoningLoopThreshold: number;
  emptyTurnThreshold: number;
  compactionThrashThreshold: number;
  streamLoopThreshold: number;
  maxTurnsWarn: number;
  maxElapsedMsWarn: number;
  subagents: SubagentConfig;
  disableDetectors: string[];
  ignoreTools: string[];
  auditLog: string | boolean | null;
  hashAuditPaths: boolean;
  auditMaxBytes: number;
  auditMaxFiles: number;
  auditMaxAgeDays: number;
}

export interface BuildSystemPromptOptions {
  sections?: Record<string, string> | Array<{ header?: string; title?: string; content: string }>;
  promptGuidelines?: string[];
  appendSystemPrompt?: string;
  selectedTools?: string[];
  hiddenTools?: string[];
  cwd?: string;
  [key: string]: unknown;
}

export interface BeforeAgentStartEvent {
  systemPromptOptions?: BuildSystemPromptOptions;
  [key: string]: unknown;
}

export interface ToolCallEvent {
  toolCallId: string;
  parentToolCallId?: string;
  toolName?: string;
  tool?: string;
  input: unknown;
}

export interface ToolCallResult {
  block: true;
  reason?: string;
  terminate?: boolean;
}

export interface ToolResultEvent {
  toolCallId: string;
  toolName?: string;
  tool?: string;
  content?: unknown;
  isError?: boolean;
  success?: boolean;
  details?: Record<string, unknown>;
}

export interface TurnEndEvent {
  turnIndex?: number;
  message?: unknown;
  toolResults?: unknown[];
}

export interface SessionStartEvent {
  reason?: "startup" | "reload" | "new" | "resume" | "fork" | string;
  sessionId?: string;
  sessionFile?: string;
}

export interface SessionCompactEvent {
  reason?: "manual" | "threshold" | "overflow" | string;
  willRetry?: boolean;
}

export interface AssistantStreamDeltaEvent {
  type?: string;
  delta?: string;
  content?: string;
  [key: string]: unknown;
}

export interface MessageUpdateEvent {
  message?: unknown;
  assistantMessageEvent?: AssistantStreamDeltaEvent;
}

export interface ExtensionUI {
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  setStatus?: (text: string) => void;
}

export interface ExtensionContext {
  cwd?: string;
  sessionId?: string;
  sessionFile?: string;
  sessionManager?: {
    getSessionId?: () => string | undefined;
    getSessionFile?: () => string | undefined;
  };
  abort?: () => void;
  ui?: ExtensionUI;
}

export interface RegisteredCommand {
  description?: string;
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

export interface ExtensionAPI {
  on(event: "session_start", handler: (event: SessionStartEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "session_tree", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "session_before_compact", handler: (event: SessionCompactEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "session_compact", handler: (event: SessionCompactEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "before_agent_start", handler: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => Promise<void | undefined> | void | undefined): void;
  on(event: "agent_start", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "agent_end", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "tool_call", handler: (event: ToolCallEvent, ctx: ExtensionContext) => Promise<ToolCallResult | void> | ToolCallResult | void): void;
  on(event: "tool_result", handler: (event: ToolResultEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "message_start", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "message_update", handler: (event: MessageUpdateEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "message_end", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "turn_end", handler: (event: TurnEndEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "session_shutdown", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: string, handler: (event: any, ctx: ExtensionContext) => any): void;
  registerCommand(name: string, command: RegisteredCommand): void;
}

export interface FileStatInfo {
  size: number;
  mtimeMs?: number;
  isFile: boolean;
  isFIFO: boolean;
  isCharacterDevice: boolean;
  isBlockDevice: boolean;
  isSocket: boolean;
}

export interface FileSystemAdapter {
  existsSync(filePath: string): boolean;
  readdirSync(dirPath: string): string[];
  statSync?(filePath: string): FileStatInfo | null;
  readFileSync?(filePath: string): string | null;
}

export type HashFunction = (input: string) => string;

export interface AuditEntry {
  timestamp: string;
  sessionKey?: string;
  runNonce?: string;
  depth?: number;
  mode: GuardMode;
  detector: string;
  tool: string;
  argsKey: string;
  targetPathHash?: string;
  action: "observe" | "warn" | "block" | "terminate";
  consecutiveBlocks: number;
  totalBlocksInRun: number;
  turnCount: number;
  nested?: boolean;
}

export interface AuditSink {
  write(entry: AuditEntry): void;
  close(): void;
}

export interface SubagentRuntimeEnv {
  protocolVersion: string;
  depth: number;
  maxDepth?: number;
  modeOverride?: GuardMode;
  runNonce: string;
  parentNonce?: string;
  roleHint?: string;
  budgetTurns?: number;
  runDir?: string;
  versionMismatch?: boolean;
}
