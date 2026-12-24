import assert from "node:assert/strict";
import test from "node:test";
import { cloneConfig, DEFAULT_CONFIG } from "../src/defaults.ts";
import {
  estimateReadBytes,
  isReadOnlyBashCommand,
  stripShellStringsAndHeredocs,
} from "../src/detectors/types.ts";
import { createGuardController } from "../src/guard.ts";
import { computeCanonicalAction, createRunState, createSessionStats } from "../src/state.ts";
import type { FileStatInfo, FileSystemAdapter } from "../src/types.ts";

function makeGuard(overrides: Partial<typeof DEFAULT_CONFIG> = {}, fs?: FileSystemAdapter) {
  const config = cloneConfig({ ...DEFAULT_CONFIG, mode: "on", maxConsecutiveBlocks: 10, maxTotalBlocks: 50, ...overrides });
  const state = createRunState();
  const guard = createGuardController({
    getConfig: () => config,
    getState: () => state,
    getStats: () => createSessionStats(),
    fs,
  });
  let seq = 0;
  const call = (toolName: string, input: Record<string, unknown>, content?: string, isError?: boolean, cwd = "/repo") => {
    const id = `c${++seq}`;
    const res = guard.handleToolCall({ toolCallId: id, toolName, input }, { cwd });
    if (!res?.block && content !== undefined) {
      guard.handleToolResult({ toolCallId: id, content, isError }, { cwd });
    }
    return res;
  };
  return { guard, state, config, call };
}

test("repeat: unchanged output blocks at threshold+1, changing output caps safely, distinct slices do not alias, and parallel dupes block", () => {
  const g1 = makeGuard({ repeatThreshold: 3 });
  for (let i = 0; i < 3; i++) assert.equal(g1.call("read", { path: "a.ts" }, "same text"), undefined);
  assert.match(g1.call("read", { path: "a.ts" })?.reason ?? "", /^WATCHDOG\[repeat\]::/);

  const g2 = makeGuard({ repeatThreshold: 3, repeatMaxChangingOutput: 5 });
  for (let i = 0; i < 5; i++) assert.equal(g2.call("bash", { command: "date" }, `ts-${i}`), undefined);
  assert.match(g2.call("bash", { command: "date" })?.reason ?? "", /^WATCHDOG\[repeat\]::/);

  // Distinct read slices must not trigger repeat
  const g3 = makeGuard({ repeatThreshold: 2 });
  for (let i = 0; i < 4; i++) {
    assert.equal(g3.call("read", { path: "big.ts", offset: i * 10 + 1, limit: 10 }, "same"), undefined);
  }

  // Intra-batch parallel duplicate calls
  const g4 = makeGuard({ repeatThreshold: 3 });
  assert.equal(g4.guard.handleToolCall({ toolCallId: "p1", toolName: "read", input: { path: "x.ts" } }), undefined);
  assert.equal(g4.guard.handleToolCall({ toolCallId: "p2", toolName: "read", input: { path: "x.ts" } }), undefined);
  assert.equal(g4.guard.handleToolCall({ toolCallId: "p3", toolName: "read", input: { path: "x.ts" } }), undefined);
  assert.match(
    g4.guard.handleToolCall({ toolCallId: "p4", toolName: "read", input: { path: "x.ts" } })?.reason ?? "",
    /^WATCHDOG\[repeat\]::/
  );
});

test("cycle: blocks A-B and A-B-C periodic loops while allowing distinct reads or breaking out", () => {
  const g = makeGuard({ cycleRepeats: 3, repeatThreshold: 5, frequencyThreshold: 12 });
  for (let r = 0; r < 2; r++) {
    assert.equal(g.call("read", { path: "a.ts" }, "content A"), undefined);
    assert.equal(g.call("read", { path: "b.ts" }, "content B"), undefined);
  }
  assert.equal(g.call("read", { path: "a.ts" }, "content A"), undefined);
  assert.match(g.call("read", { path: "b.ts" })?.reason ?? "", /^WATCHDOG\[cycle\]::/);

  // Breaking out with a distinct call resets cycle
  const g2 = makeGuard({ cycleRepeats: 2, repeatThreshold: 5 });
  g2.call("read", { path: "a.ts" }, "A");
  g2.call("read", { path: "b.ts" }, "B");
  g2.call("read", { path: "c.ts" }, "C");
  assert.equal(g2.call("read", { path: "a.ts" }, "A"), undefined);
});

