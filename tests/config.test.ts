import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, loadConfigSnapshot, readSubagentRuntimeEnv } from "../src/config.ts";
import { cloneConfig, DEFAULT_CONFIG, mergeConfig, resolveEffectiveConfig } from "../src/defaults.ts";

function withTempDirs(fn: (dirs: { root: string; homeDir: string; cwd: string }) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-watchdog-cfg-"));
  const homeDir = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  try {
    fn({ root, homeDir, cwd });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("defaults reflect everyday posture with long-running role overrides and auditLog off", () => {
  withTempDirs(({ homeDir, cwd }) => {
    const cfg = loadConfig({ cwd, homeDir, env: {} });
    assert.equal(cfg.mode, "observe");
    assert.equal(cfg.disablePrompt, false);
    assert.equal(cfg.disableStartupWarning, false);
    assert.equal(cfg.maxConsecutiveBlocks, 5);
    assert.equal(cfg.maxWindowCalls, 40);
    assert.equal(cfg.repeatMaxChangingOutput, 15);
    assert.equal(cfg.frequencyThreshold, 10);
    assert.equal(cfg.frequencyWindow, 20);
    assert.equal(cfg.repeatedErrorThreshold, 3);
    assert.equal(cfg.editLoopThreshold, 3);
    assert.equal(cfg.fileCopyThreshold, 0);
    assert.equal(cfg.noWriteProgressThreshold, 50);
    assert.equal(cfg.readOffsetMaxFactor, 8);
    assert.equal(cfg.readStaleRereadThreshold, 4);
    assert.equal(cfg.paginationToolCap, 100);
    assert.equal(cfg.streamLoopThreshold, 5);
    assert.equal(cfg.maxArgBytes, 512 * 1024);
    assert.equal(cfg.subagents.pollingMaxRepeats, 20);
    assert.equal(cfg.subagents.fanoutThreshold, 6);
    assert.equal(cfg.subagents.inferRoleFromTools, true);
    assert.deepEqual(cfg.subagents.readTools, ["read", "grep", "find", "ls"]);
    assert.deepEqual(cfg.subagents.writeTools, ["write", "edit"]);
    assert.deepEqual(cfg.subagents.roleOverrides.standard, {});
    assert.deepEqual(cfg.disableDetectors, []);
    assert.equal(cfg.maxTurnsWarn, 0);
    assert.equal(cfg.maxElapsedMsWarn, 0);
    assert.equal(cfg.maxTotalBlocks, 0);
    assert.equal(cfg.compactionThrashThreshold, 0);
    assert.equal(cfg.auditLog, null);
  });
});

test("precedence, env overrides, malformed fallback, and raw config hashes work", () => {
  withTempDirs(({ homeDir, cwd }) => {
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "watchdog.json"),
      JSON.stringify({ mode: "on", repeatThreshold: 4, maxTurnsWarn: 20, auditLog: true })
    );
    fs.writeFileSync(
      path.join(cwd, ".pi", "watchdog.json"),
      JSON.stringify({ repeatThreshold: 5, bashLoopAction: "block" })
    );

    const expectedLog = path.join(homeDir, ".pi", "agent", "logs", "watchdog-audit.jsonl");
    assert.equal(loadConfig({ cwd, homeDir, env: {} }).auditLog, expectedLog);

    const cfg = loadConfig({
      cwd,
      homeDir,
      env: {
        PI_WATCHDOG_MODE: "observe",
        PI_WATCHDOG_DISABLE_PROMPT: "1",
        PI_WATCHDOG_LOG: "true",
      },
    });
    assert.equal(cfg.mode, "observe");
    assert.equal(cfg.repeatThreshold, 5);
    assert.equal(cfg.maxTurnsWarn, 20);
    assert.equal(cfg.bashLoopAction, "block");
    assert.equal(cfg.disablePrompt, true);
    assert.equal(cfg.auditLog, expectedLog);

    fs.writeFileSync(path.join(cwd, ".pi", "watchdog.json"), "{ bad json");
    const warnings: string[] = [];
    const snap = loadConfigSnapshot({ cwd, homeDir, env: {}, onWarning: (m) => warnings.push(m) });
    assert.equal(snap.config.mode, "on");
    assert.equal(warnings.length, 1);
    assert.ok(snap.globalConfigHash?.length === 64);
    assert.ok(snap.projectConfigHash?.length === 64);
  });
});

