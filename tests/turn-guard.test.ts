import assert from "node:assert/strict";
import test from "node:test";
import { cloneConfig, DEFAULT_CONFIG } from "../src/defaults.ts";
import { createRunState } from "../src/state.ts";
import { createTurnGuard } from "../src/turn-guard.ts";
import type { ExtensionContext } from "../src/types.ts";

function makeCtx(overrides: Partial<ExtensionContext> = {}): ExtensionContext {
  return {
    ui: { notify: () => {} },
    ...overrides,
  };
}

test("default config imposes no turn, elapsed-time, or compaction-thrash caps on long-running runs", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const state = createRunState(0);
  const notes: string[] = [];
  const turnGuard = createTurnGuard({ now: () => 10_000_000 });
  const ctx = makeCtx({ ui: { notify: (m) => notes.push(m) } });

  for (let i = 0; i < 60; i++) {
    turnGuard.handleTurnEnd(
      { toolResults: [{ id: `t${i}` }], message: { content: [{ type: "text", text: `step ${i}` }] } },
      ctx,
      state,
      cfg
    );
  }
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg);
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg);
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg);
  assert.equal(notes.length, 0);
  assert.equal(state.tripped, false);
});

test("reasoning-loop (native + XML), empty-turn streak, and missing event.message diagnostic notice", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", reasoningLoopThreshold: 3, emptyTurnThreshold: 3 });
  const notes: string[] = [];
  const ctx = makeCtx({ ui: { notify: (m) => notes.push(m) } });

  const s1 = createRunState();
  const g1 = createTurnGuard();
  const thought = "I should carefully verify the exact same hypothesis again before taking any real action in the repo.";
  for (let i = 0; i < 3; i++) {
    g1.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>\nWorking.` } }, ctx, s1, cfg);
  }
  assert.equal(s1.tripped, true);
  assert.equal(s1.lastTripDetector, "reasoning-loop");

  const s2 = createRunState();
  const g2 = createTurnGuard();
  g2.handleTurnEnd({ message: { content: "" } }, ctx, s2, cfg);
  g2.handleTurnEnd({ message: { content: "" } }, ctx, s2, cfg);
  g2.handleTurnEnd({ message: { content: "ok" }, toolResults: [{ id: "t" }] }, ctx, s2, cfg);
  assert.equal(s2.emptyTurnStreak, 0);
  for (let i = 0; i < 3; i++) {
    g2.handleTurnEnd({ message: { content: "same reply" } }, ctx, s2, cfg);
  }
  assert.equal(s2.lastTripDetector, "empty-turn");

  const s3 = createRunState();
  const g3 = createTurnGuard();
  for (let i = 0; i < 4; i++) g3.handleTurnEnd({}, ctx, s3, cfg);
  assert.ok(notes.some((n) => n.includes("omitted event.message")));
});

test("compaction-thrash, before+after dedup, manual reset, and stale latch cleanup across turns", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", compactionThrashThreshold: 2 });
  const state = createRunState(0);
  const turnGuard = createTurnGuard({ now: () => 500 });
  const ctx = makeCtx();

  // before + after count as ONE compaction
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg, "before");
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg, "after");
  assert.equal(state.compactionsSinceWrite, 1);
  assert.equal(state.promptReinjectPending, true);

  // manual compaction resets streaks cleanly
  state.emptyTurnStreak = 2;
  turnGuard.handleCompact({ reason: "manual" }, ctx, state, cfg, "after");
  assert.equal(state.emptyTurnStreak, 0);

  // second auto compaction trips thrash
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg);
  assert.equal(state.tripped, true);
  assert.equal(state.lastTripDetector, "compaction-thrash");

  // unmatched before_compact clears at turn_end so subsequent after_compact still counts
  const s2 = createRunState(0);
  const g2 = createTurnGuard({ now: () => 500 });
  g2.handleCompact({ reason: "auto" }, ctx, s2, cfg, "before");
  assert.equal(s2.compactionsSinceWrite, 1);
  g2.handleTurnEnd({ toolResults: [] }, ctx, s2, cfg);
  g2.handleCompact({ reason: "auto" }, ctx, s2, cfg, "after");
  assert.equal(s2.compactionsSinceWrite, 2);
  assert.equal(s2.tripped, true);

  // stale pendingStacksByCallId entries clear on turn_end
  s2.pendingStacksByCallId?.set("old", [{ toolCallId: "old", tool: "read", argsKey: "k", pending: true, turnIndex: s2.turnCount, timestamp: 1 }]);
  g2.handleTurnEnd({ toolResults: [] }, ctx, s2, cfg);
  assert.equal(s2.pendingStacksByCallId?.get("old")?.[0].pending, false);
});

test("handleMessageUpdate catches prose, 24k-boundary, and periodic structured loops while exempting varied code/data", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", streamLoopThreshold: 4 });
  const piCtx = () => {
    let aborted = false;
    return { ctx: makeCtx({ abort: () => { aborted = true; } }), wasAborted: () => aborted };
  };

  // Prose delta loop
  const g1 = createTurnGuard();
  const s1 = createRunState();
  const c1 = piCtx();
  const prose = "Wait, let me reconsider that same constraint carefully before writing code. ";
  for (let i = 0; i < 4; i++) {
    g1.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: prose } }, c1.ctx, s1, cfg);
  }
  assert.equal(c1.wasAborted(), true);

  // Legitimate code/JSON variety past 24k chars must NOT abort
  const g2 = createTurnGuard();
  const s2 = createRunState();
  const c2 = piCtx();
  g2.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: "```json\n" } }, c2.ctx, s2, cfg);
  for (let i = 0; i < 450; i++) {
    g2.handleMessageUpdate(
      { assistantMessageEvent: { type: "text_delta", delta: `{"id":${i},"name":"record_number_${i}","active":true},\n` } },
      c2.ctx,
      s2,
      cfg
    );
  }
  g2.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: "```\n" } }, c2.ctx, s2, cfg);
  assert.equal(c2.wasAborted(), false);

  // Periodic structured JSON loop MUST abort
  const g3 = createTurnGuard();
  const s3 = createRunState();
  const c3 = piCtx();
  const jsonLine = '{"status":"retrying","detail":"waiting for the same upstream lock again"}\n';
  for (let i = 0; i < 5; i++) {
    g3.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: jsonLine } }, c3.ctx, s3, cfg);
  }
  assert.equal(c3.wasAborted(), true);
});