test("frequency: blocks interleaved repetition A-X-A-Y-A-Z-A", () => {
  const g = makeGuard({ frequencyThreshold: 4, frequencyWindow: 10, repeatThreshold: 5 });
  assert.equal(g.call("bash", { command: "echo A" }, "same"), undefined);
  assert.equal(g.call("read", { path: "1.ts" }, "1"), undefined);
  assert.equal(g.call("bash", { command: "echo A" }, "same"), undefined);
  assert.equal(g.call("read", { path: "2.ts" }, "2"), undefined);
  assert.equal(g.call("bash", { command: "echo A" }, "same"), undefined);
  assert.equal(g.call("read", { path: "3.ts" }, "3"), undefined);
  assert.match(g.call("bash", { command: "echo A" })?.reason ?? "", /^WATCHDOG\[frequency\]::/);
});

test("output-stall: blocks 3 distinct read/grep calls with identical >=64 char output; skips short or write calls", () => {
  const longOut = "x".repeat(80);
  const g = makeGuard({ outputStallThreshold: 3, minOutputLength: 64 });
  assert.equal(g.call("grep", { pattern: "foo" }, longOut), undefined);
  assert.equal(g.call("grep", { pattern: "bar" }, longOut), undefined);
  assert.equal(g.call("grep", { pattern: "baz" }, longOut), undefined);
  assert.match(g.call("read", { path: "a.ts" })?.reason ?? "", /^WATCHDOG\[output-stall\]::/);

  const gShort = makeGuard({ outputStallThreshold: 3, minOutputLength: 64 });
  for (let i = 0; i < 4; i++) assert.equal(gShort.call("grep", { pattern: `p${i}` }, "short"), undefined);
  assert.equal(gShort.call("write", { path: "a.ts", content: longOut }, longOut), undefined);
});

test("repeated-error: catches consecutive identical errors and E1<->E2 oscillation across edits while allowing distinct errors", () => {
  const g = makeGuard({ repeatedErrorThreshold: 3 });
  assert.equal(g.call("bash", { command: "test 1" }, "TypeError line 10", true), undefined);
  assert.equal(g.call("edit", { path: "a.ts", oldText: "a", newText: "b" }, "ok"), undefined);
  assert.equal(g.call("bash", { command: "test 2" }, "TypeError line 20", true), undefined);
  assert.equal(g.call("edit", { path: "a.ts", oldText: "b", newText: "c" }, "ok"), undefined);
  assert.equal(g.call("bash", { command: "test 3" }, "TypeError line 30", true), undefined);
  assert.match(g.call("bash", { command: "test 4" })?.reason ?? "", /^WATCHDOG\[repeated-error\]::/);

  const gOsc = makeGuard({ repeatedErrorThreshold: 3 });
  gOsc.call("bash", { command: "t1" }, "ErrAlpha", true);
  gOsc.call("bash", { command: "t2" }, "ErrBeta", true);
  gOsc.call("bash", { command: "t3" }, "ErrAlpha", true);
  gOsc.call("bash", { command: "t4" }, "ErrBeta", true);
  assert.match(gOsc.call("bash", { command: "t5" })?.reason ?? "", /^WATCHDOG\[repeated-error\]::/);

  const gProg = makeGuard({ repeatedErrorThreshold: 3 });
  gProg.call("bash", { command: "t1" }, "MissingModule A", true);
  gProg.call("bash", { command: "t2" }, "SyntaxError B", true);
  gProg.call("bash", { command: "t3" }, "AssertionFail C", true);
  assert.equal(gProg.call("bash", { command: "t4" }), undefined);
});