test("subagent runtime env handles overrides, protocol mismatch, and nonce sanitization", () => {
  withTempDirs(({ homeDir, cwd }) => {
    fs.writeFileSync(
      path.join(cwd, ".pi", "watchdog.json"),
      JSON.stringify({
        subagents: {
          maxDepth: 4,
          exemptTools: ["custom_steer"],
          roleOverrides: { reviewer: { exemptDetectors: ["no-progress", "output-stall"] } },
        },
      })
    );

    const warnings: string[] = [];
    const snap = loadConfigSnapshot({
      cwd,
      homeDir,
      env: {
        PI_SUBAGENT_DEPTH: "2",
        PI_SUBAGENT_MAX_DEPTH: "5",
        PI_WATCHDOG_BUDGET_TURNS: "6",
      },
      onWarning: (w) => warnings.push(w),
    });
    assert.equal(warnings.length, 0);
    assert.equal(snap.config.subagents.maxDepth, 5);
    assert.equal(snap.config.maxTurnsWarn, 6);
    assert.deepEqual(snap.config.subagents.exemptTools, ["custom_steer"]);
    assert.deepEqual(snap.config.subagents.roleOverrides.reviewer.exemptDetectors, ["no-progress", "output-stall"]);

    const protoWarnings: string[] = [];
    const envInfo = readSubagentRuntimeEnv(
      {
        PI_WATCHDOG_PROTOCOL_VERSION: "99",
        PI_WATCHDOG_DEPTH: "1",
        PI_SUBAGENT_ROLE: "reviewer",
        PI_WATCHDOG_RUN_NONCE: "../escape/nonce",
        PI_WATCHDOG_PARENT_NONCE: "..\\parent",
      },
      "/tmp",
      (w) => protoWarnings.push(w)
    );
    assert.equal(envInfo.versionMismatch, true);
    assert.equal(envInfo.depth, 1);
    assert.equal(envInfo.roleHint, "reviewer");
    assert.equal(envInfo.runNonce.includes("/"), false);
    assert.equal(envInfo.runNonce.includes(".."), false);
    assert.equal(envInfo.parentNonce, "_parent");
    assert.ok(protoWarnings.some((w) => w.includes("PI_WATCHDOG_RUN_NONCE")));
  });
});

