import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFileAuditSink,
  formatOneLineTripSummary,
  isNonceCancelled,
  pruneStaleRunDirs,
  writeAtomicRunTripSummary
} from './src/audit.ts';
import { createTurnGuard } from './src/turn-guard.ts';
import { getFileHashIfExists, loadConfigSnapshot, readSubagentRuntimeEnv } from './src/config.ts';
import { cloneConfig, DEFAULT_CONFIG } from './src/defaults.ts';
import { createGuardController } from './src/guard.ts';
import { applyGuardPrompt } from './src/prompt.ts';
import {
  clearRunState,
  createRunState,
  createSessionStats,
  generateRunNonce,
  resolveRoleAndConfig
} from './src/state.ts';
import type {
  AuditSink,
  ExtensionAPI,
  ExtensionContext,
  FileStatInfo,
  FileSystemAdapter,
  GuardConfig,
  GuardMode,
  SubagentRuntimeEnv
} from './src/types.ts';

const PRIMARY_WATCHDOG_SYMBOL = Symbol.for('pi.watchdog.primaryInstance');

const nodeFsAdapter: FileSystemAdapter = {
  existsSync: (p) => fs.existsSync(p),
  readdirSync: (d) => fs.readdirSync(d),
  statSync: (p): FileStatInfo | null => {
    try {
      const st = fs.statSync(p);
      return {
        size: st.size,
        mtimeMs: st.mtimeMs,
        isFile: st.isFile(),
        isFIFO: st.isFIFO(),
        isCharacterDevice: st.isCharacterDevice(),
        isBlockDevice: st.isBlockDevice(),
        isSocket: st.isSocket()
      };
    } catch {
      return null;
    }
  },
  readFileSync: (p): string | null => {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  }
};

const nodeSha256 = (input: string): string => createHash('sha256').update(input).digest('hex');

function hasExplicitSessionSource(
  ctx?: ExtensionContext,
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(
    ctx?.sessionManager?.getSessionId?.() ||
    ctx?.sessionManager?.getSessionFile?.() ||
    ctx?.sessionId ||
    ctx?.sessionFile ||
    env.PI_SESSION_ID
  );
}

function deriveSessionKey(
  ctx?: ExtensionContext,
  env: Record<string, string | undefined> = process.env,
  runNonce?: string
): string {
  const fromManager = ctx?.sessionManager?.getSessionId?.() || ctx?.sessionManager?.getSessionFile?.();
  if (fromManager) return fromManager;
  const fromCtx = ctx?.sessionId || ctx?.sessionFile;
  if (fromCtx) return fromCtx;
  if (env.PI_SESSION_ID) return env.PI_SESSION_ID;
  return `pid-${process.pid}-${runNonce ?? Date.now().toString(36)}`;
}

export interface PiWatchdogOptions {
  skipSingletonElection?: boolean;
}

