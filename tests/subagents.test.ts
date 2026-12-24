import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import piWatchdog from "../index.ts";
import {
  formatOneLineTripSummary,
  isNonceCancelled,
  pruneStaleRunDirs,
  resolveSafeRunNonceDir,
  writeAtomicCancelSentinel,
  writeAtomicRunTripSummary,
} from "../src/audit.ts";
import { cloneConfig, DEFAULT_CONFIG } from "../src/defaults.ts";
import { createGuardController } from "../src/guard.ts";
import { applyGuardPrompt } from "../src/prompt.ts";
import { createRunState, createSessionStats, inferAgentRole } from "../src/state.ts";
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

test("reviewer and write-only roles stay exempt from misaligned rules while keeping safety checks", () => {
  const config = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", noWriteProgressThreshold: 4, fileCopyThreshold: 3 });
  const rState = createRunState();
  rState.knownTools = ["read", "grep", "find", "ls"];
  const rGuard = createGuardController({ getConfig: () => config, getState: () => rState, getStats: () => createSessionStats() });

  for (let i = 0; i < 8; i++) {
    assert.equal(rGuard.handleToolCall({ toolCallId: `r${i}`, toolName: "read", input: { path: `mod${i}.ts` } }), undefined);
    rGuard.handleToolResult({ toolCallId: `r${i}`, content: `mod ${i}` });
  }
  assert.equal(rState.detectedRole, "reviewer");
  assert.match(
    rGuard.handleToolCall({ toolCallId: "root", toolName: "find", input: { path: "/" } })?.reason ?? "",
    /^WATCHDOG\[root-search\]::/
  );

  const wState = createRunState();
  wState.knownTools = ["write"];
  const wGuard = createGuardController({ getConfig: () => config, getState: () => wState, getStats: () => createSessionStats() });
  for (const f of ["auth.ts", "routes.ts", "users.ts", "config.ts"]) {
    assert.equal(wGuard.handleToolCall({ toolCallId: f, toolName: "write", input: { path: `src/${f}`, content: f } }), undefined);
    wGuard.handleToolResult({ toolCallId: f, content: "ok" });
  }
  assert.equal(wState.detectedRole, "write-only");
  assert.equal(wGuard.handleToolCall({ toolCallId: "p1", toolName: "write", input: { path: "probe1.ts", content: "1" } }), undefined);
  assert.equal(wGuard.handleToolCall({ toolCallId: "p2", toolName: "write", input: { path: "probe2.ts", content: "2" } }), undefined);
  assert.match(
    wGuard.handleToolCall({ toolCallId: "p3", toolName: "write", input: { path: "probe3.ts", content: "3" } })?.reason ?? "",
    /^WATCHDOG\[file-copy\]::/
  );
});

test("hiding write/edit mid-run does not downgrade coder/standard role to reviewer", () => {
  const config = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", editLoopThreshold: 2, repeatedErrorThreshold: 5 });
  const state = createRunState();
  const guard = createGuardController({ getConfig: () => config, getState: () => state, getStats: () => createSessionStats() });

  applyGuardPrompt({ systemPromptOptions: { sections: {}, selectedTools: ["read", "edit", "write", "bash"], hiddenTools: [] } }, config, state);
  guard.handleToolCall({ toolCallId: "c1", toolName: "read", input: { path: "app.ts" } });
  assert.equal(state.detectedRole, "standard");

  applyGuardPrompt({ systemPromptOptions: { sections: {}, selectedTools: ["read", "edit", "write", "bash"], hiddenTools: ["edit", "write"] } }, config, state);
  guard.handleToolCall({ toolCallId: "c2", toolName: "read", input: { path: "other.ts" } });
  assert.equal(state.detectedRole, "standard");

  applyGuardPrompt({ systemPromptOptions: { sections: {}, selectedTools: ["read", "edit", "write", "bash"], hiddenTools: [] } }, config, state);
  guard.handleToolCall({ toolCallId: "e1", toolName: "edit", input: { path: "app.ts", oldText: "a", newText: "b" } });
  guard.handleToolResult({ toolCallId: "e1", content: "not found 1", isError: true });
  guard.handleToolCall({ toolCallId: "e2", toolName: "edit", input: { path: "app.ts", oldText: "c", newText: "d" } });
  guard.handleToolResult({ toolCallId: "e2", content: "not found 2", isError: true });
  assert.match(
    guard.handleToolCall({ toolCallId: "e3", toolName: "edit", input: { path: "app.ts", oldText: "e", newText: "f" } })?.reason ?? "",
    /^WATCHDOG\[edit-loop\]::/
  );
});