test("edit-loop: blocks after N failed edits on same path and resets on successful edit", () => {
  const g = makeGuard({ editLoopThreshold: 3, repeatedErrorThreshold: 10 });
  for (let i = 0; i < 3; i++) {
    assert.equal(g.call("edit", { path: "app.ts", oldText: `a${i}`, newText: `b${i}` }, `fail ${i}`, true), undefined);
  }
  assert.match(g.call("edit", { path: "app.ts", oldText: "x", newText: "y" })?.reason ?? "", /^WATCHDOG\[edit-loop\]::/);

  const g2 = makeGuard({ editLoopThreshold: 3, repeatedErrorThreshold: 10 });
  g2.call("edit", { path: "app.ts", oldText: "a", newText: "b" }, "fail 1", true);
  g2.call("edit", { path: "app.ts", oldText: "a", newText: "b" }, "fail 2", true);
  g2.call("edit", { path: "app.ts", oldText: "ok", newText: "good" }, "ok", false);
  assert.equal(g2.call("edit", { path: "app.ts", oldText: "c", newText: "d" }), undefined);
});

test("file-copy: blocks 3rd numbered scratch sibling while allowing existing files and legitimate migrations/chapters", () => {
  const fsMock: FileSystemAdapter = {
    existsSync: (p) => p.endsWith("/existing.ts"),
    readdirSync: () => ["probe1.ts", "probe2.ts"],
  };
  const g = makeGuard({ fileCopyThreshold: 3 }, fsMock);
  assert.match(g.call("write", { path: "probe3.ts", content: "x" })?.reason ?? "", /^WATCHDOG\[file-copy\]::/);
  assert.equal(g.call("write", { path: "existing.ts", content: "x" }), undefined);
  assert.equal(g.call("write", { path: "migration_003.sql", content: "x" }), undefined);
  assert.equal(g.call("write", { path: "chapter3.md", content: "x" }), undefined);
});

test("root-search: blocks root/home/parenthesized/escaped searches while allowing -maxdepth 1, ./src, and grep '/'", () => {
  const g = makeGuard();
  for (const cmd of [
    "find / -name '*.ts'",
    "grep -r secret /",
    "cd / && rg foo",
    "nice FOO=1 find / -name '*.ts'",
    "(cd ~ && find .)",
    "rg foo /\\ ",
  ]) {
    assert.match(g.call("bash", { command: cmd })?.reason ?? "", /^WATCHDOG\[root-search\]::/, `expected block: ${cmd}`);
  }
  assert.match(g.call("find", { path: "/" })?.reason ?? "", /^WATCHDOG\[root-search\]::/);
  assert.equal(g.call("bash", { command: "find / -maxdepth 1 -type d" }), undefined);
  assert.equal(g.call("bash", { command: "grep -rn '/' src/" }), undefined);
  assert.equal(g.call("bash", { command: 'echo "cd /; find ."' }), undefined);
  assert.equal(g.call("find", { path: "./src" }), undefined);
});

test("bash-loop: warns by default, blocks when configured, catches chained curl and subshell -c", () => {
  const gWarn = makeGuard({ bashLoopAction: "warn" });
  assert.equal(gWarn.call("bash", { command: "for i in 1 2 3; do echo $i; done" }), undefined);

  const gBlock = makeGuard({ bashLoopAction: "block" });
  assert.match(gBlock.call("bash", { command: "for i in 1 2; do echo $i; done" })?.reason ?? "", /^WATCHDOG\[bash-loop\]::/);
  assert.match(gBlock.call("bash", { command: "bash -c \"while true; do sleep 1; done\"" })?.reason ?? "", /^WATCHDOG\[bash-loop\]::/);
  assert.match(gBlock.call("bash", { command: "curl http://a && for x in 1 2; do echo $x; done" })?.reason ?? "", /^WATCHDOG\[bash-loop\]::/);
  assert.equal(gBlock.call("bash", { command: "node -e \"for (let i=0;i<3;i++){}\"" }), undefined);
  assert.equal(gBlock.call("bash", { command: "echo \"bash -c 'for i in 1; do echo $i; done'\"" }), undefined);
  assert.equal(gBlock.call("bash", { command: "grep \"bash -c 'for i in 1; do echo $i; done'\" app.ts && echo ok" }), undefined);
});