test("oversized/symlink config guards and invalid field warnings work without deprecated alias", () => {
  const warnings: string[] = [];
  const merged = mergeConfig(
    DEFAULT_CONFIG,
    {
      noProgressThreshold: 12,
      repeatThreshold: 1,
      readStaleRereadThreshold: 1,
      disablePrompt: "yes",
      auditLog: 42,
      subagents: { roleBehavior: 123, pollingMaxRepeats: 1 },
    },
    (m) => warnings.push(m)
  );
  // Deprecated alias is removed and ignored; 1 is rejected for 0-or->=2 fields
  assert.equal(merged.noWriteProgressThreshold, DEFAULT_CONFIG.noWriteProgressThreshold);
  assert.equal(merged.repeatThreshold, DEFAULT_CONFIG.repeatThreshold);
  assert.equal(merged.readStaleRereadThreshold, DEFAULT_CONFIG.readStaleRereadThreshold);
  assert.equal(merged.subagents.pollingMaxRepeats, DEFAULT_CONFIG.subagents.pollingMaxRepeats);
  assert.equal(merged.disablePrompt, DEFAULT_CONFIG.disablePrompt);
  assert.equal(merged.auditLog, DEFAULT_CONFIG.auditLog);
  assert.equal(merged.subagents.roleBehavior, DEFAULT_CONFIG.subagents.roleBehavior);
  assert.ok(warnings.length >= 6);

  // 0 is accepted for all zero-or-min-2 thresholds, and disableDetectors is parsed and cloned
  const zeroWarnings: string[] = [];
  const disabled = mergeConfig(
    DEFAULT_CONFIG,
    {
      repeatThreshold: 0,
      repeatMaxChangingOutput: 0,
      cycleRepeats: 0,
      frequencyThreshold: 0,
      outputStallThreshold: 0,
      repeatedErrorThreshold: 0,
      editLoopThreshold: 0,
      fileCopyThreshold: 0,
      readStaleRereadThreshold: 0,
      disableDetectors: ["root-search", " ", "stream-loop"],
      subagents: { pollingMaxRepeats: 0 },
    },
    (m) => zeroWarnings.push(m)
  );
  assert.equal(zeroWarnings.length, 0);
  assert.equal(disabled.repeatThreshold, 0);
  assert.equal(disabled.repeatMaxChangingOutput, 0);
  assert.equal(disabled.cycleRepeats, 0);
  assert.equal(disabled.frequencyThreshold, 0);
  assert.equal(disabled.outputStallThreshold, 0);
  assert.equal(disabled.repeatedErrorThreshold, 0);
  assert.equal(disabled.editLoopThreshold, 0);
  assert.equal(disabled.fileCopyThreshold, 0);
  assert.equal(disabled.readStaleRereadThreshold, 0);
  assert.equal(disabled.subagents.pollingMaxRepeats, 0);
  assert.deepEqual(disabled.disableDetectors, ["root-search", "stream-loop"]);
  assert.deepEqual(DEFAULT_CONFIG.disableDetectors, []);

  withTempDirs(({ homeDir, cwd }) => {
    const cfgPath = path.join(cwd, ".pi", "watchdog.json");
    fs.writeFileSync(cfgPath, " ".repeat(1024 * 1024 + 64) + "{}");
    const w1: string[] = [];
    const snap1 = loadConfigSnapshot({ cwd, homeDir, env: {}, onWarning: (m) => w1.push(m) });
    assert.equal(snap1.config.mode, "observe");
    assert.equal(snap1.projectConfigHash, null);
    assert.ok(w1.some((w) => w.includes("oversized")));

    fs.unlinkSync(cfgPath);
    const loopLink = path.join(cwd, ".pi", "loop-b.json");
    try {
      fs.symlinkSync(cfgPath, loopLink);
      fs.symlinkSync(loopLink, cfgPath);
      const w2: string[] = [];
      const snap2 = loadConfigSnapshot({ cwd, homeDir, env: {}, onWarning: (m) => w2.push(m) });
      assert.equal(snap2.config.mode, "observe");
      assert.ok(w2.length >= 1);
    } catch {
      // Symlinks may be unavailable in restricted environments
    }
  });
});

test("example config JSON files stay strictly equal to DEFAULT_CONFIG", () => {
  const examplesDir = path.resolve(process.cwd(), "examples");
  const fullExample = JSON.parse(fs.readFileSync(path.join(examplesDir, "watchdog.json"), "utf8")) as Record<string, unknown>;
  const minExample = JSON.parse(fs.readFileSync(path.join(examplesDir, "watchdog.minimal.json"), "utf8")) as Record<string, unknown>;

  assert.equal(minExample.mode, "on");
  assert.deepEqual(fullExample, DEFAULT_CONFIG);
});