test("orchestrator polling, exemptTools safetyCore, depth/fanout, and per-detector exemptions", () => {
  const config = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    repeatThreshold: 2,
    noWriteProgressThreshold: 4,
    maxConsecutiveBlocks: 10,
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      maxDepth: 2,
      fanoutThreshold: 3,
      fanoutWindow: 6,
      pollingMaxRepeats: 6,
      exemptTools: ["custom_steer", "subagent"],
    },
  });
  const state = createRunState();
  let depth = 2;
  const guard = createGuardController({
    getConfig: () => config,
    getState: () => state,
    getStats: () => createSessionStats(),
    getDepth: () => depth,
  });

  // Polling elevated cap
  for (let i = 0; i < 6; i++) {
    assert.equal(guard.handleToolCall({ toolCallId: `poll_${i}`, toolName: "subagent_status", input: { id: "w1" } }), undefined);
    guard.handleToolResult({ toolCallId: `poll_${i}`, content: `running step ${i} of 6 ...` });
  }
  assert.match(
    guard.handleToolCall({ toolCallId: "poll_6", toolName: "subagent_status", input: { id: "w1" } })?.reason ?? "",
    /^WATCHDOG\[repeat\]::/
  );

  // Depth & fanout still enforced as safetyCore even when subagent is in exemptTools
  assert.match(
    guard.handleToolCall({ toolCallId: "d1", toolName: "subagent", input: { task: "analyze" } })?.reason ?? "",
    /^WATCHDOG\[subagent-depth\]::/
  );
  depth = 0;
  assert.match(
    guard.handleToolCall({ toolCallId: "f1", toolName: "subagent", input: { tasks: ["a", "b", "c", "d"] } })?.reason ?? "",
    /^WATCHDOG\[subagent-fanout\]::/
  );

  // Explicit per-detector exemption works
  config.subagents.exemptDetectorsByTool = { subagent: ["subagent-fanout"] };
  assert.equal(
    guard.handleToolCall({ toolCallId: "f2", toolName: "subagent", input: { tasks: ["a", "b", "c", "d"] } }),
    undefined
  );

  // custom_steer bypasses repeat but not arg-size
  for (let i = 0; i < 3; i++) {
    assert.equal(guard.handleToolCall({ toolCallId: `s_${i}`, toolName: "custom_steer", input: { msg: "ok" } }), undefined);
  }
  assert.match(
    guard.handleToolCall({ toolCallId: "s_big", toolName: "custom_steer", input: { msg: "x".repeat(DEFAULT_CONFIG.maxArgBytes + 100) } })?.reason ?? "",
    /^WATCHDOG\[arg-size\]::/
  );
});

test("globalThis singleton election prevents double registration and releases on shutdown", async () => {
  const primary = createMockPi();
  const secondary = createMockPi();
  piWatchdog(primary.api);
  piWatchdog(secondary.api);

  assert.equal(primary.handlers.get("tool_call")?.length, 1);
  assert.equal(secondary.handlers.get("tool_call"), undefined);

  const secNotes: string[] = [];
  await secondary.commands.get("watchdog")!.handler("status", { cwd: "/tmp", ui: { notify: (m: string) => secNotes.push(m) } });
  assert.ok(secNotes[0].includes("secondary instance"));

  await primary.emit("session_shutdown", {}, { cwd: "/tmp" });
  const fresh = createMockPi();
  piWatchdog(fresh.api);
  assert.equal(fresh.handlers.get("tool_call")?.length, 1);
  await fresh.emit("session_shutdown", {}, { cwd: "/tmp" });
});

