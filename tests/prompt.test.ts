import assert from "node:assert/strict";
import test from "node:test";
import { cloneConfig, DEFAULT_CONFIG } from "../src/defaults.ts";
import {
  applyGuardPrompt,
  GUARD_DIGEST_SECTION_ID,
  GUARD_PROMPT_SECTION_ID,
  GUARD_WARNINGS_SECTION_ID,
} from "../src/prompt.ts";
import { createRunState } from "../src/state.ts";

test("applyGuardPrompt injects concise steady-state section and removes it when disabled or no loop-prone tools", () => {
  const cfgOn = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const event = {
    systemPromptOptions: {
      sections: [{ header: "base", content: "base content" }],
      selectedTools: ["read", "bash"],
    },
  };
  assert.equal(applyGuardPrompt(event, cfgOn), undefined);
  assert.ok(event.systemPromptOptions.sections.some((s) => s.header === GUARD_PROMPT_SECTION_ID));

  applyGuardPrompt(event, { ...cfgOn, disablePrompt: true });
  assert.equal(event.systemPromptOptions.sections.some((s) => s.header === GUARD_PROMPT_SECTION_ID), false);

  event.systemPromptOptions.selectedTools = ["todo"];
  applyGuardPrompt(event, cfgOn);
  assert.equal(event.systemPromptOptions.sections.some((s) => s.header === GUARD_PROMPT_SECTION_ID), false);
});

test("applyGuardPrompt falls back cleanly to appendSystemPrompt when sections is absent", () => {
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const event: { systemPromptOptions: { appendSystemPrompt?: string; selectedTools?: string[] } } = {
    systemPromptOptions: {
      appendSystemPrompt: "Existing rules.",
      selectedTools: ["read", "write"],
    },
  };
  applyGuardPrompt(event, cfg);
  assert.ok(event.systemPromptOptions.appendSystemPrompt?.includes(`<${GUARD_PROMPT_SECTION_ID}>`));

  // Idempotent on second call
  const once = event.systemPromptOptions.appendSystemPrompt;
  applyGuardPrompt(event, cfg);
  assert.equal(event.systemPromptOptions.appendSystemPrompt, once);

  applyGuardPrompt(event, { ...cfg, mode: "off" });
  assert.equal(event.systemPromptOptions.appendSystemPrompt?.includes(`<${GUARD_PROMPT_SECTION_ID}>`), false);
});

test("post-compaction digest injects once when pending and preserves flag while mode is off", () => {
  const state = createRunState();
  state.promptReinjectPending = true;
  state.totalBlocksInRun = 2;
  state.lastTripDetector = "repeat";
  state.editFailuresByPath.set("src/app.ts", 2);
  state.writeHistoryByPath.set("src/util.ts", [{ contentHash: "abc", timestamp: 1 }]);
  state.blockedCalls.push({ toolCallId: "b1", tool: "read", argsKey: "k1", timestamp: 1, blocked: true });

  const event = {
    systemPromptOptions: { sections: {} as Record<string, string>, selectedTools: ["read", "edit"] },
  };

  // Mode off keeps promptReinjectPending intact
  applyGuardPrompt(event, { mode: "off", disablePrompt: false }, state);
  assert.equal(state.promptReinjectPending, true);
  assert.equal(event.systemPromptOptions.sections[GUARD_DIGEST_SECTION_ID], undefined);

  // Mode on injects digest once and clears flag
  applyGuardPrompt(event, { mode: "on", disablePrompt: false }, state);
  assert.equal(state.promptReinjectPending, false);
  const digest: string | undefined = (event.systemPromptOptions.sections as Record<string, string | undefined>)[GUARD_DIGEST_SECTION_ID];
  assert.ok(digest && digest.includes("src/app.ts") && digest.includes("src/util.ts") && digest.includes("repeat"));

  // Next turn clears digest section
  applyGuardPrompt(event, { mode: "on", disablePrompt: false }, state);
  assert.equal(event.systemPromptOptions.sections[GUARD_DIGEST_SECTION_ID], undefined);
});

test("watchdog-warnings injects once, drains queue, works even when disablePrompt is true, and falls back to appendSystemPrompt", () => {
  const state = createRunState();
  state.pendingInBandWarnings.push("WATCHDOG[repeat]:: Change approach.");

  const sectionsEvent = {
    systemPromptOptions: { sections: {} as Record<string, string>, selectedTools: ["read"] },
  };
  // Mode off keeps queued warnings intact
  applyGuardPrompt(sectionsEvent, { mode: "off", disablePrompt: true }, state);
  assert.equal(state.pendingInBandWarnings.length, 1);
  assert.equal(sectionsEvent.systemPromptOptions.sections[GUARD_WARNINGS_SECTION_ID], undefined);

  // Warn mode delivers nudges even when static disablePrompt is true, then drains
  const sec = sectionsEvent.systemPromptOptions.sections as Record<string, string | undefined>;
  applyGuardPrompt(sectionsEvent, { mode: "warn", disablePrompt: true }, state);
  assert.equal(sec[GUARD_PROMPT_SECTION_ID], undefined);
  assert.ok(sec[GUARD_WARNINGS_SECTION_ID]?.includes("WATCHDOG[repeat]"));
  assert.equal(state.pendingInBandWarnings.length, 0);

  // Next turn strips watchdog-warnings
  applyGuardPrompt(sectionsEvent, { mode: "warn", disablePrompt: true }, state);
  assert.equal(sec[GUARD_WARNINGS_SECTION_ID], undefined);

  // Fallback appendSystemPrompt path
  state.pendingInBandWarnings.push("WATCHDOG[root-search]:: Stay inside cwd.");
  const fbEvent: { systemPromptOptions: { appendSystemPrompt?: string; selectedTools?: string[] } } = {
    systemPromptOptions: { appendSystemPrompt: "Base prompt.", selectedTools: ["bash"] },
  };
  applyGuardPrompt(fbEvent, { mode: "warn", disablePrompt: false }, state);
  assert.ok(fbEvent.systemPromptOptions.appendSystemPrompt?.includes(`<${GUARD_WARNINGS_SECTION_ID}>`));
  applyGuardPrompt(fbEvent, { mode: "warn", disablePrompt: false }, state);
  assert.equal(fbEvent.systemPromptOptions.appendSystemPrompt?.includes(`<${GUARD_WARNINGS_SECTION_ID}>`), false);
});
