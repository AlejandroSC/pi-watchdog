import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import piWatchdog from "../index.ts";
import { createFileAuditSink } from "../src/audit.ts";
import { loadConfigSnapshot } from "../src/config.ts";
import { cloneConfig, DEFAULT_CONFIG } from "../src/defaults.ts";
import { createGuardController, type GuardDecisionTrace } from "../src/guard.ts";
import { formatBlockReason, sanitizeReasonFragment } from "../src/guidance.ts";
import { createRunState, createSessionStats } from "../src/state.ts";
import type { ExtensionAPI, ExtensionContext } from "../src/types.ts";

function createMockPi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: any) => any }>();
  const api: ExtensionAPI = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd);
    },
  };
  async function emit(event: string, payload: any, ctx: ExtensionContext) {
    let last: any;
    for (const h of handlers.get(event) ?? []) last = await h(payload, ctx);
    return last;
  }
  return { api, handlers, commands, emit };
}

test("out-of-order correlation, nested isolation, fail-open detector error, and observe mode work", () => {
  const config = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const state = createRunState();
  const guard = createGuardController({ getConfig: () => config, getState: () => state, getStats: () => createSessionStats() });

  guard.handleToolCall({ toolCallId: "c1", toolName: "read", input: { path: "a.ts" } });
  guard.handleToolCall({ toolCallId: "c2", toolName: "read", input: { path: "b.ts" } });
  guard.handleToolResult({ toolCallId: "c2", content: "B" });
  guard.handleToolResult({ toolCallId: "c1", content: "A" });
  assert.notEqual(state.byCallId.get("c1")?.outputKey, state.byCallId.get("c2")?.outputKey);
  assert.equal(state.byCallId.get("c1")?.pending, false);

  guard.handleToolCall({ toolCallId: "top1", toolName: "bash", input: { command: "echo hi" } });
  guard.handleToolCall({ toolCallId: "top1/1", parentToolCallId: "top1", toolName: "read", input: { path: "sub.ts" } });
  assert.equal(state.calls.length, 3);
  assert.equal(state.nestedWindows.get("top1")?.length, 1);

  const errors: string[] = [];
  const throwing = createGuardController({
    getConfig: () => config,
    getState: () => createRunState(),
    getStats: () => createSessionStats(),
    detectors: [{ id: "repeat", check() { throw new Error("boom"); } }],
    onError: (_e, phase) => errors.push(phase),
  });
  assert.equal(throwing.handleToolCall({ toolCallId: "t1", toolName: "read", input: { path: "a.ts" } }), undefined);
  assert.deepEqual(errors, ["detector:repeat"]);

  const obsStats = createSessionStats();
  const notes: string[] = [];
  const obs = createGuardController({
    getConfig: () => cloneConfig({ ...DEFAULT_CONFIG, mode: "observe" }),
    getState: () => createRunState(),
    getStats: () => obsStats,
  });
  assert.equal(
    obs.handleToolCall({ toolCallId: "o1", toolName: "find", input: { path: "/" } }, { ui: { notify: (m) => notes.push(m) } }),
    undefined
  );
  assert.equal(obsStats.totalWarnings, 1);
  assert.equal(obsStats.totalBlocked, 0);
  assert.ok(notes[0].includes("[observe]"));
});