test("turn guard recovers from synchronous ctx.abort throw and resets stream trip on message_start", () => {
  const cfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    streamLoopThreshold: 3,
  });
  const turnGuard = createTurnGuard();
  const state = createRunState(0);
  const throwCtx = makeCtx({
    abort: () => { throw new Error("abort failed"); },
  });

  const clause = "I am repeating the exact same sentence while stuck inside a runaway stream. ";
  for (let i = 0; i < 4; i++) {
    turnGuard.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: clause } }, throwCtx, state, cfg);
  }
  assert.equal(state.lastTripDetector, "stream-loop");

  // message_start clears streamTrippedThisMessage
  turnGuard.handleMessageStart();
  const sNext = createRunState();
  const res = turnGuard.handleMessageUpdate(
    { assistantMessageEvent: { type: "text_delta", delta: clause.repeat(4) } },
    throwCtx,
    sNext,
    cfg
  );
  assert.equal(res.triggered, true);
});

test("disableDetectors suppresses stream-loop, reasoning-loop, empty-turn, and compaction-thrash", () => {
  const cfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    streamLoopThreshold: 2,
    reasoningLoopThreshold: 2,
    emptyTurnThreshold: 2,
    compactionThrashThreshold: 1,
    disableDetectors: ["stream-loop", "reasoning-loop", "empty-turn", "compaction-thrash"],
  });
  const state = createRunState();
  const turnGuard = createTurnGuard();
  const notes: string[] = [];
  let aborted = false;
  const ctx = makeCtx({ ui: { notify: (m) => notes.push(m) }, abort: () => { aborted = true; } });

  const clause = "I am repeating the exact same sentence while stuck inside a runaway stream. ";
  turnGuard.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: clause.repeat(4) } }, ctx, state, cfg);
  assert.equal(aborted, false);

  const thought = "I should carefully verify the exact same hypothesis again before taking any real action in the repo.";
  for (let i = 0; i < 3; i++) {
    turnGuard.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, state, cfg);
  }
  turnGuard.handleCompact({ reason: "auto" }, ctx, state, cfg);

  assert.equal(state.tripped, false);
  assert.equal(notes.length, 0);
});