test("sharedRunFiles: atomic shards, monotonic tripped latch, orphan sweep, lock protection, cancel & traversal guards", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-coord-"));
  const repo = path.join(tmpRoot, "repo");
  const runDir = path.join(tmpRoot, "runs");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  try {
    const s1 = createRunState(1000, "shared-nonce");
    s1.tripped = true;
    s1.totalBlocksInRun = 4;
    s1.turnCount = 5;
    s1.lastTripDetector = "repeat";
    assert.equal(
      formatOneLineTripSummary(s1, 1),
      "[WATCHDOG_SUMMARY v=1 nonce=shared-nonce depth=1 status=tripped blocks=4 turns=5 detector=repeat]"
    );
    writeAtomicRunTripSummary({ runDir, runNonce: "shared-nonce", cwd: repo, workerId: "worker-a" }, s1, 1);

    const s2 = createRunState(1000, "shared-nonce");
    s2.totalBlocksInRun = 1;
    s2.turnCount = 3;
    writeAtomicRunTripSummary({ runDir, runNonce: "shared-nonce", cwd: repo, workerId: "worker-b" }, s2, 1);

    const nonceDir = path.join(runDir, "shared-nonce");
    assert.equal(fs.existsSync(path.join(nonceDir, "summary-worker-a.json")), true);
    assert.equal(fs.existsSync(path.join(nonceDir, "summary-worker-b.json")), true);
    const merged = JSON.parse(fs.readFileSync(path.join(nonceDir, "summary.json"), "utf8"));
    assert.equal(merged.tripped, true);
    assert.equal(merged.lastTripDetector, "repeat");
    assert.equal(merged.totalBlocksInRun, 5);

    // Orphan shard sweep
    fs.writeFileSync(
      path.join(nonceDir, "summary-worker-orphan.json"),
      JSON.stringify({ workerId: "worker-orphan", runNonce: "shared-nonce", depth: 2, tripped: true, lastTripDetector: "subagent-depth", totalBlocksInRun: 3, turnCount: 2, updatedAt: new Date().toISOString() })
    );
    writeAtomicRunTripSummary({ runDir, runNonce: "shared-nonce", cwd: repo, workerId: "worker-c" }, createRunState(1000, "shared-nonce"), 0);
    const swept = JSON.parse(fs.readFileSync(path.join(nonceDir, "summary.json"), "utf8"));
    assert.equal(Object.keys(swept.workers).length, 4);
    assert.equal(swept.totalBlocksInRun, 8);

    // Cancel sentinel & cwd isolation
    assert.equal(isNonceCancelled({ runDir, runNonce: "shared-nonce", cwd: repo }), false);
    writeAtomicCancelSentinel({ runDir, runNonce: "shared-nonce", cwd: repo }, "abort");
    assert.equal(isNonceCancelled({ runDir, runNonce: "shared-nonce", cwd: repo }), true);

    const insideDir = path.join(repo, ".pi", "runs");
    writeAtomicRunTripSummary({ runDir: insideDir, runNonce: "shared-nonce", cwd: repo }, s1, 1);
    assert.equal(fs.existsSync(path.join(insideDir, "shared-nonce", "summary.json")), false);

    // Traversal rejection & summary sanitization
    assert.equal(resolveSafeRunNonceDir(runDir, "../evil"), null);
    assert.equal(resolveSafeRunNonceDir(runDir, "a/b"), null);
    const badState = createRunState(1000, "../evil\nid=fake");
    badState.tripped = true;
    badState.lastTripDetector = "repeat foo\nbar";
    assert.equal(formatOneLineTripSummary(badState, 1).includes("\n"), false);
    assert.match(formatOneLineTripSummary(badState, 1), /nonce=_evil_id_fake/);
    writeAtomicRunTripSummary({ runDir, runNonce: "../evil", cwd: repo }, badState, 1);
    assert.equal(fs.existsSync(path.join(tmpRoot, "evil")), false);

    // Active lock & cwd-ancestor protection during pruneStaleRunDirs
    const lockedOld = path.join(runDir, "locked-old");
    fs.mkdirSync(lockedOld, { recursive: true });
    const oldTs = new Date(Date.now() - 48 * 3600 * 1000);
    fs.writeFileSync(path.join(lockedOld, "summary.json"), "{}");
    fs.utimesSync(path.join(lockedOld, "summary.json"), oldTs, oldTs);
    fs.writeFileSync(path.join(lockedOld, "summary.lock"), "");
    const ancestor = path.join(runDir, "ancestor");
    const nestedCwd = path.join(ancestor, "repo");
    fs.mkdirSync(nestedCwd, { recursive: true });
    fs.utimesSync(ancestor, oldTs, oldTs);
    pruneStaleRunDirs(runDir, nestedCwd, { maxAgeMs: 1000, maxDirs: 0 });
    assert.equal(fs.existsSync(lockedOld), true);
    assert.equal(fs.existsSync(ancestor), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("toggleable role inference, custom hints, aliases, customizable readTools/writeTools, and per-role overrides", () => {
  const cfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      roleOverrides: {
        ...DEFAULT_CONFIG.subagents.roleOverrides,
        "qa-bot": {
          noWriteProgressThreshold: 4,
          exemptTools: ["run_e2e"],
          exemptDetectorsByTool: { custom_probe: ["repeat"] },
        },
      },
    },
  });

  // Exact custom hint match & aliases
  assert.equal(inferAgentRole(cfg, ["read", "write"], [], "QA-BOT"), "qa-bot");
  assert.equal(inferAgentRole(cfg, ["read", "write"], [], "implementor"), "coder");
  assert.equal(inferAgentRole(cfg, ["read", "write"], [], "research-agent"), "researcher");
  assert.equal(inferAgentRole(cfg, ["read", "write"], [], "unknown-custom"), "unknown-custom");

  // Reviewer requires at least one readTools hit (arbitrary tools default to standard)
  assert.equal(inferAgentRole(cfg, ["todo", "calendar"], []), "standard");
  assert.equal(inferAgentRole(cfg, ["read", "grep"], []), "reviewer");

  // inferRoleFromTools: false ignores toolset and falls back to standard
  const noInferCfg = cloneConfig({
    ...cfg,
    subagents: { ...cfg.subagents, inferRoleFromTools: false },
  });
  assert.equal(inferAgentRole(noInferCfg, ["read", "grep"], []), "standard");
  assert.equal(inferAgentRole(noInferCfg, ["subagent"], []), "standard");
  assert.equal(inferAgentRole(noInferCfg, ["read"], [], "implementor"), "coder");

  // Custom readTools / writeTools
  const customToolsCfg = cloneConfig({
    ...cfg,
    subagents: {
      ...cfg.subagents,
      readTools: ["fetch_doc"],
      writeTools: ["patch_doc"],
    },
  });
  assert.equal(inferAgentRole(customToolsCfg, ["fetch_doc"], []), "reviewer");
  assert.equal(inferAgentRole(customToolsCfg, ["patch_doc"], []), "coder");
  assert.equal(inferAgentRole(customToolsCfg, ["read"], []), "standard");

  // Standard fanoutThreshold is 6 (blocks 7); built-in orchestrator preset raises it to 8 (allows 7, blocks 9)
  const stdState = createRunState();
  stdState.roleHint = "standard";
  const stdGuard = createGuardController({
    getConfig: () => cloneConfig({ ...DEFAULT_CONFIG, mode: "on" }),
    getState: () => stdState,
    getStats: () => createSessionStats(),
  });
  assert.match(
    stdGuard.handleToolCall({ toolCallId: "sf_bad", toolName: "subagent", input: { tasks: ["1", "2", "3", "4", "5", "6", "7"] } })?.reason ?? "",
    /^WATCHDOG\[subagent-fanout\]::/
  );

  const orchState = createRunState();
  orchState.roleHint = "orchestrator";
  const orchGuard = createGuardController({
    getConfig: () => cloneConfig({ ...DEFAULT_CONFIG, mode: "on" }),
    getState: () => orchState,
    getStats: () => createSessionStats(),
  });
  assert.equal(
    orchGuard.handleToolCall({ toolCallId: "f_ok", toolName: "subagent", input: { tasks: ["1", "2", "3", "4", "5", "6", "7"] } }),
    undefined
  );
  assert.match(
    orchGuard.handleToolCall({ toolCallId: "f_bad", toolName: "subagent", input: { tasks: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] } })?.reason ?? "",
    /^WATCHDOG\[subagent-fanout\]::/
  );

  // Per-role exemptDetectorsByTool and noWriteProgressThreshold apply for custom role qa-bot
  const qaState = createRunState();
  qaState.roleHint = "qa-bot";
  qaState.knownTools = ["read", "write", "custom_probe"];
  const qaGuard = createGuardController({
    getConfig: () => cfg,
    getState: () => qaState,
    getStats: () => createSessionStats(),
  });
  for (let i = 0; i < 4; i++) {
    assert.equal(qaGuard.handleToolCall({ toolCallId: `cp${i}`, toolName: "custom_probe", input: { k: 1 } }), undefined);
    qaGuard.handleToolResult({ toolCallId: `cp${i}`, content: "same" });
  }
  assert.match(
    qaGuard.handleToolCall({ toolCallId: "r_block", toolName: "read", input: { path: "a.ts" } })?.reason ?? "",
    /^WATCHDOG\[no-progress\]::/
  );

  // Explicit user override can re-enable no-progress on reviewer by clearing exemptDetectors
  const revOverrideCfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      roleOverrides: {
        ...DEFAULT_CONFIG.subagents.roleOverrides,
        reviewer: { noWriteProgressThreshold: 2, exemptDetectors: [] },
      },
    },
  });
  const revState = createRunState();
  revState.roleHint = "reviewer";
  revState.knownTools = ["read", "write"];
  const revGuard = createGuardController({
    getConfig: () => revOverrideCfg,
    getState: () => revState,
    getStats: () => createSessionStats(),
  });
  revGuard.handleToolCall({ toolCallId: "rv1", toolName: "read", input: { path: "1.ts" } });
  revGuard.handleToolCall({ toolCallId: "rv2", toolName: "read", input: { path: "2.ts" } });
  assert.match(
    revGuard.handleToolCall({ toolCallId: "rv3", toolName: "read", input: { path: "3.ts" } })?.reason ?? "",
    /^WATCHDOG\[no-progress\]::/
  );
});