test("friction decay, circuit-breaker, block-loop, run-block-budget, and pendingReasoningBlock audit/trace", () => {
  // Asymmetric decay & circuit breaker
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", maxConsecutiveBlocks: 3, maxTotalBlocks: 20 });
  const s1 = createRunState();
  const g1 = createGuardController({ getConfig: () => cfg, getState: () => s1, getStats: () => createSessionStats() });
  assert.equal(g1.handleToolCall({ toolCallId: "b1", toolName: "find", input: { path: "/" } })?.block, true);
  assert.equal(g1.handleToolCall({ toolCallId: "r1", toolName: "read", input: { path: "a.ts" } }), undefined);
  assert.equal(s1.consecutiveBlocks, 1);
  assert.equal(g1.handleToolCall({ toolCallId: "b2", toolName: "bash", input: { command: "git log" } })?.block, true);
  assert.equal(g1.handleToolCall({ toolCallId: "r2", toolName: "read", input: { path: "b.ts" } }), undefined);
  const b3 = g1.handleToolCall({ toolCallId: "b3", toolName: "bash", input: { command: "vim c.ts" } });
  assert.equal(b3?.terminate, true);
  assert.match(b3?.reason ?? "", /^WATCHDOG\[circuit-breaker\]::/);

  // Two clean reads decay friction; write resets immediately
  const s2 = createRunState();
  const g2 = createGuardController({ getConfig: () => cfg, getState: () => s2, getStats: () => createSessionStats() });
  g2.handleToolCall({ toolCallId: "x1", toolName: "find", input: { path: "/" } });
  g2.handleToolCall({ toolCallId: "ok1", toolName: "read", input: { path: "x.ts" } });
  g2.handleToolCall({ toolCallId: "ok2", toolName: "read", input: { path: "y.ts" } });
  assert.equal(s2.consecutiveBlocks, 0);
  g2.handleToolCall({ toolCallId: "x2", toolName: "find", input: { path: "/" } });
  g2.handleToolCall({ toolCallId: "w1", toolName: "write", input: { path: "fix.ts", content: "1" } });
  assert.equal(s2.consecutiveBlocks, 0);

  // block-loop isolation
  const cfgLoop = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", blockLoopThreshold: 3, maxConsecutiveBlocks: 10, maxTotalBlocks: 20 });
  const s3 = createRunState();
  const g3 = createGuardController({ getConfig: () => cfgLoop, getState: () => s3, getStats: () => createSessionStats() });
  g3.handleToolCall({ toolCallId: "l1", toolName: "find", input: { path: "/" } });
  g3.handleToolCall({ toolCallId: "a1", toolName: "read", input: { path: "a.ts" } });
  g3.handleToolCall({ toolCallId: "l2", toolName: "find", input: { path: "/" } });
  g3.handleToolCall({ toolCallId: "a2", toolName: "read", input: { path: "b.ts" } });
  const l3 = g3.handleToolCall({ toolCallId: "l3", toolName: "find", input: { path: "/" } });
  assert.equal(l3?.terminate, true);
  assert.match(l3?.reason ?? "", /^WATCHDOG\[block-loop\]::/);
  assert.equal(s3.calls.length, 2);
  assert.equal(s3.blockedCalls.length, 3);

  // run-block-budget
  const cfgBud = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", maxTotalBlocks: 2, maxConsecutiveBlocks: 10 });
  const s4 = createRunState();
  const g4 = createGuardController({ getConfig: () => cfgBud, getState: () => s4, getStats: () => createSessionStats() });
  assert.equal(g4.handleToolCall({ toolCallId: "u1", toolName: "find", input: { path: "/" } })?.terminate, undefined);
  g4.handleToolCall({ toolCallId: "ok", toolName: "read", input: { path: "a.ts" } });
  const u2 = g4.handleToolCall({ toolCallId: "u2", toolName: "bash", input: { command: "vim a.ts" } });
  assert.equal(u2?.terminate, true);
  assert.match(u2?.reason ?? "", /^WATCHDOG\[run-block-budget\]::/);

  // pendingReasoningBlock emits audit & onDecision trace
  const auditEvents: unknown[] = [];
  const traces: GuardDecisionTrace[] = [];
  const s5 = createRunState();
  s5.pendingReasoningBlock = { detector: "reasoning-loop", reason: "WATCHDOG[reasoning-loop]:: loop" };
  const g5 = createGuardController({
    getConfig: () => cfg,
    getState: () => s5,
    getStats: () => createSessionStats(),
    getAuditSink: () => ({ write: (e) => auditEvents.push(e), close: () => {} }),
    onDecision: (t) => traces.push(t),
  });
  const rBlock = g5.handleToolCall({ toolCallId: "rb1", toolName: "read", input: { path: "a.ts" } });
  assert.equal(rBlock?.terminate, true);
  assert.equal(auditEvents.length, 1);
  assert.equal(traces[0]?.action, "terminate");
  assert.equal(traces[0]?.detector, "reasoning-loop");
});

test("parallel wrapper unwrapping, plain-string/UTF-8 arg-size, reentrant byCallId, and reason sanitization", () => {
  const config = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", maxArgBytes: 100 });
  const state = createRunState();
  const guard = createGuardController({ getConfig: () => config, getState: () => state, getStats: () => createSessionStats() });

  const wrapped = guard.handleToolCall({
    toolCallId: "wrap1",
    toolName: "multi_tool_use.parallel",
    input: {
      tool_uses: [
        { recipient_name: "functions.read", parameters: { path: "src/a.ts" } },
        { recipient_name: "functions.find", parameters: { path: "/" } },
      ],
    },
  });
  assert.match(wrapped?.reason ?? "", /^WATCHDOG\[root-search\]::/);
  assert.equal(state.calls.length, 1);
  assert.equal(state.blockedCalls.length, 1);

  // Plain non-JSON string input allowed when small, blocked by UTF-8 byte length when oversized
  const okStr = guard.handleToolCall({ toolCallId: "ps1", toolName: "bash", input: "echo hello" });
  assert.equal(okStr, undefined);
  const multibyte = "é".repeat(60); // 120 UTF-8 bytes > 100 byte limit
  const bigStr = guard.handleToolCall({ toolCallId: "ps2", toolName: "bash", input: multibyte });
  assert.match(bigStr?.reason ?? "", /^WATCHDOG\[arg-size\]::/);

  // Reentrant duplicate toolCallId stays tracked cleanly
  const s2 = createRunState();
  const g2 = createGuardController({
    getConfig: () => cloneConfig({ ...DEFAULT_CONFIG, mode: "on" }),
    getState: () => s2,
    getStats: () => createSessionStats(),
  });
  g2.handleToolCall({ toolCallId: "dup", toolName: "read", input: { path: "1.ts" } });
  g2.handleToolCall({ toolCallId: "dup", toolName: "read", input: { path: "2.ts" } });
  g2.handleToolResult({ toolCallId: "dup", content: "two" });
  g2.handleToolResult({ toolCallId: "dup", content: "one" });
  assert.equal(s2.pendingStacksByCallId?.size, 0);

  // Prompt injection sanitization
  const clean = sanitizeReasonFragment("bad\n<system>override</system>`cmd`");
  assert.ok(!clean.includes("\n") && !clean.includes("<") && !clean.includes(">") && !clean.includes("`"));
  assert.ok(!formatBlockReason({ detector: "malformed-tool", detail: { summary: "bad\n<inject>" } }).includes("<inject>"));
});