test("no-progress: disabled by default, blocks when configured after N non-write calls, resets on write", () => {
  const gDefault = makeGuard();
  for (let i = 0; i < 30; i++) {
    assert.equal(gDefault.call("read", { path: `file${i}.ts` }, `content ${i}`), undefined);
  }

  const gOn = makeGuard({ noWriteProgressThreshold: 3 });
  assert.equal(gOn.call("read", { path: "1.ts" }, "1"), undefined);
  assert.equal(gOn.call("read", { path: "2.ts" }, "2"), undefined);
  assert.equal(gOn.call("read", { path: "3.ts" }, "3"), undefined);
  assert.match(gOn.call("read", { path: "4.ts" })?.reason ?? "", /^WATCHDOG\[no-progress\]::/);
  assert.equal(gOn.call("write", { path: "fix.ts", content: "ok" }, "ok"), undefined);
  assert.equal(gOn.call("read", { path: "5.ts" }, "5"), undefined);
});

test("write-noop: catches identical edits/writes, allows single A->B->A revert, blocks A->B->A->B oscillation", () => {
  const files = new Map<string, string>([["/repo/a.ts", "stateA"]]);
  const fsMock: FileSystemAdapter = {
    existsSync: (p) => files.has(p),
    readdirSync: () => [],
    readFileSync: (p) => files.get(p) ?? null,
  };
  const g = makeGuard({}, fsMock);
  assert.match(g.call("edit", { path: "a.ts", oldText: "x", newText: "x" })?.reason ?? "", /^WATCHDOG\[write-noop\]::/);
  assert.match(g.call("write", { path: "a.ts", content: "stateA" })?.reason ?? "", /^WATCHDOG\[write-noop\]::/);

  let writeSeq = 0;
  const applyWrite = (content: string) => {
    const id = `w${++writeSeq}`;
    const r = g.guard.handleToolCall({ toolCallId: id, toolName: "write", input: { path: "a.ts", content } }, { cwd: "/repo" });
    if (!r?.block) {
      files.set("/repo/a.ts", content);
      g.guard.handleToolResult({ toolCallId: id, content: "ok" }, { cwd: "/repo" });
    }
    return r;
  };
  assert.equal(applyWrite("stateB"), undefined);
  assert.equal(applyWrite("stateA"), undefined);
  assert.match(applyWrite("stateB")?.reason ?? "", /^WATCHDOG\[write-noop\]::/);
});

test("read-offset: dynamic factor summary, (mtimeMs,size) stale re-read block, and external disk change reset", () => {
  let fileContent = "x".repeat(500);
  let mtimeMs = 1000;
  const fsMock: FileSystemAdapter = {
    existsSync: () => true,
    readdirSync: () => [],
    readFileSync: () => fileContent,
    statSync: (): FileStatInfo => ({
      size: fileContent.length,
      mtimeMs,
      isFile: true,
      isFIFO: false,
      isCharacterDevice: false,
      isBlockDevice: false,
      isSocket: false,
    }),
  };

  // Non-consecutive full re-read on unchanged file warns at 3rd, blocks at 4th
  const g = makeGuard({ readOffsetMaxFactor: 20, repeatThreshold: 10 }, fsMock);
  assert.equal(g.call("read", { path: "big.ts" }, "v1"), undefined);
  assert.equal(g.call("read", { path: "other.ts" }, "v2"), undefined);
  assert.equal(g.call("read", { path: "big.ts" }, "v1"), undefined);
  assert.equal(g.call("read", { path: "big.ts" }, "v1"), undefined); // warns at 3rd
  assert.match(g.call("read", { path: "big.ts" })?.reason ?? "", /^WATCHDOG\[read-offset\]::/);

  // External mtime change resets coverage
  mtimeMs = 2000;
  assert.equal(g.call("read", { path: "big.ts" }, "v1"), undefined);

  // Dynamic factor appears in summary (not hardcoded 8x)
  const gFac = makeGuard({ readOffsetMaxFactor: 3, repeatThreshold: 10 }, fsMock);
  for (let i = 0; i < 3; i++) {
    gFac.call("read", { path: "chunk.ts", offset: i + 1, limit: 10 }, `c${i}`);
  }
  const over = gFac.call("read", { path: "chunk.ts", offset: 4, limit: 10 });
  if (over?.block) {
    assert.ok(!over.reason?.includes("8x"), `unexpected hardcoded 8x: ${over.reason}`);
  }
  assert.equal(estimateReadBytes({ startLine: "10", endLine: "12" }, 50_000), 192);
});