test("custom subagents.writeTools and readTools drive no-progress and output-stall detection", () => {
  const cfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    noWriteProgressThreshold: 3,
    outputStallThreshold: 2,
    repeatThreshold: 10,
    maxConsecutiveBlocks: 10,
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      readTools: ["fetch_doc"],
      writeTools: ["apply_patch"],
      roleBehavior: "standard",
    },
  });
  const state = createRunState();
  state.knownTools = ["fetch_doc", "apply_patch"];
  const guard = createGuardController({
    getConfig: () => cfg,
    getState: () => state,
    getStats: () => createSessionStats(),
  });

  // Read-only calls increment callsSinceLastWrite and hit no-progress at 3
  for (let i = 0; i < 3; i++) {
    assert.equal(
      guard.handleToolCall({ toolCallId: `fd_${i}`, toolName: "fetch_doc", input: { id: i } }),
      undefined
    );
    guard.handleToolResult({ toolCallId: `fd_${i}`, content: `doc-${i}` });
  }
  assert.equal(state.callsSinceLastWrite, 3);
  assert.match(
    guard.handleToolCall({ toolCallId: "fd_blocked", toolName: "fetch_doc", input: { id: 99 } })?.reason ?? "",
    /^WATCHDOG\[no-progress\]::/
  );

  // Custom write tool is never blocked by no-progress and resets counter on success
  assert.equal(
    guard.handleToolCall({ toolCallId: "ap_1", toolName: "apply_patch", input: { path: "a.ts" } }),
    undefined
  );
  guard.handleToolResult({ toolCallId: "ap_1", content: "patched" });
  assert.equal(state.callsSinceLastWrite, 0);

  // Custom read tool with identical outputs triggers output-stall
  const stallBody = "SAME CONTENT STALL ".repeat(6);
  for (let i = 0; i < 2; i++) {
    assert.equal(
      guard.handleToolCall({ toolCallId: `st_${i}`, toolName: "fetch_doc", input: { id: 100 + i } }),
      undefined
    );
    guard.handleToolResult({ toolCallId: `st_${i}`, content: stallBody });
  }
  assert.match(
    guard.handleToolCall({ toolCallId: "st_block", toolName: "fetch_doc", input: { id: 200 } })?.reason ?? "",
    /^WATCHDOG\[output-stall\]::/
  );

  // Custom write tool participates in edit-loop and repeated-error bash chains
  const elCfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    editLoopThreshold: 2,
    repeatedErrorThreshold: 10,
    maxConsecutiveBlocks: 10,
    subagents: { ...DEFAULT_CONFIG.subagents, writeTools: ["apply_patch"], roleBehavior: "standard" },
  });
  const elState = createRunState();
  const elGuard = createGuardController({
    getConfig: () => elCfg,
    getState: () => elState,
    getStats: () => createSessionStats(),
  });
  elGuard.handleToolCall({ toolCallId: "p1", toolName: "apply_patch", input: { path: "x.ts" } });
  elGuard.handleToolResult({ toolCallId: "p1", content: "fail 1", isError: true });
  elGuard.handleToolCall({ toolCallId: "p2", toolName: "apply_patch", input: { path: "x.ts" } });
  elGuard.handleToolResult({ toolCallId: "p2", content: "fail 2", isError: true });
  assert.match(
    elGuard.handleToolCall({ toolCallId: "p3", toolName: "apply_patch", input: { path: "x.ts" } })?.reason ?? "",
    /^WATCHDOG\[edit-loop\]::/
  );

  const reCfg = cloneConfig({ ...elCfg, repeatedErrorThreshold: 2 });
  const reState = createRunState();
  const reGuard = createGuardController({
    getConfig: () => reCfg,
    getState: () => reState,
    getStats: () => createSessionStats(),
  });
  reGuard.handleToolCall({ toolCallId: "b1", toolName: "bash", input: { command: "npm test" } });
  reGuard.handleToolResult({ toolCallId: "b1", content: "AssertionError", isError: true });
  reGuard.handleToolCall({ toolCallId: "ap2", toolName: "apply_patch", input: { path: "y.ts" } });
  reGuard.handleToolResult({ toolCallId: "ap2", content: "patched", isError: false });
  reGuard.handleToolCall({ toolCallId: "b2", toolName: "bash", input: { command: "npm test" } });
  reGuard.handleToolResult({ toolCallId: "b2", content: "AssertionError", isError: true });
  assert.match(
    reGuard.handleToolCall({ toolCallId: "ap3", toolName: "apply_patch", input: { path: "y.ts" } })?.reason ?? "",
    /^WATCHDOG\[repeated-error\]::/
  );
});