export default function piWatchdog(pi: ExtensionAPI, options: PiWatchdogOptions = {}): void {
  const instanceToken = Symbol('pi.watchdog.instance');
  const g = globalThis as Record<symbol, unknown>;

  let isPrimary = true;
  if (!options.skipSingletonElection) {
    if (g[PRIMARY_WATCHDOG_SYMBOL] !== undefined) {
      // Another pi-watchdog instance already loaded (e.g. global + project install); become passive to avoid duplicate prompts/blocks
      isPrimary = false;
    } else {
      g[PRIMARY_WATCHDOG_SYMBOL] = instanceToken;
    }
  }

  let subEnv: SubagentRuntimeEnv = readSubagentRuntimeEnv(process.env, os.homedir());
  let config: GuardConfig = cloneConfig(DEFAULT_CONFIG);
  let globalConfigPath = path.join(os.homedir(), '.pi', 'agent', 'watchdog.json');
  let globalConfigHash: string | null = null;
  let lastWarnedGlobalHash: string | null = null;
  let lastGlobalStatKey = '';
  let projectConfigPath = path.join(process.cwd(), '.pi', 'watchdog.json');
  let projectConfigHash: string | null = null;
  let lastWarnedProjectHash: string | null = null;
  let lastProjectStatKey = '';
  let baselineEnvSig = '';
  let lastWarnedEnvSig = '';
  let runState = createRunState(Date.now(), subEnv.runNonce);
  runState.roleHint = subEnv.roleHint;
  let sessionStats = createSessionStats();
  let auditSink: AuditSink | null = null;
  let activeCwd = process.cwd();
  let activeSessionKey: string | undefined = undefined;
  let initializedConfig = false;
  let prunedRunsThisSession = false;
  let warnedStartupThisSession = false;
  const instanceWorkerId = `p${process.pid}-${generateRunNonce()}`;

  function getEffectiveConfig(): { role: string; effective: GuardConfig } {
    return resolveRoleAndConfig(config, runState);
  }

  function maybeWarnStartupMode(ctx?: ExtensionContext): void {
    if (warnedStartupThisSession || !ctx?.ui?.notify) return;
    const { effective } = getEffectiveConfig();
    if (
      effective.disableNotifications ||
      effective.disableStartupWarning ||
      effective.mode === 'off' ||
      effective.mode === 'on'
    ) {
      return;
    }
    warnedStartupThisSession = true;
    runState.warnedStartupMode = true;
    if (effective.mode === 'observe') {
      const msg = config.auditLog
        ? 'WATCHDOG[startup]:: Running in "observe" mode (audit-only: tool calls are logged/notified, never blocked). Set mode to "warn" or "on" to act, or disableStartupWarning: true to silence.'
        : 'WATCHDOG[startup]:: Running in "observe" mode (audit-only: tool calls are notified, never blocked). Set PI_WATCHDOG_LOG=1 or auditLog: true to persist match details for tuning, mode to "warn" or "on" to act, or disableStartupWarning: true to silence.';
      ctx.ui.notify(msg, 'warning');
    } else if (effective.mode === 'warn') {
      const msg = config.auditLog
        ? 'WATCHDOG[startup]:: Running in "warn" mode (advisory-only: warnings are injected into agent context and logged/notified, tool calls are never blocked). Set mode to "on" to block, or disableStartupWarning: true to silence.'
        : 'WATCHDOG[startup]:: Running in "warn" mode (advisory-only: warnings are injected into agent context and notified, tool calls are never blocked). Set mode to "on" to block, or disableStartupWarning: true to silence.';
      ctx.ui.notify(msg, 'info');
    }
  }

  function getEnvOverrideSignature(): string {
    return [
      process.env.PI_WATCHDOG_MODE ?? '',
      process.env.PI_WATCHDOG_DISABLE_PROMPT ?? '',
      process.env.PI_WATCHDOG_LOG ?? '',
      process.env.PI_WATCHDOG_MAX_DEPTH ?? '',
      process.env.PI_SUBAGENT_MAX_DEPTH ?? '',
      process.env.PI_WATCHDOG_BUDGET_TURNS ?? '',
      process.env.PI_WATCHDOG_ROLE ?? '',
      process.env.PI_SUBAGENT_ROLE ?? '',
      process.env.PI_WATCHDOG_DEPTH ?? '',
      process.env.PI_SUBAGENT_DEPTH ?? '',
      process.env.PI_WATCHDOG_RUN_NONCE ?? '',
      process.env.PI_WATCHDOG_PARENT_NONCE ?? '',
      process.env.PI_WATCHDOG_PROTOCOL_VERSION ?? '',
      process.env.PI_WATCHDOG_RUN_DIR ?? ''
    ].join('\x00');
  }

  function getFileStatKey(filePath: string): string {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return 'nonfile';
      return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      return 'missing';
    }
  }

  function getRunCoordOpts(cwd: string) {
    return {
      runDir: subEnv.runDir ?? path.join(os.homedir(), '.pi', 'agent', 'logs', 'runs'),
      runNonce: runState.runNonce,
      cwd,
      workerId: instanceWorkerId
    };
  }

  function persistRunSummary(state: typeof runState): void {
    if (config.subagents.enabled && config.subagents.sharedRunFiles) {
      writeAtomicRunTripSummary(getRunCoordOpts(activeCwd), state, subEnv.depth);
    }
  }

  const writeGuardEventAudit = (
    state: typeof runState,
    detector: string,
    tool: string,
    reason: string,
    action: 'observe' | 'warn' | 'terminate'
  ): void => {
    const { effective } = getEffectiveConfig();
    auditSink?.write({
      timestamp: new Date().toISOString(),
      sessionKey: state.sessionKey,
      runNonce: state.runNonce,
      depth: subEnv.depth,
      mode: effective.mode,
      detector,
      tool,
      argsKey: nodeSha256(reason),
      action,
      consecutiveBlocks: state.consecutiveBlocks,
      totalBlocksInRun: state.totalBlocksInRun,
      turnCount: state.turnCount
    });
  };

  const turnGuard = createTurnGuard({
    hasher: nodeSha256,
    onStreamTrip: (info, state) => {
      if (info.action === 'observe' || info.action === 'warn') {
        sessionStats.totalWarnings += 1;
      } else {
        sessionStats.totalBlocked += 1;
        state.totalBlocksInRun += 1;
        persistRunSummary(state);
      }
      writeGuardEventAudit(state, info.detector, `__stream__:${info.channel}`, info.reason, info.action);
    },
    onTurnEvent: (info, state) => {
      if (info.action === 'observe' || info.action === 'warn') {
        sessionStats.totalWarnings += 1;
      } else {
        persistRunSummary(state);
      }
      writeGuardEventAudit(state, info.detector, '__turn__', info.reason, info.action);
    }
  });

  function refreshConfigAndAudit(ctx?: ExtensionContext): void {
    const cwd = ctx?.cwd ?? activeCwd;
    activeCwd = cwd;
    const warnings: string[] = [];

    const snap = loadConfigSnapshot({
      cwd,
      homeDir: os.homedir(),
      env: process.env,
      onWarning: (msg) => warnings.push(msg)
    });

    subEnv = snap.subEnv;
    config = snap.config;
    globalConfigPath = snap.globalConfigPath;
    globalConfigHash = snap.globalConfigHash;
    lastWarnedGlobalHash = globalConfigHash;
    lastGlobalStatKey = getFileStatKey(globalConfigPath);
    projectConfigPath = snap.projectConfigPath;
    projectConfigHash = snap.projectConfigHash;
    lastWarnedProjectHash = projectConfigHash;
    lastProjectStatKey = getFileStatKey(projectConfigPath);
    baselineEnvSig = getEnvOverrideSignature();
    lastWarnedEnvSig = baselineEnvSig;
    runState.configHash = projectConfigHash ?? undefined;
    runState.roleHint = subEnv.roleHint;
    const derivedKey = deriveSessionKey(ctx, process.env, runState.runNonce);
    if (hasExplicitSessionSource(ctx, process.env) || !activeSessionKey) {
      activeSessionKey = derivedKey;
    }
    runState.sessionKey = activeSessionKey;
    initializedConfig = true;

    if (auditSink) {
      auditSink.close();
      auditSink = null;
    }
    if (config.auditLog && isPrimary) {
      auditSink = createFileAuditSink({
        configuredPath: config.auditLog,
        cwd,
        homeDir: os.homedir(),
        sessionKey: runState.sessionKey,
        maxBytes: config.auditMaxBytes,
        maxFiles: config.auditMaxFiles,
        maxAgeDays: config.auditMaxAgeDays,
        onWarning: (msg) => warnings.push(msg)
      });
    }

    if (config.subagents.enabled && config.subagents.sharedRunFiles && !prunedRunsThisSession) {
      prunedRunsThisSession = true;
      pruneStaleRunDirs(getRunCoordOpts(cwd).runDir, cwd, {
        keepNonces: [runState.runNonce, ...(subEnv.parentNonce ? [subEnv.parentNonce] : [])]
      });
    }

    if (!getEffectiveConfig().effective.disableNotifications) {
      for (const w of warnings) {
        ctx?.ui?.notify?.(w, 'warning');
      }
    }
  }

  function checkWatchedFile(
    filePath: string,
    label: string,
    baselineHash: string | null,
    lastStatKey: string,
    lastWarnedHash: string | null,
    ctx?: ExtensionContext
  ): { statKey: string; warnedHash: string | null } {
    const statKey = getFileStatKey(filePath);
    if (statKey === lastStatKey) {
      return { statKey: lastStatKey, warnedHash: lastWarnedHash };
    }
    const currentHash = getFileHashIfExists(filePath);
    if (currentHash === baselineHash) {
      return { statKey, warnedHash: baselineHash };
    }
    if (currentHash !== lastWarnedHash) {
      runState.warnedConfigTamper = true;
      if (!getEffectiveConfig().effective.disableNotifications) {
        ctx?.ui?.notify?.(
          `WATCHDOG[config-tamper]:: ${label} changed mid-session; active enforcement retains startup policy.`,
          'warning'
        );
      }
      return { statKey, warnedHash: currentHash };
    }
    return { statKey, warnedHash: lastWarnedHash };
  }

  function checkConfigTampering(ctx?: ExtensionContext): void {
    if (!initializedConfig) return;

    const proj = checkWatchedFile(
      projectConfigPath,
      '.pi/watchdog.json',
      projectConfigHash,
      lastProjectStatKey,
      lastWarnedProjectHash,
      ctx
    );
    lastProjectStatKey = proj.statKey;
    lastWarnedProjectHash = proj.warnedHash;

    const glob = checkWatchedFile(
      globalConfigPath,
      '~/.pi/agent/watchdog.json',
      globalConfigHash,
      lastGlobalStatKey,
      lastWarnedGlobalHash,
      ctx
    );
    lastGlobalStatKey = glob.statKey;
    lastWarnedGlobalHash = glob.warnedHash;

    const envSig = getEnvOverrideSignature();
    if (envSig === baselineEnvSig) {
      lastWarnedEnvSig = baselineEnvSig;
    } else if (envSig !== lastWarnedEnvSig) {
      lastWarnedEnvSig = envSig;
      runState.warnedConfigTamper = true;
      if (!getEffectiveConfig().effective.disableNotifications) {
        ctx?.ui?.notify?.(
          'WATCHDOG[config-tamper]:: PI_WATCHDOG_* environment overrides changed mid-session; active enforcement retains startup policy.',
          'warning'
        );
      }
    }
  }

  const guard = createGuardController({
    getConfig: () => {
      if (!initializedConfig) refreshConfigAndAudit();
      return config;
    },
    getState: () => runState,
    getStats: () => sessionStats,
    getAuditSink: () => auditSink,
    getDepth: () => subEnv.depth,
    checkExternalCancel: () =>
      config.subagents.enabled && config.subagents.sharedRunFiles
        ? isNonceCancelled(getRunCoordOpts(activeCwd))
        : false,
    onTrip: (state) => {
      persistRunSummary(state);
    },
    hasher: nodeSha256,
    fs: nodeFsAdapter
  });

  function resetRun(ctx?: ExtensionContext): void {
    const prevTools = runState.knownTools;
    const prevHidden = runState.hiddenTools;
    const hasEnvNonce = Boolean(process.env.PI_WATCHDOG_RUN_NONCE?.trim());
    const nextNonce = hasEnvNonce ? subEnv.runNonce : generateRunNonce();
    runState = createRunState(Date.now(), nextNonce);
    runState.knownTools = prevTools;
    runState.hiddenTools = prevHidden;
    runState.configHash = projectConfigHash ?? undefined;
    runState.roleHint = subEnv.roleHint;
    if (hasExplicitSessionSource(ctx, process.env) || !activeSessionKey) {
      activeSessionKey = deriveSessionKey(ctx, process.env, runState.runNonce);
    }
    runState.sessionKey = activeSessionKey;
    turnGuard.reset();
  }

  pi.registerCommand('watchdog', {
    description: 'Inspect or control pi-watchdog (status | mode <on|warn|observe|off> | reset)',
    handler: async (args, ctx) => {
      if (!isPrimary) {
        ctx.ui?.notify?.('pi-watchdog (secondary instance yielded to primary).', 'info');
        return;
      }
      if (!initializedConfig) refreshConfigAndAudit(ctx);

      const parts = (args ?? '').trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? 'status').toLowerCase();

      if (sub === 'status') {
        const { role, effective } = getEffectiveConfig();
        const msg = [
          `pi-watchdog status:`,
          `mode=${effective.mode}`,
          `role=${role}`,
          `depth=${subEnv.depth}/${effective.subagents.maxDepth}`,
          `turns=${runState.turnCount}`,
          `calls=${runState.calls.length}`,
          `sinceWrite=${runState.callsSinceLastWrite}/${effective.noWriteProgressThreshold > 0 ? effective.noWriteProgressThreshold : 'off'}`,
          `consecutiveBlocks=${runState.consecutiveBlocks}/${effective.maxConsecutiveBlocks > 0 ? effective.maxConsecutiveBlocks : 'off'}`,
          `totalBlocks=${runState.totalBlocksInRun}/${effective.maxTotalBlocks > 0 ? effective.maxTotalBlocks : 'off'}`,
          `sessionBlocked=${sessionStats.totalBlocked}`,
          `sessionWarnings=${sessionStats.totalWarnings}`,
          `tripped=${runState.tripped}`,
          `nonce=${runState.runNonce}`
        ].join(' ');
        ctx.ui?.notify?.(msg, 'info');
        return;
      }

      if (sub === 'mode') {
        const nextMode = (parts[1] ?? '').toLowerCase();
        if (nextMode === 'on' || nextMode === 'warn' || nextMode === 'observe' || nextMode === 'off') {
          config = { ...config, mode: nextMode as GuardMode };
          if (config.mode !== 'on') {
            runState.pendingReasoningBlock = undefined;
          }
          const { role, effective } = getEffectiveConfig();
          const note =
            effective.mode !== config.mode
              ? `pi-watchdog mode set to "${config.mode}" (active role "${role}" overrides effective mode to "${effective.mode}").`
              : `pi-watchdog mode set to "${config.mode}".`;
          ctx.ui?.notify?.(note, 'info');
        } else {
          ctx.ui?.notify?.('Usage: /watchdog mode <on|warn|observe|off>', 'warning');
        }
        return;
      }

      if (sub === 'reset') {
        resetRun(ctx);
        ctx.ui?.notify?.('pi-watchdog run state reset.', 'info');
        return;
      }

      ctx.ui?.notify?.('Usage: /watchdog <status|mode <on|warn|observe|off>|reset>', 'warning');
    }
  });

  if (!isPrimary) {
    // Passive secondary instance never owns PRIMARY_WATCHDOG_SYMBOL.
    return;
  }

  pi.on('session_start', (event, ctx) => {
    sessionStats = createSessionStats();
    activeCwd = ctx?.cwd ?? activeCwd;
    activeSessionKey = undefined;
    prunedRunsThisSession = false;
    warnedStartupThisSession = false;
    const enrichedCtx: ExtensionContext = {
      ...ctx,
      sessionId: ctx?.sessionId ?? event?.sessionId,
      sessionFile: ctx?.sessionFile ?? event?.sessionFile
    };
    subEnv = readSubagentRuntimeEnv(process.env, os.homedir());
    resetRun(enrichedCtx);
    refreshConfigAndAudit(enrichedCtx);
    maybeWarnStartupMode(enrichedCtx);
  });

  pi.on('session_tree', (_event, ctx) => {
    activeCwd = ctx?.cwd ?? activeCwd;
    resetRun(ctx);
  });

  pi.on('session_before_compact', (event, ctx) => {
    try {
      if (!initializedConfig) {
        refreshConfigAndAudit(ctx);
      }
      turnGuard.handleCompact(event, ctx, runState, config, 'before');
    } catch {
      // Fail-open so compaction is never blocked
    }
  });

  pi.on('session_compact', (event, ctx) => {
    try {
      if (!initializedConfig) {
        refreshConfigAndAudit(ctx);
      }
      turnGuard.handleCompact(event, ctx, runState, config, 'after');
    } catch {
      // Fail-open so post-compaction continues cleanly
    }
  });

  pi.on('before_agent_start', (event, ctx) => {
    try {
      if (!initializedConfig) {
        refreshConfigAndAudit(ctx);
      }
      const { effective } = getEffectiveConfig();
      maybeWarnStartupMode(ctx);
      return applyGuardPrompt(event, effective, runState);
    } catch {
      return undefined;
    }
  });

  pi.on('agent_start', (_event, ctx) => {
    resetRun(ctx);
  });

  pi.on('agent_end', () => {
    if (runState.tripped || runState.totalBlocksInRun > 0) {
      persistRunSummary(runState);
    }
  });

  pi.on('message_start', () => {
    try {
      turnGuard.handleMessageStart();
    } catch {
      // Fail-open
    }
  });

  pi.on('message_update', (event, ctx) => {
    try {
      if (!initializedConfig) {
        refreshConfigAndAudit(ctx);
      }
      turnGuard.handleMessageUpdate(event, ctx, runState, config);
    } catch {
      // Fail-open so streaming never stalls
    }
  });

  pi.on('message_end', () => {
    try {
      turnGuard.handleMessageEnd();
    } catch {
      // Fail-open
    }
  });

  pi.on('tool_call', (event, ctx) => {
    try {
      if (!initializedConfig) {
        refreshConfigAndAudit(ctx);
      }
      maybeWarnStartupMode(ctx);
      checkConfigTampering(ctx);
      return guard.handleToolCall(event, ctx);
    } catch {
      return undefined;
    }
  });

  pi.on('tool_result', (event, ctx) => {
    try {
      guard.handleToolResult(event, ctx);
    } catch {
      // Fail-open
    }
  });

  pi.on('turn_end', (event, ctx) => {
    try {
      if (!initializedConfig) {
        refreshConfigAndAudit(ctx);
      }
      checkConfigTampering(ctx);
      turnGuard.handleTurnEnd(event, ctx, runState, config);
    } catch {
      // Fail-open so turn progression never hangs
    }
  });

  pi.on('session_shutdown', () => {
    if (g[PRIMARY_WATCHDOG_SYMBOL] === instanceToken) {
      delete g[PRIMARY_WATCHDOG_SYMBOL];
    }
    if (runState.tripped || runState.totalBlocksInRun > 0) {
      persistRunSummary(runState);
    }
    clearRunState(runState);
    turnGuard.dispose();
    if (auditSink) {
      auditSink.close();
      auditSink = null;
    }
  });
}

export { formatOneLineTripSummary };