test("cross-tool aliasing catches read -> cat -> head -> sed and .. traversal evasion", () => {
  const g = makeGuard({ repeatThreshold: 3, crossToolAliasing: true });
  assert.equal(g.call("read", { path: "src/a.ts" }, "data"), undefined);
  assert.equal(g.call("bash", { command: "cat src/../src/a.ts" }, "data"), undefined);
  assert.equal(g.call("bash", { command: "head -n 20 src/a.ts" }, "data"), undefined);
  assert.match(g.call("bash", { command: "sed -n '1,20p' src/a.ts" })?.reason ?? "", /^WATCHDOG\[repeat\]::/);
});

test("pagination-cap, paraphrase-dedup, and isReadOnlyBashCommand work accurately", () => {
  const g = makeGuard({ paginationToolCap: 2, repeatThreshold: 2, paraphraseDedup: true });
  assert.equal(g.call("web_search", { query: "react hooks state" }, "r1"), undefined);
  assert.equal(g.call("web_search", { query: "state hooks react" }, "r2"), undefined);
  assert.match(g.call("web_search", { query: "other query here" })?.reason ?? "", /^WATCHDOG\[pagination-cap\]::/);

  const gPara = makeGuard({ repeatThreshold: 2, paraphraseDedup: true });
  assert.equal(gPara.call("web_search", { query: "find auth middleware bug" }, "r1"), undefined);
  assert.equal(gPara.call("web_search", { query: "auth bug middleware" }, "r2"), undefined);
  assert.match(gPara.call("web_search", { query: "middleware auth bug" })?.reason ?? "", /^WATCHDOG\[paraphrase-dedup\]::/);

  assert.equal(isReadOnlyBashCommand("git -C repo status"), true);
  assert.equal(isReadOnlyBashCommand("sed -i 's/a/b/' file.ts"), false);
  assert.equal(isReadOnlyBashCommand("find . -delete"), false);
  assert.equal(isReadOnlyBashCommand("cat a.ts > b.ts"), false);
});

test("interactive-cmd blocks pagers/REPLs/dev servers while allowing git -P, vite build, background &, and timeout", () => {
  const g = makeGuard({ interactiveCmdAction: "block" });
  for (const cmd of ["git log", "env FOO=1 git log", "vim file.ts", "python3", "tail -f app.log", "npm run dev"]) {
    assert.match(g.call("bash", { command: cmd })?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/, `expected block: ${cmd}`);
  }
  for (const cmd of ["git -P log -n 5", "git --no-pager diff", "vite build", "npm run dev &", "timeout 5 tail -f app.log", 'grep "npm run dev" package.json']) {
    assert.equal(g.call("bash", { command: cmd }), undefined, `expected allow: ${cmd}`);
  }
});

test("dangerous-path, arg-size, malformed-tool, and exemptTools safetyCore enforcement", () => {
  const files = new Map<string, FileStatInfo>([
    ["/repo/huge.bin", { size: 10 * 1024 * 1024, isFile: true, isFIFO: false, isCharacterDevice: false, isBlockDevice: false, isSocket: false }],
    ["/repo/huge.log", { size: 10 * 1024 * 1024, isFile: true, isFIFO: false, isCharacterDevice: false, isBlockDevice: false, isSocket: false }],
    ["/repo/pipe", { size: 0, isFile: false, isFIFO: true, isCharacterDevice: false, isBlockDevice: false, isSocket: false }],
  ]);
  const fsMock: FileSystemAdapter = {
    existsSync: (p) => files.has(p),
    readdirSync: () => [],
    statSync: (p) => files.get(p) ?? null,
  };
  const g = makeGuard(
    {
      dangerousPathAction: "block",
      maxArgBytes: 256,
      subagents: { ...DEFAULT_CONFIG.subagents, exemptTools: ["bash", "read", "find"] },
    },
    fsMock
  );

  // Even when tools are in exemptTools, safetyCore detectors stay enforced
  assert.match(g.call("bash", { command: "cat /dev/random" })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/);
  assert.match(g.call("bash", { command: "sh -c 'cat /dev/zero'" })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/);
  assert.match(g.call("read", { path: "pipe" })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/);
  assert.match(g.call("read", { path: "huge.bin", limit: "10" })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/);
  assert.equal(g.call("read", { path: "huge.log", limit: "20" }), undefined); // stringified limit honored!
  assert.equal(g.call("read", { path: "huge.log", startLine: 0, endLine: 50 }), undefined); // 0-indexed bounded slice honored!
  assert.match(g.call("read", { path: "huge.log", limit: 0 })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/); // limit: 0 is NOT bounded!
  assert.equal(g.call("bash", { command: "grep '/dev/zero' src/app.ts" }), undefined);
  assert.equal(g.call("bash", { command: 'echo "foo; cat /dev/urandom"' }), undefined);
  assert.equal(g.call("bash", { command: "dd if=/dev/zero of=/tmp/test count=1" }), undefined);
  assert.match(g.call("bash", { command: "echo " + "x".repeat(400) })?.reason ?? "", /^WATCHDOG\[arg-size\]::/);
  assert.equal(g.call("read", {}), undefined);
  assert.match(g.call("read", {})?.reason ?? "", /^WATCHDOG\[malformed-tool\]::/);
});