test("writeAtomicRunTripSummary preserves tripped detector when merging stale non-tripped worker shard", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-shard-"));
  const repo = path.join(tmpRoot, "repo");
  const runDir = path.join(tmpRoot, "runs");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  try {
    const sTripped = createRunState(1000, "mono-nonce");
    sTripped.tripped = true;
    sTripped.totalBlocksInRun = 2;
    sTripped.lastTripDetector = "repeat";
    writeAtomicRunTripSummary({ runDir, runNonce: "mono-nonce", cwd: repo, workerId: "w1" }, sTripped, 1);

    const sOk = createRunState(1000, "mono-nonce");
    sOk.tripped = false;
    sOk.totalBlocksInRun = 1;
    writeAtomicRunTripSummary({ runDir, runNonce: "mono-nonce", cwd: repo, workerId: "w1" }, sOk, 1);

    const merged = JSON.parse(fs.readFileSync(path.join(runDir, "mono-nonce", "summary.json"), "utf8"));
    assert.equal(merged.workers.w1.tripped, true);
    assert.equal(merged.workers.w1.lastTripDetector, "repeat");
    assert.ok(merged.workers.w1.summaryLine.includes("status=tripped"));

    // Orphan tripped sibling shard propagates lastTripDetector and summaryLine even when prev & current are non-tripped
    const runNonce2 = "sibling-trip-nonce";
    const nonceDir2 = path.join(runDir, runNonce2);
    fs.mkdirSync(nonceDir2, { recursive: true });
    fs.writeFileSync(
      path.join(nonceDir2, "summary-worker-tripped.json"),
      JSON.stringify({
        workerId: "worker-tripped",
        runNonce: runNonce2,
        depth: 1,
        tripped: true,
        totalBlocksInRun: 3,
        turnCount: 4,
        lastTripDetector: "edit-loop",
        summaryLine: "[WATCHDOG_SUMMARY v=1 nonce=sibling-trip-nonce depth=1 status=tripped blocks=3 turns=4 detector=edit-loop]",
        updatedAt: new Date().toISOString(),
      })
    );
    writeAtomicRunTripSummary({ runDir, runNonce: runNonce2, cwd: repo, workerId: "worker-ok" }, createRunState(1000, runNonce2), 0);
    const merged2 = JSON.parse(fs.readFileSync(path.join(nonceDir2, "summary.json"), "utf8"));
    assert.equal(merged2.tripped, true);
    assert.equal(merged2.turnCount, 4);
    assert.equal(merged2.lastTripDetector, "edit-loop");
    assert.ok(merged2.summaryLine.includes("status=tripped"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("in-flight subagent fanout is not double-counted and polling stops early on repeated identical errors", () => {
  const cfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    repeatThreshold: 3,
    repeatedErrorThreshold: 0,
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      fanoutThreshold: 6,
      fanoutWindow: 12,
      pollingMaxRepeats: 20,
      roleBehavior: "standard",
    },
  });
  const state = createRunState();
  const guard = createGuardController({
    getConfig: () => cfg,
    getState: () => state,
    getStats: () => createSessionStats(),
  });

  // 6 back-to-back spawns in the same turn (no tool_result yet) must all succeed; 7th blocks
  for (let i = 1; i <= 6; i++) {
    assert.equal(
      guard.handleToolCall({ toolCallId: `sp_${i}`, toolName: "subagent", input: { task: `t${i}` } }),
      undefined
    );
  }
  assert.match(
    guard.handleToolCall({ toolCallId: "sp_7", toolName: "subagent", input: { task: "t7" } })?.reason ?? "",
    /^WATCHDOG\[subagent-fanout\]::/
  );

  // Polling tool repeating the exact same error stops at repeatThreshold (3), not pollingMaxRepeats (20)
  const pState = createRunState();
  const pGuard = createGuardController({
    getConfig: () => cfg,
    getState: () => pState,
    getStats: () => createSessionStats(),
  });
  for (let i = 0; i < 3; i++) {
    assert.equal(
      pGuard.handleToolCall({ toolCallId: `pe_${i}`, toolName: "subagent_status", input: { id: "run-9" } }),
      undefined
    );
    pGuard.handleToolResult({ toolCallId: `pe_${i}`, content: "503 unavailable", isError: true });
  }
  assert.match(
    pGuard.handleToolCall({ toolCallId: "pe_3", toolName: "subagent_status", input: { id: "run-9" } })?.reason ?? "",
    /^WATCHDOG\[repeat\]::/
  );
});

test("worker alias with write+bash stays coder, exact coder matches override, and invalid PI_WATCHDOG_MODE warns only once on session_start", () => {
  assert.equal(inferAgentRole(DEFAULT_CONFIG, ["write", "bash"], [], "worker"), "coder");
  assert.equal(inferAgentRole(DEFAULT_CONFIG, ["write"], [], "worker"), "write-only");
  assert.equal(inferAgentRole(DEFAULT_CONFIG, ["write"], [], "coder"), "coder");

  const prevMode = process.env.PI_WATCHDOG_MODE;
  const handlers = new Map<string, (...args: any[]) => any>();
  const notifications: string[] = [];
  const api: ExtensionAPI = {
    on(event: string, handler: any) {
      handlers.set(event, handler);
    },
    registerCommand() {},
  };
  const ctx: ExtensionContext = {
    cwd: os.tmpdir(),
    ui: { notify: (msg) => notifications.push(msg) },
  };
  try {
    process.env.PI_WATCHDOG_MODE = "bogus-mode";
    piWatchdog(api, { skipSingletonElection: true });
    handlers.get("session_start")?.({}, ctx);
    const invalidModeWarnings = notifications.filter((m) => m.includes("Ignored invalid PI_WATCHDOG_MODE"));
    assert.equal(invalidModeWarnings.length, 1);
  } finally {
    if (prevMode === undefined) delete process.env.PI_WATCHDOG_MODE;
    else process.env.PI_WATCHDOG_MODE = prevMode;
    handlers.get("session_shutdown")?.({}, ctx);
  }
});