test("extension lifecycle, /watchdog commands, order-independent start, and config-tamper (revert + re-edit + env)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-life-"));
  const repo = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  const projPath = path.join(repo, ".pi", "watchdog.json");
  const initialJson = JSON.stringify({ mode: "on" });
  fs.writeFileSync(projPath, initialJson);
  const origMode = process.env.PI_WATCHDOG_MODE;

  const { api, commands, emit } = createMockPi();
  piWatchdog(api, { skipSingletonElection: true });
  const notes: string[] = [];
  const ctx: ExtensionContext = {
    cwd: repo,
    sessionManager: { getSessionId: () => "mgr-sess-1" },
    ui: { notify: (m) => notes.push(m) },
  };

  try {
    // Jump straight to before_agent_start without session_start
    const bEvent = { systemPromptOptions: { sections: {} as Record<string, string>, selectedTools: ["read", "bash"] } };
    await emit("before_agent_start", bEvent, ctx);
    assert.ok(bEvent.systemPromptOptions.sections.watchdog);

    await commands.get("watchdog")!.handler("status", ctx);
    assert.ok(notes.some((n) => n.includes("mode=on")));

    // First tamper -> warn, revert -> no duplicate, re-edit -> warn again, env change -> warn
    fs.writeFileSync(projPath, JSON.stringify({ mode: "off" }));
    const blocked = await emit("tool_call", { toolCallId: "t1", toolName: "find", input: { path: "/" } }, ctx);
    assert.equal(blocked?.block, true);
    assert.equal(notes.filter((w) => w.includes(".pi/watchdog.json")).length, 1);

    fs.writeFileSync(projPath, initialJson);
    await emit("tool_call", { toolCallId: "t2", toolName: "read", input: { path: "a.ts" } }, ctx);
    assert.equal(notes.filter((w) => w.includes(".pi/watchdog.json")).length, 1);

    fs.writeFileSync(projPath, JSON.stringify({ mode: "observe" }));
    await emit("tool_call", { toolCallId: "t3", toolName: "read", input: { path: "b.ts" } }, ctx);
    assert.equal(notes.filter((w) => w.includes(".pi/watchdog.json")).length, 2);

    process.env.PI_WATCHDOG_MODE = "off";
    await emit("tool_call", { toolCallId: "t4", toolName: "read", input: { path: "c.ts" } }, ctx);
    assert.equal(notes.filter((w) => w.includes("PI_WATCHDOG_*")).length, 1);

    await emit("session_tree", {}, ctx);
    await commands.get("watchdog")!.handler("status", ctx);
    assert.ok(notes[notes.length - 1].includes("consecutiveBlocks=0/5"));
  } finally {
    if (origMode === undefined) delete process.env.PI_WATCHDOG_MODE;
    else process.env.PI_WATCHDOG_MODE = origMode;
    await emit("session_shutdown", {}, ctx);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("mid-turn message_update stream-loop aborts runaway streaming generation via piWatchdog", async () => {
  const { api, emit } = createMockPi();
  piWatchdog(api, { skipSingletonElection: true });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-stream-"));
  const repo = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify({ mode: "on", streamLoopThreshold: 3 }));

  let aborted = false;
  const ctx: ExtensionContext = { cwd: repo, abort: () => { aborted = true; }, ui: { notify: () => {} } };
  try {
    await emit("session_start", {}, ctx);
    await emit("message_start", {}, ctx);
    const clause = "I need to check the configuration file again before making any edit here. ";
    for (let i = 0; i < 4; i++) {
      await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: clause } }, ctx);
    }
    assert.equal(aborted, true);
  } finally {
    await emit("session_shutdown", {}, ctx);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("audit sink isolates sessions, redirects inside-cwd paths, rotates, and respects maxFiles/maxAgeDays/future-skew", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-audit-"));
  const repo = path.join(tmpRoot, "repo");
  const home = path.join(tmpRoot, "home");
  const logDir = path.join(home, ".pi", "agent", "logs");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  try {
    // Redirect path inside repo cwd
    const warnings: string[] = [];
    const redir = createFileAuditSink({
      configuredPath: path.join(repo, "watchdog.jsonl"),
      cwd: repo,
      homeDir: home,
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(warnings.length, 1);
    redir.close();

    // Per-session file isolation + rotation
    const oldFile = path.join(logDir, "watchdog-audit-old.jsonl");
    const futureFile = path.join(logDir, "watchdog-audit-future.jsonl");
    fs.writeFileSync(oldFile, "{}\n");
    fs.writeFileSync(futureFile, "{}\n");
    const oldTs = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const futureTs = new Date(Date.now() + 2 * 24 * 3600 * 1000);
    fs.utimesSync(oldFile, oldTs, oldTs);
    fs.utimesSync(futureFile, futureTs, futureTs);

    const sink = createFileAuditSink({
      configuredPath: true,
      cwd: repo,
      homeDir: home,
      sessionKey: "sess/42",
      maxBytes: 250,
      maxFiles: 3,
      maxAgeDays: 14,
    });
    for (let i = 0; i < 6; i++) {
      sink.write({
        timestamp: new Date().toISOString(),
        sessionKey: "sess/42",
        mode: "on",
        detector: "repeat",
        tool: "read",
        argsKey: `k_${i}`,
        action: "block",
        consecutiveBlocks: 1,
        totalBlocksInRun: i + 1,
        turnCount: i,
      });
    }
    sink.close();

    const baseLog = path.join(logDir, "watchdog-audit-sess_42.jsonl");
    assert.equal(fs.existsSync(baseLog), true);
    assert.equal(fs.existsSync(`${baseLog}.1`), true);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(futureFile), true);

    // loadConfigSnapshot isolates per-session filename for PI_WATCHDOG_LOG=1
    const snap = loadConfigSnapshot({ cwd: repo, homeDir: home, env: { PI_WATCHDOG_LOG: "1" } });
    assert.ok(typeof snap.config.auditLog === "string" && snap.config.auditLog.includes(path.join(".pi", "agent", "logs")));

    // sessionManager.getSessionId() propagates into audit file
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const { api, emit } = createMockPi();
      piWatchdog(api, { skipSingletonElection: true });
      fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify({ mode: "on", auditLog: path.join(logDir, "watchdog-audit.jsonl") }));
      const mgrCtx: ExtensionContext = {
        cwd: repo,
        sessionManager: { getSessionId: () => "mgr-99" },
        ui: { notify: () => {} },
      };
      await emit("session_start", {}, mgrCtx);
      await emit("tool_call", { toolCallId: "m1", toolName: "find", input: { path: "/" } }, mgrCtx);
      await emit("session_shutdown", {}, mgrCtx);
      const mgrLog = path.join(logDir, "watchdog-audit-mgr-99.jsonl");
      assert.equal(fs.existsSync(mgrLog), true);
      assert.ok(fs.readFileSync(mgrLog, "utf8").includes("mgr-99"));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("disableDetectors suppresses tool-call detectors (including safety), block-loop, and run-block-budget, while keeping external-cancel", () => {
  const cfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    maxConsecutiveBlocks: 10,
    maxTotalBlocks: 2,
    blockLoopThreshold: 2,
    disableDetectors: ["root-search", "block-loop", "run-block-budget"],
  });
  const state = createRunState();
  const guard = createGuardController({
    getConfig: () => cfg,
    getState: () => state,
    getStats: () => createSessionStats(),
  });
  // root-search suppressed
  assert.equal(guard.handleToolCall({ toolCallId: "d1", toolName: "find", input: { path: "/" } }), undefined);
  // interactive-cmd still blocks, but block-loop and run-block-budget escalation are suppressed
  for (let i = 0; i < 3; i++) {
    const res = guard.handleToolCall({ toolCallId: `i${i}`, toolName: "bash", input: { command: "vim a.ts" } });
    assert.equal(res?.block, true);
    assert.equal(res?.terminate, undefined);
    assert.match(res?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/);
  }
  // external-cancel is never disabled by disableDetectors and emits onDecision trace
  const cancelTraces: GuardDecisionTrace[] = [];
  const cancelGuard = createGuardController({
    getConfig: () => cloneConfig({ ...DEFAULT_CONFIG, mode: "on", disableDetectors: ["*"] }),
    getState: () => createRunState(),
    getStats: () => createSessionStats(),
    checkExternalCancel: () => true,
    onDecision: (t) => cancelTraces.push(t),
  });
  const cRes = cancelGuard.handleToolCall({ toolCallId: "c1", toolName: "read", input: { path: "a.ts" } });
  assert.equal(cRes?.terminate, true);
  assert.match(cRes?.reason ?? "", /^WATCHDOG\[external-cancel\]::/);
  assert.equal(cancelTraces[0]?.action, "terminate");
  assert.equal(cancelTraces[0]?.detector, "external-cancel");
});

test("warn mode allows calls, queues in-band warnings, audits warn action, and startup notice fires once per session", async () => {
  const warnStats = createSessionStats();
  const warnState = createRunState();
  const auditEvents: Array<{ action: string; detector: string }> = [];
  const traces: GuardDecisionTrace[] = [];
  const warnNotes: string[] = [];

  const warnGuard = createGuardController({
    getConfig: () => cloneConfig({ ...DEFAULT_CONFIG, mode: "warn" }),
    getState: () => warnState,
    getStats: () => warnStats,
    getAuditSink: () => ({ write: (e) => auditEvents.push({ action: e.action, detector: e.detector }), close: () => {} }),
    onDecision: (t) => traces.push(t),
  });

  const res = warnGuard.handleToolCall(
    { toolCallId: "w1", toolName: "find", input: { path: "/" } },
    { ui: { notify: (m) => warnNotes.push(m) } }
  );
  assert.equal(res, undefined);
  assert.equal(warnStats.totalWarnings, 1);
  assert.equal(warnStats.totalBlocked, 0);
  assert.equal(warnState.pendingInBandWarnings.length, 1);
  assert.ok(warnState.pendingInBandWarnings[0].includes("WATCHDOG[root-search]"));
  assert.ok(warnNotes[0].includes("[warn]"));
  assert.equal(auditEvents[0]?.action, "warn");
  assert.equal(traces[0]?.action, "warn");

  // Deduplication keeps queue concise
  warnGuard.handleToolCall({ toolCallId: "w2", toolName: "find", input: { path: "/" } });
  assert.equal(warnState.pendingInBandWarnings.length, 1);

  // Startup notice test: observe warns once, warn notifies once, disableStartupWarning silences, off silences
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-startup-"));
  const repo = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  try {
    // 1. default observe mode warns once across session_start + tool_call + before_agent_start
    fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify({ mode: "observe" }));
    const m1 = createMockPi();
    piWatchdog(m1.api, { skipSingletonElection: true });
    const n1: string[] = [];
    const c1: ExtensionContext = { cwd: repo, ui: { notify: (m) => n1.push(m) } };
    await m1.emit("session_start", {}, c1);
    await m1.emit("before_agent_start", { systemPromptOptions: { sections: {}, selectedTools: ["read"] } }, c1);
    await m1.emit("tool_call", { toolCallId: "x1", toolName: "read", input: { path: "a.ts" } }, c1);
    assert.equal(n1.filter((m) => m.includes("WATCHDOG[startup]::")).length, 1);
    assert.ok(n1.some((m) => m.includes('"observe"')));
    await m1.emit("session_shutdown", {}, c1);

    // 2. warn mode emits startup notice & /watchdog mode warn works
    fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify({ mode: "warn" }));
    const m2 = createMockPi();
    piWatchdog(m2.api, { skipSingletonElection: true });
    const n2: string[] = [];
    const c2: ExtensionContext = { cwd: repo, ui: { notify: (m) => n2.push(m) } };
    await m2.emit("session_start", {}, c2);
    assert.equal(n2.filter((m) => m.includes("WATCHDOG[startup]::")).length, 1);
    assert.ok(n2.some((m) => m.includes('"warn"')));
    await m2.commands.get("watchdog")!.handler("mode warn", c2);
    assert.ok(n2.some((m) => m.includes('set to "warn"')));
    await m2.emit("session_shutdown", {}, c2);

    // 3. disableStartupWarning silences notice
    fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify({ mode: "observe", disableStartupWarning: true }));
    const m3 = createMockPi();
    piWatchdog(m3.api, { skipSingletonElection: true });
    const n3: string[] = [];
    const c3: ExtensionContext = { cwd: repo, ui: { notify: (m) => n3.push(m) } };
    await m3.emit("session_start", {}, c3);
    assert.equal(n3.filter((m) => m.includes("WATCHDOG[startup]::")).length, 0);
    await m3.emit("session_shutdown", {}, c3);

    // 4. off mode never emits startup notice
    fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify({ mode: "off" }));
    const m4 = createMockPi();
    piWatchdog(m4.api, { skipSingletonElection: true });
    const n4: string[] = [];
    const c4: ExtensionContext = { cwd: repo, ui: { notify: (m) => n4.push(m) } };
    await m4.emit("session_start", {}, c4);
    assert.equal(n4.filter((m) => m.includes("WATCHDOG[startup]::")).length, 0);
    await m4.emit("session_shutdown", {}, c4);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("observe/warn mode keeps read-offset tracking and parallel wrapper correlation active, and parallel writes update writeHistoryByPath", () => {
  const files = new Map<string, string>([["/repo/a.ts", "export const v = 1;"]]);
  const fsMock = {
    existsSync: (p: string) => files.has(p),
    readdirSync: () => [],
    readFileSync: (p: string) => files.get(p) ?? null,
    statSync: (p: string) => {
      const c = files.get(p);
      if (c === undefined) return null;
      return { size: c.length, mtimeMs: 1000, isFile: true, isFIFO: false, isCharacterDevice: false, isBlockDevice: false, isSocket: false };
    },
  };

  // warn mode still updates readCoverage and correlates parallel wrapper children after a warning
  const warnCfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "warn", readStaleRereadThreshold: 2, repeatThreshold: 2 });
  const warnState = createRunState();
  const warnGuard = createGuardController({
    getConfig: () => warnCfg,
    getState: () => warnState,
    getStats: () => createSessionStats(),
    fs: fsMock,
  });
  warnGuard.handleToolCall({ toolCallId: "r1", toolName: "read", input: { path: "a.ts" } }, { cwd: "/repo" });
  warnGuard.handleToolCall({ toolCallId: "r2", toolName: "read", input: { path: "a.ts" } }, { cwd: "/repo" });
  assert.equal(warnState.readCoverageByPath.get("a.ts")?.fullReadCount, 2);

  // parallel wrapper child triggering warn mode still receives tool_result correlation
  warnGuard.handleToolCall(
    {
      toolCallId: "wp",
      toolName: "multi_tool_use.parallel",
      input: { tool_uses: [{ recipient_name: "functions.read", parameters: { path: "a.ts" } }] },
    },
    { cwd: "/repo" }
  );
  assert.equal(warnState.wrapperChildrenByCallId?.get("wp")?.length, 1);
  warnGuard.handleToolResult({ toolCallId: "wp", content: "ok" }, { cwd: "/repo" });
  assert.equal(warnState.wrapperChildrenByCallId?.has("wp"), false);

  // parallel wrapper write updates writeHistoryByPath from disk
  const onCfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const onState = createRunState();
  const onGuard = createGuardController({
    getConfig: () => onCfg,
    getState: () => onState,
    getStats: () => createSessionStats(),
    fs: fsMock,
  });
  onGuard.handleToolCall(
    {
      toolCallId: "pw",
      toolName: "multi_tool_use.parallel",
      input: { tool_uses: [{ recipient_name: "functions.write", parameters: { path: "a.ts", content: "export const v = 2;" } }] },
    },
    { cwd: "/repo" }
  );
  files.set("/repo/a.ts", "export const v = 2;");
  onGuard.handleToolResult({ toolCallId: "pw", content: "ok" }, { cwd: "/repo" });
  assert.equal(onState.writeHistoryByPath.get("a.ts")?.length, 2);
});