test("parallel wrapper tool_result correlates children, clears pending, and avoids stamping shared outputKey", () => {
  const g = makeGuard();
  const res = g.guard.handleToolCall({
    toolCallId: "par1",
    toolName: "multi_tool_use.parallel",
    input: {
      tool_uses: [
        { recipient_name: "functions.read", parameters: { path: "a.ts" } },
        { recipient_name: "functions.read", parameters: { path: "b.ts" } },
      ],
    },
  });
  assert.equal(res, undefined);
  g.guard.handleToolResult({ toolCallId: "par1", content: "combined output" });
  const children = g.state.calls;
  assert.equal(children.length, 2);
  assert.equal(children[0].pending, false);
  assert.equal(children[1].pending, false);
  assert.equal(children[0].outputKey, undefined);
  assert.equal(children[1].outputKey, undefined);
});

test("zero thresholds disable individual detectors and readStaleRereadThreshold is independent of readOffsetMaxFactor", () => {
  const fsMock: FileSystemAdapter = {
    existsSync: () => false,
    readdirSync: () => ["probe1.ts", "probe2.ts"],
    statSync: (): FileStatInfo => ({
      size: 500,
      mtimeMs: 1000,
      isFile: true,
      isFIFO: false,
      isCharacterDevice: false,
      isBlockDevice: false,
      isSocket: false,
    }),
  };

  // file-copy disabled by default (0)
  const gFileCopyOff = makeGuard({}, fsMock);
  assert.equal(gFileCopyOff.call("write", { path: "probe3.ts", content: "x" }), undefined);

  // repeat, cycle, frequency, output-stall, repeated-error, edit-loop all honor 0
  const gLoopsOff = makeGuard({
    repeatThreshold: 0,
    repeatMaxChangingOutput: 0,
    cycleRepeats: 0,
    frequencyThreshold: 0,
    outputStallThreshold: 0,
    repeatedErrorThreshold: 0,
    editLoopThreshold: 0,
  });
  for (let i = 0; i < 6; i++) {
    assert.equal(gLoopsOff.call("read", { path: "a.ts" }, "x".repeat(80)), undefined);
    assert.equal(gLoopsOff.call("edit", { path: "a.ts", oldText: "1", newText: "2" }, "same err", true), undefined);
  }
  const gPollOff = makeGuard({
    repeatThreshold: 0,
    frequencyThreshold: 0,
    subagents: { ...DEFAULT_CONFIG.subagents, pollingMaxRepeats: 0 },
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(gPollOff.call("subagent_status", { id: "s1" }, `status-${i}`), undefined);
  }

  // readStaleRereadThreshold: 0 disables stale re-read rule even when readOffsetMaxFactor: 0
  const gReadBothOff = makeGuard({ readOffsetMaxFactor: 0, readStaleRereadThreshold: 0, repeatThreshold: 0, frequencyThreshold: 0 }, fsMock);
  for (let i = 0; i < 6; i++) {
    assert.equal(gReadBothOff.call("read", { path: "big.ts" }, `v${i}`), undefined);
  }

  // readStaleRereadThreshold: 2 blocks directly on 2nd unchanged read even when readOffsetMaxFactor: 0
  const gStaleOnly = makeGuard({ readOffsetMaxFactor: 0, readStaleRereadThreshold: 2, repeatThreshold: 10 }, fsMock);
  assert.equal(gStaleOnly.call("read", { path: "big.ts" }, "v1"), undefined);
  assert.match(gStaleOnly.call("read", { path: "big.ts" })?.reason ?? "", /^WATCHDOG\[read-offset\]::/);

  // readOffsetMaxFactor works when readStaleRereadThreshold: 0
  const gFactorOnly = makeGuard({ readOffsetMaxFactor: 2, readStaleRereadThreshold: 0, repeatThreshold: 10 }, fsMock);
  assert.equal(gFactorOnly.call("read", { path: "big.ts" }, "v1"), undefined);
  assert.equal(gFactorOnly.call("read", { path: "big.ts" }, "v2"), undefined);
  assert.match(gFactorOnly.call("read", { path: "big.ts" })?.reason ?? "", /^WATCHDOG\[read-offset\]::.*2x/);
});

test("review regressions: shell substitutions, # comments, root-search variants, tail --follow=, canonical-action guards, and wrapper stack cleanup", () => {
  // Command substitutions and subshells are not read-only
  assert.equal(isReadOnlyBashCommand("cat $(for i in 1 2; do touch f$i; done)"), false);
  assert.equal(isReadOnlyBashCommand("cat `echo foo`"), false);
  assert.equal(isReadOnlyBashCommand("cat <(echo hi)"), false);
  assert.equal(isReadOnlyBashCommand("find . -name foo#bar -exec rm {} +"), false);
  assert.equal(stripShellStringsAndHeredocs("find . -name foo#bar -exec rm {} +").includes("-exec"), true);

  // dangerous-path catches echo $(cat /dev/zero) while ignoring single-quoted literal backticks
  const gDanger = makeGuard({ dangerousPathAction: "block" });
  assert.match(gDanger.call("bash", { command: "echo $(cat /dev/zero)" })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/);
  assert.equal(gDanger.call("bash", { command: "echo '`cat /dev/zero`'" }), undefined);

  // root-search catches du, tree, fd, ls -R, and /. while allowing cd / && rg -e foo src
  const gRoot = makeGuard();
  for (const cmd of [
    "cd / && du",
    "cd / && tree",
    "cd / && fd foo",
    "cd / && ls -R",
    "find /. -name a",
  ]) {
    assert.match(gRoot.call("bash", { command: cmd })?.reason ?? "", /^WATCHDOG\[root-search\]::/, cmd);
  }
  assert.equal(gRoot.call("bash", { command: "cd / && rg -e foo src" }), undefined);

  // interactive-cmd catches tail --follow=name
  const gInter = makeGuard({ interactiveCmdAction: "block" });
  assert.match(gInter.call("bash", { command: "tail --follow=name app.log" })?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/);

  // canonical-action rejects process exec and r+ mode while allowing read of wrap.txt
  assert.equal(computeCanonicalAction("bash", { command: "python3 -c \"import os; os.system('rm x'); open('a.txt').read()\"" }, "/repo"), undefined);
  assert.equal(computeCanonicalAction("bash", { command: "python3 -c \"open('a.txt', 'r+').read()\"" }, "/repo"), undefined);
  assert.equal(computeCanonicalAction("bash", { command: "node -e \"require('child_process').execSync('ls'); require('fs').readFileSync('a.txt')\"" }, "/repo"), undefined);
  assert.equal(computeCanonicalAction("bash", { command: "python3 -c \"print(open('wrap.txt').read())\"" }, "/repo"), "read:wrap.txt");
  assert.equal(computeCanonicalAction("bash", { command: "grep -f patterns.txt src/a.ts" }, "/repo"), undefined);

  // pagination-cap exempts custom writeTools
  const gWrite = makeGuard({ paginationToolCap: 2, subagents: { ...DEFAULT_CONFIG.subagents, writeTools: ["apply_patch"] } });
  for (let i = 0; i < 4; i++) {
    assert.equal(gWrite.call("apply_patch", { path: `f${i}.ts` }, "ok"), undefined);
  }

  // Wrapper tool_result cleans up child entries in pendingStacksByCallId
  const cfg = cloneConfig({ ...DEFAULT_CONFIG, mode: "on" });
  const state = createRunState();
  const gWrap = createGuardController({ getConfig: () => cfg, getState: () => state, getStats: () => createSessionStats() });
  assert.equal(
    gWrap.handleToolCall({
      toolCallId: "wrap-1",
      toolName: "multi_tool_use.parallel",
      input: {
        tool_uses: [
          { recipient_name: "read", parameters: { path: "a.ts" } },
          { recipient_name: "read", parameters: { path: "b.ts" } },
        ],
      },
    }),
    undefined
  );
  assert.equal(state.pendingStacksByCallId?.size, 2);
  gWrap.handleToolResult({ toolCallId: "wrap-1", content: ["ok1", "ok2"] });
  assert.equal(state.pendingStacksByCallId?.size, 0);

  // Switching mode away from on clears stale pendingReasoningBlock
  state.pendingReasoningBlock = { detector: "reasoning-loop", reason: "stale" };
  cfg.mode = "observe";
  assert.equal(gWrap.handleToolCall({ toolCallId: "after-mode", toolName: "read", input: { path: "c.ts" } }), undefined);
  assert.equal(state.pendingReasoningBlock, undefined);
  cfg.mode = "on";
  assert.equal(gWrap.handleToolCall({ toolCallId: "back-on", toolName: "read", input: { path: "d.ts" } }), undefined);
});

test("interactive-cmd catches BSD/GNU tail follow variants and ignores bounded tail flags", () => {
  const g = makeGuard({ interactiveCmdAction: "block" });
  for (const cmd of [
    "tail -100f app.log",
    "tail -n100f app.log",
    "tail -100F app.log",
    "tail -n100F app.log",
    "tail -F100 app.log",
    "tail -f app.log",
    "tail --follow=name app.log",
  ]) {
    assert.match(g.call("bash", { command: cmd })?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/, cmd);
  }
  for (const cmd of [
    "tail -n100 a1.log",
    "tail -n 100 a2.log",
    "tail -c100 a3.log",
    "tail -q a4.log",
  ]) {
    assert.equal(g.call("bash", { command: cmd }), undefined, cmd);
  }
});

test("exemptDetectorsByTool wildcard '*' protects safety-core detectors while explicit detector IDs still opt out", () => {
  const gWild = makeGuard({
    interactiveCmdAction: "block",
    dangerousPathAction: "block",
    bashLoopAction: "block",
    repeatThreshold: 2,
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      exemptDetectorsByTool: { bash: ["*"] },
    },
  });

  // Non-safety-core detectors are exempted by "*"
  assert.equal(gWild.call("bash", { command: "for i in 1 2; do echo $i; done" }), undefined);
  assert.equal(gWild.call("bash", { command: "echo ok", }, "ok"), undefined);
  assert.equal(gWild.call("bash", { command: "echo ok", }, "ok"), undefined);
  assert.equal(gWild.call("bash", { command: "echo ok", }, "ok"), undefined);

  // Safety-core detectors remain enforced despite "*"
  assert.match(gWild.call("bash", { command: "tail -f app.log" })?.reason ?? "", /^WATCHDOG\[interactive-cmd\]::/);
  assert.match(gWild.call("bash", { command: "cat /dev/zero" })?.reason ?? "", /^WATCHDOG\[dangerous-path\]::/);
  assert.match(gWild.call("bash", { command: "find / -name a" })?.reason ?? "", /^WATCHDOG\[root-search\]::/);
  assert.match(gWild.call("bash", { command: "x".repeat(DEFAULT_CONFIG.maxArgBytes + 64) })?.reason ?? "", /^WATCHDOG\[arg-size\]::/);

  const gSubWild = makeGuard({
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      fanoutThreshold: 2,
      exemptDetectorsByTool: { subagent: ["*"] },
    },
  });
  assert.match(
    gSubWild.call("subagent", { tasks: ["a", "b", "c"] })?.reason ?? "",
    /^WATCHDOG\[subagent-fanout\]::/
  );

  // Explicit detector ID in exemptDetectorsByTool remains an explicit opt-in override
  const gExplicit = makeGuard({
    interactiveCmdAction: "block",
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      exemptDetectorsByTool: { bash: ["interactive-cmd"] },
    },
  });
  assert.equal(gExplicit.call("bash", { command: "tail -f app.log" }), undefined);
});



