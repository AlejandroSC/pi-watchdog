# pi-watchdog

**Zero-dependency execution watchdog for [Pi](https://pi.dev) coding agents.**

> Catches spin loops, hanging commands, file-sprawl waste, and mid-turn streaming stutters in `<1 ms`—while staying invisible on healthy runs and safe around sub-agents and orchestrators.

### Install

```bash
pi install npm:@alejandrosc/pi-watchdog@alpha
```

Turn on enforcement in `~/.pi/agent/watchdog.json`:

```json
{ "mode": "on" }
```

## Why?

Coding agents rarely fail in obvious ways just once, models can burn tokens in subtle cycles:

- Alternating between two errors across edits
- Repeating the same failed fix after context compaction
- Re-reading unchanged files
- Running interactive pagers that hang the TTY
- Looping mid-thought during streaming generation

`pi-watchdog` intercepts the host's lifecycle hooks (`tool_call`, `tool_result`, `message_update`, `turn_end`, `session_*compact`) and runs deterministic detectors locally — no extra LLM calls, no child processes, pure TypeScript + SHA-256.

**Not a security guardrail.** It doesn't block `.env` reads, `rm -rf`, or permission-sensitive operations. It blocks _wasted turns_: loops, hangs, redundant reads, and degenerate streaming.

For the full detector signals reference: [`See here`](./docs/DETECTORS.md).

### How it steers the model

Detection alone doesn't change behavior — the model has to actually see a reason to change course. `pi-watchdog` uses four channels to deliver feedback to the model, plus two sharper interventions that sit outside the "nudge" label.

#### **Nudge channels** (ordered softest to sharpest):

| Channel                                 | Where the model sees it                                                                                    | When it fires                                                      | Mode                     |
| :-------------------------------------- | :--------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------- | :----------------------- |
| **Static `<watchdog>` rules**           | `systemPromptOptions.sections["watchdog"]`                                                                 | Every turn (byte-identical across turns for KV-cache safety)       | observe / warn / on ¹    |
| **Post-compaction `<watchdog-digest>`** | `systemPromptOptions.sections["watchdog-digest"]`                                                          | One-shot per compaction, on the first turn after `session_compact` | observe / warn / on ¹    |
| **Block reason as tool result**         | The `{ block: true, reason }` returned for the blocked call — the host surfaces it as the tool-call result | Whenever a call is blocked                                         | `on` only                |
| **In-band `<watchdog-warnings>`**       | `systemPromptOptions.sections["watchdog-warnings"]`                                                        | One-shot on the next turn after a match, then cleared              | warn, on (advisory-only) |

¹ Requires `disablePrompt: false` and at least one loop-prone tool active (bash, read, write, edit, grep, find, ls).

**Sharp interventions** (not nudges — no feedback to the model, just termination):

- **`ctx.abort()` mid-turn** — when `stream-loop` detects a streaming repetition (≥ 5× a ≥ 44-char normalized sentence/clause) in `on` mode, generation aborts mid-stream rather than letting the completion finish and poison the next context turn.
- **`pendingReasoningBlock` latch** — when `reasoning-loop`, `empty-turn`, `compaction-thrash`, or `stream-loop` trips in `on` mode, the _next_ tool call is terminated with the tripping reason. This prevents the model from acting on the repeated turn before the host has a chance to surface a correction.

**Three properties keep the nudges effective without being noisy:**

- **Static text is KV-cache safe.** `<watchdog>` is byte-identical across turns, so provider prompt caches stay warm. `<watchdog-digest>` and `<watchdog-warnings>` are one-shot — injected for exactly one turn and cleared after delivery. Both are small (~35–110 tokens).
- **Block reasons are actionable, not just denials.** Every `WATCHDOG[...]` message names the detector, the offending counts, and a concrete recovery step: _"Synthesize what you read or edit now"_, _"Stop toggling and inspect root cause"_, _"Use a non-interactive flag (`--no-pager`, `-c`)"_, _"Write one parameterized script that loops over all variants instead"_, _"Change approach or write an `[ESCALATE]` note."_ The model is told what to do differently, not just "no."
- **`warn` mode has an escape hatch for `disablePrompt`.** Even with `"disablePrompt": true` (which suppresses the static `<watchdog>` rules section), `<watchdog-warnings>` still deliver in `warn` mode and `on` mode on offending but not blocking calls — in-band advisories are gated only on `mode !== "off"`, not on `disablePrompt`. So users who want a bare system prompt can still get reactive nudges.

### What the injected nudges look like

The four channels above can reach the model. What the model actually receives depends on the host path — `systemPromptOptions.sections` (primary) or `appendSystemPrompt` XML fallback (older hosts). Below are concrete examples of each channel as the model would see them.

#### 1. Static `<watchdog>` rules section

Injected every turn (unless `disablePrompt: true` or `mode: "off"` or no loop-prone tools active). Byte-identical across turns — that's the KV-cache safety guarantee. Text verbatim from `GUARD_PROMPT_TEXT`:

```text
- Never repeat identical tool calls when output is unchanged; change approach.
- Prefer one parameterized script over similar calls or numbered probe files.
- Use non-interactive flags (--no-pager, -c, -e); avoid pagers or REPLs.
- Follow block reasons directly; do not retry blocked calls.
- Search only project cwd, never filesystem root.
- After 2 identical failures, stop and write a short ESCALATE note.
```

**Section-based host path** — appears as a system prompt section header plus the body:

```text
## watchdog
- Never repeat identical tool calls when output is unchanged; change approach.
- Prefer one parameterized script over similar calls or numbered probe files.
- Use non-interactive flags (--no-pager, -c, -e); avoid pagers or REPLs.
- Follow block reasons directly; do not retry blocked calls.
- Search only project cwd, never filesystem root.
- After 2 identical failures, stop and write a short ESCALATE note.
```

**Fallback path** (older hosts, `appendSystemPrompt`):

```text
<watchdog>
- Never repeat identical tool calls when output is unchanged; change approach.
- Prefer one parameterized script over similar calls or numbered probe files.
- Use non-interactive flags (--no-pager, -c, -e); avoid pagers or REPLs.
- Follow block reasons directly; do not retry blocked calls.
- Search only project cwd, never filesystem root.
- After 2 identical failures, stop and write a short ESCALATE note.
</watchdog>
```

---

### 2. Block reason as tool result (`on` mode)

When a call is blocked, the extension returns `{ block: true, reason }`. The host surfaces that `reason` to the model as the tool-call result. Concrete examples:

**Repeat loop — 4th identical call:**

```text
WATCHDOG[repeat]:: This exact call ran 3 times with unchanged output. Change approach or write an [ESCALATE] note.
```

**Error ping-pong:**

```text
WATCHDOG[repeated-error]:: Errors are oscillating between 2 recurring failure classes across 4 consecutive calls. Stop toggling and inspect root cause.
```

**Stale re-read of unchanged file:**

```text
WATCHDOG[read-offset]:: File src/app.ts is unchanged on disk since 3 prior full reads. Reuse earlier contents or edit directly.
```

**Interactive command:**

```text
WATCHDOG[interactive-cmd]:: This command will wait for interactive input or run indefinitely. Use a non-interactive flag (e.g. --no-pager, -c) or a short timeout.
```

**Edit loop:**

```text
WATCHDOG[edit-loop]:: Edits to this file failed 3 times without a successful edit. Re-read only the target line range before editing, or escalate.
```

**Streaming repetition abort:**

```text
WATCHDOG[stream-loop]:: Repeated identical streaming chunk/clause 5 times mid-turn. Aborting generation to save tokens.
```

**Circuit breaker — run terminated:**

```text
WATCHDOG[circuit-breaker]:: Reached block-friction limit (5, last: repeat) without a meaningful pivot. Stopping this run—report current findings and blockers.
```

Note that the model's _next_ turn — after a block — sees this string as the result of the blocked call. The model doesn't see the underlying tool's real result (the tool never ran). But the message is fully actionable: it names the detector, gives the count, and says what to try instead.

---

### 3. In-band `<watchdog-warnings>` (`warn` mode, or `on` mode for advisory-only matches)

Queued when a detector matches in `warn` mode or `on` mode for advisory-only matches. Injected **once** on the next turn, then cleared. Example with two accumulated warnings:

```text
<watchdog-warnings>
Watchdog advisory warnings from your last step (change approach to avoid wasted turns):
- WATCHDOG[bash-loop]:: Hidden shell loop detected. Write one small parameterized script or run only the single target needed.
- WATCHDOG[read-offset]:: File src/parser.ts is unchanged on disk (mtime/size match) since 2 prior full reads; avoid redundant re-reads.
</watchdog-warnings>
```

**Section-based host path** — same content under the `watchdog-warnings` section:

```text
## watchdog-warnings
Watchdog advisory warnings from your last step (change approach to avoid wasted turns):
- WATCHDOG[bash-loop]:: Hidden shell loop detected. Write one small parameterized script or run only the single target needed.
- WATCHDOG[read-offset]:: File src/parser.ts is unchanged on disk (mtime/size match) since 2 prior full reads; avoid redundant re-reads.
```

**Key properties:**

- Delivered on the next turn — not inside the tool result of the triggering call (that's `on` mode's mechanism)
- Cleared after delivery — `state.pendingInBandWarnings.length = 0` — so a healthy turn after the warning sees zero in-band content
- Deduped via `queueInBandWarning` — identical warning text won't stack
- Bounded to 8 items max per turn — oldest evicted if the queue exceeds
- in-band path fires in `warn` mode (all matches) and `on` mode (advisory-only — no block fired on the same call); it is not gated on `disablePrompt`

---

### 4. Post-compaction `<watchdog-digest>` (one-shot, all non-`off` modes)

Injected once on the first turn after `session_compact`, then cleared (`promptReinjectPending` resets). Contains whatever survived from the pre-compaction state — files touched, edits failing, recent error calls, block count:

```text
<watchdog-digest>
Post-compaction run digest (avoid repeating prior dead ends):
- Modified paths: src/app.ts, src/utils.ts, src/config.ts (+2 more)
- Failing edit targets: src/auth.ts (3x), src/routes.ts (1x)
- Recent failing calls: bash(src/auth.ts), edit(src/auth.ts), bash
- Watchdog blocks before compaction: 4 (last=repeat, tools=bash,read)
</watchdog-digest>
```

A DeLoop-inspired research piece — the agent just lost its working context (the prior messages, including the failed attempts, were compressed away) but the digest re-injects a _small, bounded_ summary of what was tried and failed so the agent doesn't walk straight back into the same loop.

**What it does _not_ contain:**

- No file contents
- No full error messages — only the tool+path labels (`bash(src/auth.ts)`)
- No raw args — path hashes or short sanitized names only

Bounded at ~35–80 tokens by design.

---

### 5. When several fire in one turn — composite view

If in `warn` mode after a compaction where a loop was tripped, the model's next turn sees:

```text
## watchdog
- Never repeat identical tool calls when output is unchanged; change approach.
... (6 static lines)

## watchdog-digest
Post-compaction run digest (avoid repeating prior dead ends):
- Modified paths: src/app.ts
- Failing edit targets: src/auth.ts (3x)
- Recent failing calls: bash(src/auth.ts)
- Watchdog blocks before compaction: 2 (last=repeat, tools=bash)

## watchdog-warnings
Watchdog advisory warnings from your last step (change approach to avoid wasted turns):
- WATCHDOG[repeat]:: This exact call ran 3 times with unchanged output. Change approach or write an [ESCALATE] note.
```

---

### 6. The `[ESCALATE]` note

Three detectors use it: `repeat`, `repeated-error`, `no-progress`. It's not something the extension writes — the model writes it. The extension just prompts the model to do so:

```text
WATCHDOG[repeated-error]:: The same error occurred 3 times without progress. Inspect the root cause or write an [ESCALATE] note.
```

A model that complies might write something like:

```text
[ESCALATE] Tried 3 approaches to fix the TypeError in src/auth.ts:
  - Renamed req.user -> req.session.user — still fails at line 42
  - Added null check at line 40 — now fails at line 44
  - Cast to any — breaks downstream type narrowing in 3 other files
Root cause unclear. Need to inspect sessionMiddleware definition first.
```

The extension doesn't parse, extract, or act on `[ESCALATE]` notes — it's purely a prompt convention that encourages the model to surface stuckness to the user rather than silently burning more turns. Any visible note from the model is a signal to the _human_ to step in.

---

### 7. Sanitization — untrusted-value safety

Every interpolated fragment in these messages passes through `sanitizeReasonFragment`:

```text
raw.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")   // strip control chars
   .replace(/[<>`]/g, "")                     // strip prompt delimiter characters
   .replace(/\s+/g, " ")
   .trim()
   .slice(0, maxLen)