test("warn mode queues in-band warnings without aborting or tripping, and roleOverrides govern compaction-thrash and elapsed warnings", () => {
  const warnCfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "warn",
    streamLoopThreshold: 3,
    reasoningLoopThreshold: 2,
    emptyTurnThreshold: 2,
    compactionThrashThreshold: 1,
  });
  const s = createRunState(0);
  const actions: string[] = [];
  let aborted = false;
  const g = createTurnGuard({
    now: () => 1000,
    onStreamTrip: (info) => actions.push(info.action),
  });
  const ctx = makeCtx({ abort: () => { aborted = true; } });

  const clause = "I am repeating the exact same sentence while stuck inside a runaway stream. ";
  g.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: clause.repeat(4) } }, ctx, s, warnCfg);
  assert.equal(aborted, false);
  assert.equal(s.tripped, false);
  assert.deepEqual(actions, ["warn"]);
  assert.ok(s.pendingInBandWarnings.some((w) => w.includes("WATCHDOG[stream-loop]")));

  const thought = "I should carefully verify the exact same hypothesis again before taking any real action in the repo.";
  g.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, s, warnCfg);
  g.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, s, warnCfg);
  assert.equal(s.tripped, false);
  assert.ok(s.pendingInBandWarnings.some((w) => w.includes("WATCHDOG[reasoning-loop]")));

  g.handleCompact({ reason: "auto" }, ctx, s, warnCfg);
  assert.equal(s.tripped, false);
  assert.ok(s.pendingInBandWarnings.some((w) => w.includes("WATCHDOG[compaction-thrash]")));

  // Built-in roleOverrides: coder trips compaction-thrash at 5, reviewer never trips
  const roleCfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const coderState = createRunState(0);
  coderState.roleHint = "coder";
  const coderGuard = createTurnGuard({ now: () => 1_900_000 });
  for (let i = 0; i < 4; i++) coderGuard.handleCompact({ reason: "auto" }, ctx, coderState, roleCfg);
  assert.equal(coderState.tripped, false);
  coderGuard.handleCompact({ reason: "auto" }, ctx, coderState, roleCfg);
  assert.equal(coderState.tripped, true);
  assert.equal(coderState.lastTripDetector, "compaction-thrash");

  coderGuard.handleTurnEnd({ toolResults: [{ id: "ok" }] }, ctx, coderState, roleCfg);
  assert.equal(coderState.warnedTime, true);

  const reviewerState = createRunState(0);
  reviewerState.roleHint = "reviewer";
  const reviewerGuard = createTurnGuard({ now: () => 1_900_000 });
  for (let i = 0; i < 10; i++) reviewerGuard.handleCompact({ reason: "auto" }, ctx, reviewerState, roleCfg);
  assert.equal(reviewerState.tripped, false);
});