test("subagents.roleOverrides supports built-in presets, custom roles, null inheritance, [] override, and PI_WATCHDOG_MODE=warn", () => {
  withTempDirs(({ homeDir, cwd }) => {
    const cfg = loadConfig({ cwd, homeDir, env: { PI_WATCHDOG_MODE: "warn" } });
    assert.equal(cfg.mode, "warn");
  });

  const warnings: string[] = [];
  const merged = mergeConfig(
    DEFAULT_CONFIG,
    {
      disableStartupWarning: true,
      disableDetectors: ["file-copy"],
      subagents: {
        roleBehavior: "qa-bot",
        inferRoleFromTools: false,
        readTools: ["fetch_file"],
        writeTools: ["create_file"],
        roleOverrides: {
          coder: {
            noWriteProgressThreshold: null, // inherits base 50
            disableDetectors: [], // explicitly clears base disableDetectors
          },
          "qa-bot": {
            mode: "on",
            noWriteProgressThreshold: 0,
            fanoutThreshold: 12,
            pollingMaxRepeats: 40,
            exemptTools: ["run_e2e"],
            maxTotalBlocks: -1, // invalid, ignored with warning
          },
        },
      },
    },
    (m) => warnings.push(m)
  );
  assert.equal(merged.disableStartupWarning, true);
  assert.equal(merged.subagents.roleBehavior, "qa-bot");
  assert.equal(merged.subagents.inferRoleFromTools, false);
  assert.deepEqual(merged.subagents.readTools, ["fetch_file"]);
  assert.deepEqual(merged.subagents.writeTools, ["create_file"]);
  assert.ok(warnings.some((w) => w.includes("qa-bot.maxTotalBlocks")));

  const standardEff = resolveEffectiveConfig(merged, "standard");
  assert.equal(standardEff.noWriteProgressThreshold, 50);
  assert.equal(standardEff.compactionThrashThreshold, 0);
  assert.equal(standardEff.subagents.pollingMaxRepeats, 20);
  assert.equal(standardEff.subagents.fanoutThreshold, 6);

  const coderEff = resolveEffectiveConfig(merged, "coder");
  assert.equal(coderEff.noWriteProgressThreshold, 50); // null fell back to base
  assert.deepEqual(coderEff.disableDetectors, []); // [] explicitly cleared base
  assert.equal(coderEff.compactionThrashThreshold, 5);
  assert.equal(coderEff.paginationToolCap, 200);
  assert.equal(coderEff.readOffsetMaxFactor, 12);
  assert.equal(coderEff.maxTotalBlocks, 150);
  assert.equal(coderEff.maxElapsedMsWarn, 1_800_000);

  const orchEff = resolveEffectiveConfig(merged, "orchestrator");
  assert.equal(orchEff.noWriteProgressThreshold, 0);
  assert.equal(orchEff.compactionThrashThreshold, 8);
  assert.equal(orchEff.subagents.pollingMaxRepeats, 30);
  assert.equal(orchEff.subagents.fanoutThreshold, 8);
  assert.equal(orchEff.maxTotalBlocks, 200);

  const qaEff = resolveEffectiveConfig(merged, "QA-BOT"); // case-insensitive lookup
  assert.equal(qaEff.mode, "on");
  assert.equal(qaEff.noWriteProgressThreshold, 0);
  assert.equal(qaEff.subagents.fanoutThreshold, 12);
  assert.equal(qaEff.subagents.pollingMaxRepeats, 40);
  assert.deepEqual(qaEff.subagents.exemptTools, ["run_e2e"]);
  assert.equal(qaEff.maxTotalBlocks, DEFAULT_CONFIG.maxTotalBlocks);
});

test("case-insensitive merging avoids shadowed role keys and loadConfigSnapshot forwards runtime env warnings", () => {
  const merged = mergeConfig(DEFAULT_CONFIG, {
    subagents: {
      roleOverrides: {
        Coder: { maxTotalBlocks: 42 },
        Reviewer: { exemptDetectors: ["custom-check"] },
      },
    },
  });

  // Should update existing lowercase keys rather than adding shadowed mixed-case duplicates
  assert.ok("coder" in merged.subagents.roleOverrides);
  assert.equal("Coder" in merged.subagents.roleOverrides, false);
  assert.equal(merged.subagents.roleOverrides.coder.maxTotalBlocks, 42);
  assert.equal(resolveEffectiveConfig(merged, "coder").maxTotalBlocks, 42);

  assert.ok("reviewer" in merged.subagents.roleOverrides);
  assert.equal("Reviewer" in merged.subagents.roleOverrides, false);
  assert.deepEqual(merged.subagents.roleOverrides.reviewer.exemptDetectors, ["custom-check"]);

  withTempDirs(({ homeDir, cwd }) => {
    const warnings: string[] = [];
    loadConfigSnapshot({
      cwd,
      homeDir,
      env: {
        PI_WATCHDOG_MODE: "invalid-mode",
        PI_WATCHDOG_RUN_NONCE: "../escape/nonce",
      },
      onWarning: (w) => warnings.push(w),
    });
    assert.ok(warnings.some((w) => w.includes("PI_WATCHDOG_MODE")));
    assert.ok(warnings.some((w) => w.includes("PI_WATCHDOG_RUN_NONCE")));
  });
});