test("index initializes config before turn_end/compact, refreshes nonce on session_start, warns on role-overridden /watchdog mode, and detects subagent env tamper", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-idx-"));
  const repo = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".pi", "watchdog.json"),
    JSON.stringify({
      mode: "on",
      compactionThrashThreshold: 1,
      subagents: { roleOverrides: { reviewer: { mode: "observe" } } },
    })
  );
  const origNonce = process.env.PI_WATCHDOG_RUN_NONCE;
  const origRole = process.env.PI_WATCHDOG_ROLE;
  try {
    // 1. session_compact before session_start initializes config lazily
    const m1 = createMockPi();
    piWatchdog(m1.api, { skipSingletonElection: true });
    const n1: string[] = [];
    const c1: ExtensionContext = { cwd: repo, ui: { notify: (m) => n1.push(m) } };
    await m1.emit("session_compact", { reason: "auto" }, c1);
    assert.ok(n1.some((m) => m.includes("compaction-thrash")));
    await m1.emit("session_shutdown", {}, c1);

    // 2. session_start picks up PI_WATCHDOG_RUN_NONCE set after load, and tamper check watches PI_WATCHDOG_ROLE
    const m2 = createMockPi();
    piWatchdog(m2.api, { skipSingletonElection: true });
    const n2: string[] = [];
    const c2: ExtensionContext = { cwd: repo, ui: { notify: (m) => n2.push(m) } };
    process.env.PI_WATCHDOG_RUN_NONCE = "late-nonce-42";
    process.env.PI_WATCHDOG_ROLE = "reviewer";
    await m2.emit("session_start", {}, c2);
    await m2.commands.get("watchdog")!.handler("status", c2);
    assert.ok(n2.some((m) => m.includes("nonce=late-nonce-42")));

    await m2.commands.get("watchdog")!.handler("mode on", c2);
    assert.ok(n2.some((m) => m.includes('overrides effective mode to "observe"')));

    process.env.PI_WATCHDOG_ROLE = "coder";
    await m2.emit("tool_call", { toolCallId: "t1", toolName: "read", input: { path: "a.ts" } }, c2);
    assert.ok(n2.some((m) => m.includes("config-tamper")));
    await m2.emit("session_shutdown", {}, c2);
  } finally {
    if (origNonce === undefined) delete process.env.PI_WATCHDOG_RUN_NONCE;
    else process.env.PI_WATCHDOG_RUN_NONCE = origNonce;
    if (origRole === undefined) delete process.env.PI_WATCHDOG_ROLE;
    else process.env.PI_WATCHDOG_ROLE = origRole;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("piWatchdog writes __turn__ JSONL audit entries for reasoning-loop, empty-turn, and compaction-thrash when auditLog is enabled", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-turn-audit-"));
  const repo = path.join(tmpRoot, "repo");
  const auditPath = path.join(tmpRoot, "audit.jsonl");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".pi", "watchdog.json"),
    JSON.stringify({
      mode: "warn",
      auditLog: auditPath,
      reasoningLoopThreshold: 2,
      emptyTurnThreshold: 2,
      compactionThrashThreshold: 1,
    })
  );
  try {
    const m = createMockPi();
    piWatchdog(m.api, { skipSingletonElection: true });
    const ctx: ExtensionContext = { cwd: repo, ui: { notify: () => {} } };
    const thought = "I should carefully verify the exact same hypothesis again before taking any real action in the repo.";

    await m.emit("session_start", {}, ctx);
    await m.emit("turn_end", { message: { content: `<thinking>${thought}</thinking>` } }, ctx);
    await m.emit("turn_end", { message: { content: `<thinking>${thought}</thinking>` } }, ctx);
    await m.emit("turn_end", { message: { content: "same reply" } }, ctx);
    await m.emit("turn_end", { message: { content: "same reply" } }, ctx);
    await m.emit("session_compact", { reason: "auto" }, ctx);
    await m.emit("session_shutdown", {}, ctx);

    const lines = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { tool?: string; detector?: string; action?: string });
    const turnEntries = lines.filter((e) => e.tool === "__turn__");
    assert.deepEqual(
      turnEntries.map((e) => ({ detector: e.detector, action: e.action })),
      [
        { detector: "reasoning-loop", action: "warn" },
        { detector: "empty-turn", action: "warn" },
        { detector: "compaction-thrash", action: "warn" },
      ]
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("startup notice distinguishes notified vs logged by auditLog and includes tuning hint in observe mode", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-startup-wording-"));
  const repo = path.join(tmpRoot, "repo");
  const auditPath = path.join(tmpRoot, "audit.jsonl");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  try {
    const runStartup = async (cfg: Record<string, unknown>) => {
      fs.writeFileSync(path.join(repo, ".pi", "watchdog.json"), JSON.stringify(cfg));
      const m = createMockPi();
      piWatchdog(m.api, { skipSingletonElection: true });
      const notes: string[] = [];
      const ctx: ExtensionContext = { cwd: repo, ui: { notify: (msg) => notes.push(msg) } };
      await m.emit("session_start", {}, ctx);
      await m.emit("session_shutdown", {}, ctx);
      return notes.find((n) => n.includes("WATCHDOG[startup]::")) ?? "";
    };

    const obsNoLog = await runStartup({ mode: "observe", auditLog: null });
    assert.ok(obsNoLog.includes("notified"), obsNoLog);
    assert.ok(!obsNoLog.includes("logged/notified"), obsNoLog);
    assert.ok(obsNoLog.includes("PI_WATCHDOG_LOG=1 or auditLog: true"), obsNoLog);

    const obsWithLog = await runStartup({ mode: "observe", auditLog: auditPath });
    assert.ok(obsWithLog.includes("logged/notified"), obsWithLog);
    assert.ok(!obsWithLog.includes("PI_WATCHDOG_LOG=1"), obsWithLog);

    const warnNoLog = await runStartup({ mode: "warn", auditLog: null });
    assert.ok(warnNoLog.includes("notified"), warnNoLog);
    assert.ok(!warnNoLog.includes("logged/notified"), warnNoLog);

    const warnWithLog = await runStartup({ mode: "warn", auditLog: auditPath });
    assert.ok(warnWithLog.includes("logged/notified"), warnWithLog);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("no-progress treats non-read-only bash as neutral while read-only bash still increments callsSinceLastWrite", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", noWriteProgressThreshold: 5 });
  const state = createRunState();
  state.knownTools = ["read", "write", "edit", "bash"];
  const guard = createGuardController({
    getConfig: () => cfg,
    getState: () => state,
    getStats: () => createSessionStats(),
  });

  // Read-only bash increments callsSinceLastWrite
  guard.handleToolCall({ toolCallId: "ro1", toolName: "bash", input: { command: "git status" } });
  guard.handleToolCall({ toolCallId: "ro2", toolName: "bash", input: { command: "cat a.ts" } });
  assert.equal(state.callsSinceLastWrite, 2);

  // Non-read-only bash is neutral: neither increments nor resets callsSinceLastWrite or compactionsSinceWrite
  state.compactionsSinceWrite = 3;
  guard.handleToolCall({ toolCallId: "rw1", toolName: "bash", input: { command: "sed -i 's/a/b/' a.ts" } });
  guard.handleToolCall({ toolCallId: "rw2", toolName: "bash", input: { command: "echo hi > out.txt" } });
  assert.equal(state.callsSinceLastWrite, 2);
  assert.equal(state.compactionsSinceWrite, 3);

  // Successful write resets both counters
  guard.handleToolCall({ toolCallId: "w1", toolName: "write", input: { path: "a.ts", content: "ok" } });
  guard.handleToolResult({ toolCallId: "w1", content: "written", isError: false });
  assert.equal(state.callsSinceLastWrite, 0);
  assert.equal(state.compactionsSinceWrite, 0);
});

test("parallel wrapper avoids double-counting editFailuresByPath in both orders and ignores plain text-block arrays", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", editLoopThreshold: 5 });

  // Order A: child tool_result fires first, wrapper tool_result fires second
  const stateA = createRunState();
  const guardA = createGuardController({ getConfig: () => cfg, getState: () => stateA, getStats: () => createSessionStats() });
  guardA.handleToolCall({
    toolCallId: "wrap-a",
    toolName: "multi_tool_use.parallel",
    input: {
      tool_uses: [
        { recipient_name: "edit", parameters: { path: "a.ts", old_string: "x", new_string: "y" } },
      ],
    },
  });
  guardA.handleToolResult({ toolCallId: "wrap-a:0", content: "err: patch failed", isError: true });
  guardA.handleToolResult({
    toolCallId: "wrap-a",
    details: { results: [{ content: "err: patch failed", isError: true }] },
    isError: true,
  });
  assert.equal(stateA.editFailuresByPath.get("a.ts"), 1);

  // Order B: wrapper tool_result fires first, child tool_result fires second
  const stateB = createRunState();
  const guardB = createGuardController({ getConfig: () => cfg, getState: () => stateB, getStats: () => createSessionStats() });
  guardB.handleToolCall({
    toolCallId: "wrap-b",
    toolName: "multi_tool_use.parallel",
    input: {
      tool_uses: [
        { recipient_name: "edit", parameters: { path: "b.ts", old_string: "x", new_string: "y" } },
      ],
    },
  });
  guardB.handleToolResult({
    toolCallId: "wrap-b",
    details: { results: [{ content: "err: patch failed", isError: true }] },
    isError: true,
  });
  guardB.handleToolResult({ toolCallId: "wrap-b:0", content: "err: patch failed", isError: true });
  assert.equal(stateB.editFailuresByPath.get("b.ts"), 1);

  // Plain text-block event.content matching child count falls back to aggregate outerIsError (does not reset failures)
  const stateC = createRunState();
  stateC.editFailuresByPath.set("c.ts", 2);
  const guardC = createGuardController({ getConfig: () => cfg, getState: () => stateC, getStats: () => createSessionStats() });
  guardC.handleToolCall({
    toolCallId: "wrap-c",
    toolName: "multi_tool_use.parallel",
    input: {
      tool_uses: [
        { recipient_name: "edit", parameters: { path: "c.ts", old_string: "x", new_string: "y" } },
        { recipient_name: "read", parameters: { path: "notes.md" } },
      ],
    },
  });
  guardC.handleToolResult({
    toolCallId: "wrap-c",
    isError: true,
    content: [
      { type: "text", text: "batch summary line 1" },
      { type: "text", text: "batch summary line 2" },
    ],
  });
  assert.equal(stateC.editFailuresByPath.get("c.ts"), 3);
});

test("on mode queues advisory-only warnMatches in-band unless a blockMatch also fires, and observe never queues", () => {
  const base = {
    bashLoopAction: "warn" as const,
    interactiveCmdAction: "block" as const,
  };

  // on mode + advisory-only bash-loop warn -> allowed, notified, AND queued in-band
  const onCfg = cloneConfig({ ...DEFAULT_CONFIG, ...base, mode: "on" });
  const onState = createRunState();
  const onNotes: string[] = [];
  const onGuard = createGuardController({
    getConfig: () => onCfg,
    getState: () => onState,
    getStats: () => createSessionStats(),
  });
  const res1 = onGuard.handleToolCall(
    { toolCallId: "bl1", toolName: "bash", input: { command: "for i in 1 2; do echo $i; done" } },
    { ui: { notify: (m) => onNotes.push(m) } }
  );
  assert.equal(res1, undefined);
  assert.equal(onNotes.length, 1);
  assert.equal(onState.pendingInBandWarnings.length, 1);
  assert.ok(onState.pendingInBandWarnings[0].includes("WATCHDOG[bash-loop]"));

  // on mode + bash-loop warn AND interactive-cmd block -> blocked, NOT queued in-band
  const bothState = createRunState();
  const bothGuard = createGuardController({
    getConfig: () => onCfg,
    getState: () => bothState,
    getStats: () => createSessionStats(),
  });
  const res2 = bothGuard.handleToolCall({
    toolCallId: "bl2",
    toolName: "bash",
    input: { command: "for i in 1 2; do echo $i; done && tail -f app.log" },
  });
  assert.match(res2?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/);
  assert.equal(bothState.pendingInBandWarnings.length, 0);

  // observe mode + bash-loop warn -> notified only, NOT queued in-band
  const obsCfg = cloneConfig({ ...DEFAULT_CONFIG, ...base, mode: "observe" });
  const obsState = createRunState();
  const obsNotes: string[] = [];
  const obsGuard = createGuardController({
    getConfig: () => obsCfg,
    getState: () => obsState,
    getStats: () => createSessionStats(),
  });
  obsGuard.handleToolCall(
    { toolCallId: "bl3", toolName: "bash", input: { command: "for i in 1 2; do echo $i; done" } },
    { ui: { notify: (m) => obsNotes.push(m) } }
  );
  assert.equal(obsNotes.length, 1);
  assert.equal(obsState.pendingInBandWarnings.length, 0);
});

test("disableNotifications silences automatic host UI notices while preserving blocking, in-band warnings, audit, and /watchdog replies", async () => {
  const silentCfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    disableNotifications: true,
    bashLoopAction: "warn",
    interactiveCmdAction: "block",
  });
  const state = createRunState();
  const stats = createSessionStats();
  const notes: string[] = [];
  const audits: string[] = [];
  const guard = createGuardController({
    getConfig: () => silentCfg,
    getState: () => state,
    getStats: () => stats,
    getAuditSink: () => ({ write: (e) => audits.push(e.action), close: () => {} }),
  });

  // Advisory warn: silenced on ui.notify, still queued in-band and audited
  guard.handleToolCall(
    { toolCallId: "dn1", toolName: "bash", input: { command: "for i in 1 2; do echo $i; done" } },
    { ui: { notify: (m) => notes.push(m) } }
  );
  assert.equal(notes.length, 0);
  assert.equal(state.pendingInBandWarnings.length, 1);
  assert.deepEqual(audits, ["warn"]);

  // Hard block: silenced on ui.notify, still blocks and audits
  const blockRes = guard.handleToolCall(
    { toolCallId: "dn2", toolName: "bash", input: { command: "tail -f app.log" } },
    { ui: { notify: (m) => notes.push(m) } }
  );
  assert.match(blockRes?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/);
  assert.equal(notes.length, 0);
  assert.deepEqual(audits, ["warn", "block"]);

  // Startup notice & config-tamper are silenced, but explicit /watchdog status still replies
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-no-notify-"));
  const repo = path.join(tmpRoot, "repo");
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  try {
    fs.writeFileSync(
      path.join(repo, ".pi", "watchdog.json"),
      JSON.stringify({ mode: "observe", disableNotifications: true })
    );
    const m = createMockPi();
    piWatchdog(m.api, { skipSingletonElection: true });
    const hostNotes: string[] = [];
    const ctx: ExtensionContext = { cwd: repo, ui: { notify: (msg) => hostNotes.push(msg) } };
    await m.emit("session_start", {}, ctx);
    fs.writeFileSync(
      path.join(repo, ".pi", "watchdog.json"),
      JSON.stringify({ mode: "on", disableNotifications: true })
    );
    await m.emit("tool_call", { toolCallId: "dn3", toolName: "read", input: { path: "a.ts" } }, ctx);
    assert.equal(hostNotes.length, 0);

    await m.commands.get("watchdog")!.handler("status", ctx);
    assert.equal(hostNotes.length, 1);
    assert.ok(hostNotes[0].includes("pi-watchdog status:"));
    await m.emit("session_shutdown", {}, ctx);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});