test("onTurnEvent reports reasoning-loop, empty-turn, and compaction-thrash for observe, warn, and terminate", () => {
  const thought = "I should carefully verify the exact same hypothesis again before taking any real action in the repo.";
  const ctx = makeCtx();

  for (const [mode, expectedAction] of [
    ["observe", "observe"],
    ["warn", "warn"],
    ["on", "terminate"],
  ] as const) {
    const cfg = cloneConfig({
      ...DEFAULT_CONFIG,
      mode,
      reasoningLoopThreshold: 2,
      emptyTurnThreshold: 2,
      compactionThrashThreshold: 1,
    });
    const events: Array<{ detector: string; action: string }> = [];
    const s1 = createRunState(0);
    const g1 = createTurnGuard({ onTurnEvent: (info) => events.push({ detector: info.detector, action: info.action }) });
    g1.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, s1, cfg);
    g1.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, s1, cfg);

    const s2 = createRunState(0);
    const g2 = createTurnGuard({ onTurnEvent: (info) => events.push({ detector: info.detector, action: info.action }) });
    g2.handleTurnEnd({ message: { content: "same reply" } }, ctx, s2, cfg);
    g2.handleTurnEnd({ message: { content: "same reply" } }, ctx, s2, cfg);

    const s3 = createRunState(0);
    const g3 = createTurnGuard({ onTurnEvent: (info) => events.push({ detector: info.detector, action: info.action }) });
    g3.handleCompact({ reason: "auto" }, ctx, s3, cfg);

    assert.deepEqual(events, [
      { detector: "reasoning-loop", action: expectedAction },
      { detector: "empty-turn", action: expectedAction },
      { detector: "compaction-thrash", action: expectedAction },
    ]);
  }
});

test("single-line inline triple-backtick snippet does not flip inCodeFence for subsequent prose", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", streamLoopThreshold: 3 });
  const state = createRunState(0);
  const guard = createTurnGuard();
  let aborted = false;
  const ctx = { abort: () => { aborted = true; } };

  const line = "This exact repeated prose sentence should still trigger the loop guard cleanly.\n";
  const res = guard.handleMessageUpdate(
    {
      assistantMessageEvent: {
        type: "text_delta",
        delta: "Use ```inline snippet``` here.\n" + line.repeat(3),
      },
    },
    ctx,
    state,
    cfg
  );
  assert.equal(res.triggered, true);
  assert.equal(aborted, true);
});

test("disableNotifications silences turn-guard and stream-loop notices while keeping aborts and in-band warnings", () => {
  const notes: string[] = [];
  let aborted = false;
  const ctx = {
    abort: () => { aborted = true; },
    ui: { notify: (msg: string) => notes.push(msg) },
  };

  // on mode: stream-loop still aborts without ui.notify
  const onCfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "on",
    disableNotifications: true,
    streamLoopThreshold: 3,
    maxTurnsWarn: 1,
    maxElapsedMsWarn: 100,
  });
  let clock = 0;
  const sOn = createRunState(0);
  const gOn = createTurnGuard({ now: () => clock });
  const line = "This exact repeated prose sentence should still trigger the loop guard cleanly.\n";
  gOn.handleMessageUpdate(
    { assistantMessageEvent: { type: "text_delta", delta: line.repeat(3) } },
    ctx,
    sOn,
    onCfg
  );
  assert.equal(aborted, true);
  assert.equal(notes.length, 0);

  // turn-warn / time-warn / missing event.message notice silenced in on mode
  clock = 500;
  for (let i = 0; i < 3; i++) {
    gOn.handleTurnEnd({}, ctx, sOn, onCfg);
  }
  assert.equal(notes.length, 0);

  // warn mode: reasoning-loop still queues in-band warning without ui.notify
  const warnCfg = cloneConfig({
    ...DEFAULT_CONFIG,
    mode: "warn",
    disableNotifications: true,
    reasoningLoopThreshold: 2,
  });
  const sWarn = createRunState(0);
  const gWarn = createTurnGuard();
  const thought = "I should carefully verify the exact same hypothesis again before taking any real action in the repo.";
  gWarn.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, sWarn, warnCfg);
  gWarn.handleTurnEnd({ message: { content: `<thinking>${thought}</thinking>` } }, ctx, sWarn, warnCfg);
  assert.equal(notes.length, 0);
  assert.ok(sWarn.pendingInBandWarnings.some((w) => w.includes("WATCHDOG[reasoning-loop]")));
});