test("subagents.roleOverrides.exemptDetectorsByTool merges per tool with project config priority and null reset", () => {
  withTempDirs(({ homeDir, cwd }) => {
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "watchdog.json"),
      JSON.stringify({
        subagents: {
          roleOverrides: {
            coder: {
              exemptDetectorsByTool: {
                bash: ["repeat", "frequency"],
                read: ["read-offset"],
              },
            },
          },
        },
      })
    );
    fs.writeFileSync(
      path.join(cwd, ".pi", "watchdog.json"),
      JSON.stringify({
        subagents: {
          roleOverrides: {
            coder: {
              exemptDetectorsByTool: {
                bash: ["output-stall"],
                grep: ["root-search"],
              },
            },
          },
        },
      })
    );

    const cfg = loadConfig({ cwd, homeDir, env: {} });
    assert.deepEqual(cfg.subagents.roleOverrides.coder.exemptDetectorsByTool, {
      bash: ["output-stall"], // project overrides overlapping tool key
      read: ["read-offset"], // unmentioned global tool key preserved
      grep: ["root-search"], // project-only tool key added
    });

    const eff = resolveEffectiveConfig(cfg, "coder");
    assert.deepEqual(eff.subagents.exemptDetectorsByTool.bash, ["output-stall"]);
    assert.deepEqual(eff.subagents.exemptDetectorsByTool.read, ["read-offset"]);
    assert.deepEqual(eff.subagents.exemptDetectorsByTool.grep, ["root-search"]);
    // Built-in base tool exemptions remain intact when a role adds its own tool overrides
    assert.deepEqual(eff.subagents.exemptDetectorsByTool.subagent_status, ["no-progress", "output-stall"]);

    // Explicit null resets/inherits instead of keeping global map
    fs.writeFileSync(
      path.join(cwd, ".pi", "watchdog.json"),
      JSON.stringify({
        subagents: {
          roleOverrides: {
            coder: {
              exemptDetectorsByTool: null,
            },
          },
        },
      })
    );
    const resetCfg = loadConfig({ cwd, homeDir, env: {} });
    assert.equal(resetCfg.subagents.roleOverrides.coder.exemptDetectorsByTool, null);
  });
});

test("resolveEffectiveConfig memoizes per baseConfig identity and invalidates on new config object", () => {
  const base = cloneConfig({ ...DEFAULT_CONFIG, mode: "observe" });
  const first = resolveEffectiveConfig(base, "coder");
  const second = resolveEffectiveConfig(base, "coder");
  assert.equal(first, second);
  assert.equal(first.mode, "observe");

  const updated = { ...base, mode: "on" as const };
  const third = resolveEffectiveConfig(updated, "coder");
  assert.notEqual(third, first);
  assert.equal(third.mode, "on");
});

test("default ignoreTools includes expanded planner/meta tools and matches examples/watchdog.json", () => {
  const expected = ["todo", "think", "reflect", "plan", "list_tools", "scratchpad"];
  assert.deepEqual(DEFAULT_CONFIG.ignoreTools, expected);
  const example = JSON.parse(fs.readFileSync(path.join(process.cwd(), "examples", "watchdog.json"), "utf8"));
  assert.deepEqual(example.ignoreTools, expected);
  assert.deepEqual(example, DEFAULT_CONFIG);
});

test("disableNotifications defaults to false and supports mergeConfig and roleOverrides", () => {
  assert.equal(DEFAULT_CONFIG.disableNotifications, false);
  const merged = mergeConfig(DEFAULT_CONFIG, {
    disableNotifications: true,
    subagents: { roleOverrides: { coder: { disableNotifications: false } } },
  });
  assert.equal(merged.disableNotifications, true);
  assert.equal(resolveEffectiveConfig(merged, "standard").disableNotifications, true);
  assert.equal(resolveEffectiveConfig(merged, "coder").disableNotifications, false);
});