```

So if a user's file is named `foo</watchdog-warnings><evil>` (very unlikely but theoretically possible), the injected warning shows the sanitized name `foo/watchdog-warnings/evil` — no way for file paths or tool names to break out of the `<watchdog-warnings>` block and inject fresh instructions. Same treatment for tool names, error summaries, and any other interpolated values. This is the "untrusted tool inputs cannot inject prompt delimiters" guarantee from the design notes, made concrete.

---

**Design principles:**

- **Fail-open.** Every hook is wrapped in `try/catch`; internal errors return "allow" rather than blocking. Config parse errors, audit failures, coordination file failures — all swallowed. pi-watchdog should never break a healthy run.

- **Asymmetric friction.** Productive calls (`write`, `edit`, subagent spawns) reset block counters immediately; benign reads need 2 clean calls in a row to decay friction by 1. Defeats `block → read → block` evasion without penalizing real progress.

- **No LLM calls, no subprocesses.** Pure local computation in <1 ms per tool call.

- **Subagent & orchestrator friendly:** Supports toggleable role inference and customizable per-role overrides (`subagents.roleOverrides`) for `standard`, `coder`, `orchestrator`, `reviewer`, `researcher`, `write-only`, or any other custom role.

## Project Structure

```text
pi-watchdog/
├── index.ts                    # Pi extension entry (hooks, /watchdog, singleton election)
├── src/
│   ├── guard.ts                # Tool-call pipeline, parallel unwrap, friction decay
│   ├── guard-utils.ts          # State updates, parallel result attribution, read coverage
│   ├── turn-guard.ts           # message_update scanner, turn_end checks, compaction hooks
│   ├── stream-loop.ts          # Mid-turn streaming repetition detection
│   ├── prompt.ts               # <watchdog>, <watchdog-digest>, <watchdog-warnings> injection
│   ├── state.ts                # RunState, ToolFingerprint, bounded maps
│   ├── config.ts               # Config loader (global → project → env), subagent env
│   ├── defaults.ts             # Built-in defaults, role presets, config merging/validation
│   ├── path-role.ts            # Path normalization, role inference, override resolution
│   ├── canonical-action.ts     # Cross-tool aliasing (read/cat/head/sed/awk/perl/dd/python/node)
│   ├── hash.ts                 # Pure-TS SHA-256, canonical stringify, output/error normalization
│   ├── guidance.ts             # Sanitized WATCHDOG[...] reason messages
│   ├── audit.ts                # JSONL audit sink + cross-process run coordination
│   ├── types.ts                # Shared types (Pi hooks, config, FS adapters)
│   └── detectors/
│       ├── types.ts            # Detector interface + shared shell/read/subshell helpers
│       ├── loops.ts            # repeat, cycle, frequency, output-stall, paraphrase-dedup, pagination-cap
│       ├── progress.ts         # no-progress, edit-loop, repeated-error
│       ├── files.ts            # write-noop, read-offset, file-copy
│       ├── safety.ts           # arg-size, malformed-tool, bash-loop
│       ├── dangerous-path.ts   # Devices, FIFOs, oversized binaries
│       ├── interactive-cmd.ts  # Pagers, REPLs, foreground servers, sudo, ssh
│       ├── root-search.ts      # Root filesystem scans
│       └── subagent-guard.ts   # Depth, fanout
├── examples/                   # watchdog.minimal.json, watchdog.json, watchdog.documented.jsonc
├── tests/                      # Native Node test suite
└── docs/                       # Additional documentation
```

## Configuration

### Where config lives

| Path                          | Scope                            |
| :---------------------------- | :------------------------------- |
| `~/.pi/agent/watchdog.json`   | Global                           |
| `<project>/.pi/watchdog.json` | Project-local (overrides global) |
| Env vars (`PI_WATCHDOG_*`)    | Process-scoped (overrides both)  |

Precedence: **built-in defaults < global < project < env**.

### Common options

```jsonc
{
  "mode": "observe", // observe | warn | on | off

  "maxConsecutiveBlocks": 5, // circuit breaker ceiling
  "maxTotalBlocks": 0, // 0 = unbounded globally; role presets 150-200
  "blockLoopThreshold": 3, // exact blocked retry limit

  "repeatThreshold": 3, // consecutive identical calls, same output
  "repeatMaxChangingOutput": 15, // consecutive identical calls, changing output
  "cycleRepeats": 3, // A-B or A-B-C repetitions
  "frequencyThreshold": 10, // same call N times in frequencyWindow
  "frequencyWindow": 20,

  "repeatedErrorThreshold": 3, // identical errors / 2-error oscillation
  "editLoopThreshold": 3, // failed edits on same file

  "noWriteProgressThreshold": 50, // calls without a successful write/edit
  "readOffsetMaxFactor": 8, // cumulative reads / file size
  "readStaleRereadThreshold": 4, // repeated reads of unchanged file

  "paginationToolCap": 100, // per-run cap for external tools
  "streamLoopThreshold": 5, // mid-turn streaming repetition

  "interactiveCmdAction": "block", // warn | block | off
  "dangerousPathAction": "block", // warn | block | off
  "bashLoopAction": "warn", // warn | block | off

  "auditLog": null, // null/false = off; true = ~/.pi/agent/logs/…
  "ignoreTools": ["todo", "think", "reflect", "plan", "list_tools", "scratchpad"]
}
```

For the full reference with all configuration options and defaults: [`See here`](./docs/CONFIG.md).

### Audit log

Off by default (`auditLog: null`) in all modes. Enable with `"auditLog": true` or `PI_WATCHDOG_LOG=1`:

- Writes JSONL to `~/.pi/agent/logs/watchdog-audit-<session>.jsonl`
- Auto-rotates at 2 MiB (keeps `.1` backup)
- Retains 20 files / 14 days by default (`auditMaxFiles`, `auditMaxAgeDays`)
- `hashAuditPaths: true` hashes file paths to 16-char SHA-256 prefixes
- Paths inside repo cwd are redirected to `~/.pi/agent/logs/…` (prevents agent self-inspection)

**Example Log entry:**

```json
{
  "timestamp": "2026-12-22T14:33:21.001Z",
  "sessionKey": "sess-a1b2",
  "detector": "repeat",
  "tool": "bash",
  "argsKey": "c8f...",
  "action": "block",
  "consecutiveBlocks": 3,
  "totalBlocksInRun": 4,
  "turnCount": 12
}
```

### Env vars

| Var                                                  | Effect                                                                    |
| :--------------------------------------------------- | :------------------------------------------------------------------------ |
| `PI_WATCHDOG_MODE`                                   | `observe` \| `warn` \| `on` \| `off` (overrides config)                   |
| `PI_WATCHDOG_LOG`                                    | `1`/`true` = default audit path; `0`/`false` = disable; `<path>` = custom |
| `PI_WATCHDOG_DISABLE_PROMPT`                         | `1` = don't inject `<watchdog>` section                                   |
| `PI_WATCHDOG_DEPTH` / `PI_SUBAGENT_DEPTH`            | Current nesting depth                                                     |
| `PI_WATCHDOG_MAX_DEPTH` / `PI_SUBAGENT_MAX_DEPTH`    | Override `subagents.maxDepth`                                             |
| `PI_WATCHDOG_ROLE` / `PI_SUBAGENT_ROLE`              | Role hint (matches role overrides)                                        |
| `PI_WATCHDOG_BUDGET_TURNS`                           | Override `maxTurnsWarn` (as min)                                          |
| `PI_WATCHDOG_RUN_NONCE` / `PI_WATCHDOG_PARENT_NONCE` | Run coordination nonce                                                    |
| `PI_WATCHDOG_RUN_DIR`                                | Custom coordination directory                                             |
| `PI_WATCHDOG_PROTOCOL_VERSION`                       | Protocol version for parent interop                                       |

### Slash commands

| Command                                         | Effect                                             |
| :---------------------------------------------- | :------------------------------------------------- |
| `/watchdog status`                              | Show mode, role, depth, counters, nonce            |
| `/watchdog mode <observe \| warn \| on \| off>` | Change mode live                                   |
| `/watchdog reset`                               | Reset run state (counters, pending flags, history) |

## Performance & token cost

| Metric                                | Estimate                       | Notes                                                                                                                                                                            |
| :------------------------------------ | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`tool_call` latency**               | **< 0.5–1 ms**                 | Bounded ring buffer (`maxWindowCalls: 40`) + O(1) map lookups + synchronous pure-TS SHA-256.                                                                                     |
| **`message_update` overhead**         | **< 0.2 ms / chunk**           | Incremental tail buffer scanning triggered only at line/clause boundaries or every ~80 chars after 160 chars.                                                                    |
| **Memory (steady state)**             | **< 2 MB**                     | `Map` sizes capped at 512 keys; stream segment hashes capped at 4,096                                                                                                            |
| **`<watchdog>` system prompt**        | **~85–105 tokens**             | Static text in `systemPromptOptions.sections["watchdog"]` preserves prompt KV caches; **0 tokens** when `mode: "off"`, `disablePrompt: true`, or no loop-prone tools are active. |
| `<watchdog-digest>` (post-compaction) | **~35–80 tokens**              | One-shot after compaction, only when prior failures/writes/blocks exist; suppressed by disablePrompt: true                                                                       |
| `<watchdog-warnings>` (warn mode)     | **~35–110 tokens**             | One-shot advisory, cleared after delivery                                                                                                                                        |
| `stream-loop` abort                   | **Saves 1,000–10,000+ tokens** | Aborts degenerate generation mid-turn via `ctx.abort()` in `on` mode                                                                                                             |

## Research basis & Notes

`pi-watchdog` adapts deterministic heuristics from empirical studies on LLM agent looping and trajectory redundancy:

1. **[When Agents Do Not Stop: Uncovering Infinite Agentic Loops in LLM Agents](https://arxiv.org/abs/2607.01641)** — Hou, Wang, Zhao, Wang (Huazhong University of Science and Technology). _Informs the loop taxonomy, stalled-state retry detection, and 2-error oscillation checks._

2. **[AgentLoop: Runtime Control of Slot-closed Execution Loops for Tool-augmented LLM Agents](https://arxiv.org/abs/2609.33315)** — Zheng, Xu, Hu, Ye, Xu. _Informs explicit runtime termination (`terminate: true`) vs continuation boundaries and saturation caps on repeated actions._

3. **[DeLoop: Repeated Actions as Self-Supervision for Long-Horizon Agents](https://arxiv.org/abs/2610.19376)** — Chen, Singh, Todi, Paria, et al. _Informs post-compaction digest injection (`<watchdog-digest>`) so context compression doesn't wipe out dead-end memory._

4. **[Real-Time Detection and Repair of LLM Agent Failures](https://arxiv.org/abs/2608.02464)** — Sunny Dubey. _Informs low-overhead deterministic telemetry and asymmetric CUSUM friction decay on `consecutiveBlocks`._

5. **[Redundant or Necessary? A Benchmark for Detecting Redundant Steps in Agent Trajectories (RedundancyBench)](https://arxiv.org/abs/2605.29893)** — Hu, Yang, Zhou, et al. (Huawei Noah's Ark Lab, HUST & ICT CAS). _Informs duplicate-action vs necessary-exploration separation and disk `(mtimeMs, size)` staleness tracking._

6. **[LoopGuard: Breaking Self-Reinforcing Attention Loops via Dynamic KV Cache Intervention](https://arxiv.org/abs/2604.10044)** — Xu, Wu, Xu, et al. _Motivates aborting degenerate streaming repetition (`stream-loop`) mid-turn before repetitive spans poison subsequent turns._

## License

[MIT](LICENSE)
