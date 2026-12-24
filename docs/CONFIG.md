## pi-watchdog Configuration Reference

### Where config lives

| Path                                 | Scope          | Precedence  |
| ------------------------------------ | -------------- | ----------- |
| Built-in defaults (`DEFAULT_CONFIG`) | Always present | 1 (lowest)  |
| `~/.pi/agent/watchdog.json`          | Global         | 2           |
| `<project>/.pi/watchdog.json`        | Project-local  | 3           |
| `PI_WATCHDOG_*` env vars             | Process        | 4 (highest) |

Config files are plain JSON (or JSONC with comments if your host parses it — Pi's loader accepts both). All fields are optional; omitted fields inherit the next layer down. Config is re-read at session start and watched for mid-session tampering (warns but retains startup policy).

**Validation:** invalid values are rejected with a warning and fall back to the previous value. Unknown keys are silently ignored. There is no strict schema error — the extension stays fail-open.

## Full configuration reference

Annotated outline of every option, grouped by concern. Copy the skeleton and delete what you don't need.

### Modes

```jsonc
{
  // "observe" (default) | "warn" | "on" | "off"
  //   observe: detectors run, host notified, never blocks; nothing persists unless auditLog is set
  //   warn:    same as observe, plus one-shot <watchdog-warnings> injected into the next agent turn
  //   on:      enforce blocks, mid-turn stream abort, escalation & circuit breaker;
  //            advisory-only warnings (bash-loop warn action, read-offset warn-tier) also queue
  //            one-shot <watchdog-warnings> nudges when no block occurs on that call
  //   off:     disable everything (prompt injection, startup warning, all detectors)
  "mode": "observe",

  // Suppress the one-time startup notice in observe/warn modes.
  // Useful when you intentionally run audit-only and don't want a reminder each session.
  "disableStartupWarning": false,

  // Suppress automatic host UI notifications (`ctx.ui.notify` alerts, warnings, startup blurbs, config
  // tamper notices, and block/terminate messages). Default false (notifications enabled).
  // Does not suppress blocking, in-band `<watchdog-warnings>` nudges, audit logging, or explicit
  // `/watchdog` slash-command replies.
  "disableNotifications": false,

  // Suppress prompt-injected content via systemPromptOptions.sections. Currently this disables BOTH:
  //   - the static <watchdog> rules section (~85-105 tokens, injected every turn)
  //   - the one-shot post-compaction <watchdog-digest> (~35-80 tokens, injected once after
  //     session_compact when prior failures/writes/blocks exist, then cleared)
  // Keeping this false prevents loops upfront at modest fixed prompt cost.
  // Note: transient <watchdog-warnings> deliver even with disablePrompt: true — that channel
  // is not gated on disablePrompt. It fires in "warn" mode (all matches) and in "on" mode
  // for advisory-only matches where no block occurred on the same call.
  "disablePrompt": false
}
```

### Escalation & circuit breaker

```jsonc
{
  // Terminate run when consecutive blocks reach this ceiling (0 = disabled).
  // Uses asymmetric friction: writes/edits/subagent spawns reset immediately;
  // benign reads need 2 clean calls in a row to decay friction by 1.
  "maxConsecutiveBlocks": 5,

  // Total blocks across the entire run (non-consecutive included). Terminate at ceiling.
  // Default 0 = unbounded globally. Long-running coder/write-only set 150; orchestrator 200.
  "maxTotalBlocks": 0,

  // Terminate immediately if the exact same blocked tool+args retries this many times
  // in a run (0 = disabled). Catches strict retry loops that dodge consecutive-block detection.
  "blockLoopThreshold": 3
}
```

### Loop detection

```jsonc
{
  // Sliding window size of retained calls. Bounds memory; also the base for frequencyWindow.
  "maxWindowCalls": 40,

  // Consecutive identical tool+args with UNCHANGED output: allow N, block N+1.
  // Set to 0 to disable. Valid: 0 or integer >= 2.
  "repeatThreshold": 3,

  // Hard ceiling for consecutive identical NON-polling calls even when outputs change.
  // Polling tools use subagents.pollingMaxRepeats instead.
  // Set to 0 to disable.
  "repeatMaxChangingOutput": 15,

  // Full A-B (period 2) or A-B-C (period 3) cycle repetitions before blocking.
  // Set to 0 to disable.
  "cycleRepeats": 3,

  // Same tool+args appearing this many times within frequencyWindow calls: block.
  // Set to 0 to disable.
  "frequencyThreshold": 10,

  // Sliding window evaluated by the frequency detector (integer >= 4).
  "frequencyWindow": 20,

  // Distinct read/search calls returning identical non-trivial output: block at threshold.
  // Set to 0 to disable.
  "outputStallThreshold": 3,

  // Minimum output character length for output-stall to consider a match.
  // Skips short acknowledgements and empty hits.
  "minOutputLength": 64,

  // Cross-tool aliasing: normalize read(f) == cat f == head f == sed -n == awk == perl == dd == python/node one-liners.
  // Makes repeat/cycle/frequency catch tool-switching spin loops.
  "crossToolAliasing": true,

  // Per-tool count cap for non-write/non-polling tools (pagination-cap).
  // Core local tools (read, write, edit, bash) are excluded — governed by read-offset.
  // 0 = disable the count cap (non-monotonic backwards-offset loops still caught).
  "paginationToolCap": 100,

  // Normalized whitespace/punctuation dedup for search/query calls (opt-in).
  // Disabled to avoid false positives on intentional minor query variations.
  "paraphraseDedup": false
}
```

### Error & edit recovery

```jsonc
{
  // Identical normalized errors OR strict 2-class oscillation E1 <-> E2 across edit chains.
  // Oscillation window = max(4, repeatedErrorThreshold + 1).
  // 3-class patterns (E1 <-> E2 with occasional E3) are NOT detected; raise threshold to widen.
  // Set to 0 to disable.
  "repeatedErrorThreshold": 3,

  // Failed edit/write calls on the same normalized path before blocking.
  // Set to 0 to disable.
  "editLoopThreshold": 3,

  // Non-write/non-edit calls since last successful write/edit before blocking.
  // Read-only bash (cat, grep, git status) counts; non-read-only bash (sed -i, redirects)
  // is NEUTRAL — neither increments nor resets. Only successful write/edit resets.
  // 0 = disabled. Reviewer/researcher/write-only/orchestrator presets set 0.
  "noWriteProgressThreshold": 50
}
```

### File & exploration waste

```jsonc
{
  // Cumulative bytes read / file size before blocking redundant offset chunking.
  // Tracks disk (mtimeMs, size); resets on external changes or compaction.
  // 0 = disable factor check independently of readStaleRereadThreshold.
  "readOffsetMaxFactor": 8,

  // Repeated full reads or identical slice reads of an unchanged file.
  // Warns at threshold-1 (when >= 3), blocks at threshold. Default 4: warn 3rd, block 4th.
  // Set to 0 to disable.
  "readStaleRereadThreshold": 4,

  // Numbered sibling files (probe1.ts, probe2.ts, probe3.ts) before blocking new writes.
  // 0 = disabled (default) to avoid false positives on numbered files. >= 2 to enable.
  "fileCopyThreshold": 0,

  // Number of prior content hashes retained per file path.
  // Detects no-op writes and A->B->A->B ping-pong.
  "writeOscillationHistory": 6
}
```

### TTY hang & input safety

```jsonc
{
  // Interactive pagers, REPLs, foreground servers, sudo without -n, ssh without BatchMode.
  // Note: sudo without -n is flagged even with -y subcommand flags (sudo itself can prompt).
  // "warn" | "block" | "off"
  "interactiveCmdAction": "block",

  // Special devices (/dev/random, FIFOs), >maxReadFileBytes binaries.
  // "warn" | "block" | "off"
  "dangerousPathAction": "block",

  // Top-level shell for/while/until loops in bash.
  // "warn" (notify only) | "block" (hard block in "on" mode) | "off"
  "bashLoopAction": "warn",

  // Max file size for a full read without limit/lines slicing (5 MiB).
  // 0 = disable size checks.
  "maxReadFileBytes": 5242880,

  // Max serialized tool input size (512 KiB). Blocks bloated writes/args early.
  // 0 = disable.
  "maxArgBytes": 524288,

  // Check active selectedTools registry (when reported) to catch hallucinated tool names.
  "validateToolNames": true
}
```

### Mid-turn & turn-end guards

```jsonc
{
  // Mid-turn stream-loop: abort if the same normalized sentence/line
  // (>= 44 chars, >= 6 words) repeats this many times in one streaming message.
  // 0 = disable.
  "streamLoopThreshold": 5,

  // Identical normalized thinking blocks (>= 64 chars) repeated across turns.
  // Blocks the next tool call in "on" mode; warns in "warn". 0 = disable.
  "reasoningLoopThreshold": 3,

  // Consecutive turns with empty or identical non-tool text. 0 = disable.
  "emptyTurnThreshold": 3,

  // Context compactions without a successful write/edit.
  // Global default 0 so review/research/standard sessions never trip.
  // Long-running presets: coder=5, write-only=5, orchestrator=8.
  // Non-read-only bash does NOT reset this — only successful write/edit does.
  "compactionThrashThreshold": 0,

  // One-time soft turn-count warning on turn_end (never hard-blocks). 0 = disable.
  "maxTurnsWarn": 0,

  // One-time soft elapsed-time warning (ms) on turn_end. 0 = disable.
  // Built-in long-running role presets set 1800000 (30 min).
  "maxElapsedMsWarn": 0
}
```

### Tool exemptions & detectors

```jsonc
{
  // Detector IDs to disable globally (supports "*" wildcard).
  // Applies to all tool-call detectors, escalation guards (block-loop, run-block-budget),
  // and turn/stream checks (stream-loop, reasoning-loop, empty-turn, compaction-thrash).
  // Does NOT disable external-cancel (parent orchestrator abort signal).
  "disableDetectors": [],

  // Tool names completely bypassed by all detectors.
  // Ideal for non-looping planner/meta tools.
  "ignoreTools": ["todo", "think", "reflect", "plan", "list_tools", "scratchpad"]
}
```

### Audit log

```jsonc
{
  // Opt-in JSONL audit log. Always off by default in all modes; enable explicitly.
  //   null / false (default): disabled
  //   true: ~/.pi/agent/logs/watchdog-audit-<session>.jsonl
  //   "<path>": custom path (paths inside repo cwd redirect to ~/.pi/agent/logs/...)
  "auditLog": null,

  // Hash file paths to 16-char SHA-256 prefixes in audit entries.
  "hashAuditPaths": true,

  // Rotate to .1 when file exceeds this size (default 2 MiB).
  "auditMaxBytes": 2097152,

  // Retain this many session files (oldest excess + .1 backups pruned on open).
  // 0 = no count cap.
  "auditMaxFiles": 20,

  // Retain files this many days. 0 = no age cap.
  "auditMaxAgeDays": 14
}
```

### Subagent configuration

```jsonc
{
  "subagents": {
    // Enable depth/fanout guards, role inference, and hybrid coordination.
    "enabled": true,

    // Maximum recursion depth. Blocks spawns at depth >= maxDepth.
    // 0 = root; 3 = allows three levels of nesting.
    "maxDepth": 3,

    // Max subagent spawn calls (including batch arrays) within fanoutWindow.
    // Everyday default 6; orchestrator preset raises to 8. 0 = disable.
    "fanoutThreshold": 6,

    // Sliding window for fanout burst detection.
    "fanoutWindow": 12,

    // Elevated consecutive/frequency repeat ceiling for pollingTools (e.g. subagent_status).
    // Everyday default 20; orchestrator preset 30. 0 = disable.
    "pollingMaxRepeats": 20,

    // Role resolution strategy:
    //   "auto": explicit hint -> roleOverrides key -> built-in aliases -> toolset inference -> "standard"
    //   explicit: pin any built-in role ("standard" | "coder" | "orchestrator" | "reviewer"
    //             | "researcher" | "write-only") or custom key defined in roleOverrides
    "roleBehavior": "auto",

    // Enable toolset-based fallback role inference when no explicit hint matches.
    // Set false to only trust pinned roleBehavior or explicit hints (else "standard").
    "inferRoleFromTools": true,

    // Tool names for read/search toolset inference.
    "readTools": ["read", "grep", "find", "ls"],

    // Tool names for write/edit toolset inference.
    "writeTools": ["write", "edit"],

    // Tool names recognized as spawning subagents (depth & fanout checked).
    "subagentTools": ["subagent", "task", "spawn_agent", "delegate"],

    // Tool names recognized as async status polling (higher repeat tolerance).
    "pollingTools": ["subagent_status", "subagent_wait", "subagent_poll", "subagent_list"],

    // Orchestrator coordination tools exempt from loop/progress detectors.
    // Safety-core detectors still run on these.
    "exemptTools": ["subagent_reply", "subagent_steer", "subagent_stop", "subagent_resume"],

    // Per-tool detector exemptions. Wildcard "*" protects the 7 safety-core detectors:
    // arg-size, malformed-tool, dangerous-path, interactive-cmd, root-search,
    // subagent-depth, subagent-fanout.
    // Explicit detector IDs are honored (escape hatch for safety-core too).
    "exemptDetectorsByTool": {
      "subagent": ["no-progress", "output-stall"],
      "task": ["no-progress", "output-stall"],
      "spawn_agent": ["no-progress", "output-stall"],
      "delegate": ["no-progress", "output-stall"],
      "subagent_status": ["no-progress", "output-stall"],
      "subagent_wait": ["no-progress", "output-stall"],
      "subagent_poll": ["no-progress", "output-stall"],
      "subagent_list": ["no-progress", "output-stall"]
    },

    // Per-role overrides. See "Roles & role overrides" below.
    "roleOverrides": {
      "standard": {},
      "coder": {
        "noWriteProgressThreshold": 100,
        "compactionThrashThreshold": 5,
        "paginationToolCap": 200,
        "readOffsetMaxFactor": 12,
        "maxTotalBlocks": 150,
        "maxElapsedMsWarn": 1800000,
        "exemptDetectors": []
      },
      "orchestrator": {
        "noWriteProgressThreshold": 0,
        "compactionThrashThreshold": 8,
        "pollingMaxRepeats": 30,
        "fanoutThreshold": 8,
        "maxTotalBlocks": 200,
        "maxElapsedMsWarn": 1800000,
        "exemptDetectors": ["no-progress"]
      },
      "reviewer": {
        "noWriteProgressThreshold": 0,
        "compactionThrashThreshold": 0,
        "paginationToolCap": 200,
        "readOffsetMaxFactor": 12,
        "maxElapsedMsWarn": 1800000,
        "exemptDetectors": ["no-progress", "write-noop", "edit-loop", "file-copy"]
      },
      "researcher": {
        "noWriteProgressThreshold": 0,
        "compactionThrashThreshold": 0,
        "paginationToolCap": 200,
        "readOffsetMaxFactor": 12,
        "maxElapsedMsWarn": 1800000,
        "exemptDetectors": ["no-progress"]
      },
      "write-only": {
        "noWriteProgressThreshold": 0,
        "compactionThrashThreshold": 5,
        "maxTotalBlocks": 150,
        "maxElapsedMsWarn": 1800000,
        "exemptDetectors": ["no-progress", "edit-loop", "read-offset"]
      }
    },

    // Enable atomic run summaries & cancel sentinels under ~/.pi/agent/logs/runs/<nonce>/.
    // Required for cross-process coordination with sibling subagents.
    "sharedRunFiles": true
  }
}
```

---

## Examples

#### 1. Minimal enforcement

Turn on blocking, nothing else:

```json
{ "mode": "on" }
```

#### 2. Gradual rollout (observe → warn → on)

```json
{
  "mode": "observe",
  "auditLog": true
}
```

Run for a week, review the audit log, then bump `mode` to `"warn"` for another week, then `"on"`.

#### 3. Warn-only (safe nudge, no blocking)

Model gets advisory feedback without hard blocks:

```json
{
  "mode": "warn",
  "auditLog": true
}
```

Good for users who want the extension to _steer_ the model without hard-blocking calls that might be legitimate.

#### 4. Long-running coder session

Presets tuned for multi-hour refactors. `coder` role is inferred automatically, but pinning it makes the intent explicit:

```json
{
  "mode": "on",
  "subagents": {
    "roleBehavior": "coder",
    "roleOverrides": {
      "coder": {
        "noWriteProgressThreshold": 150,
        "compactionThrashThreshold": 8,
        "paginationToolCap": 300,
        "maxTotalBlocks": 250,
        "maxElapsedMsWarn": 3600000
      }
    }
  }
}
```

#### 5. Read-only review / research workflow

No writes expected, so `no-progress` and `edit-loop` are useless:

```json
{
  "mode": "on",
  "subagents": {
    "roleBehavior": "reviewer",
    "roleOverrides": {
      "reviewer": {
        "readOffsetMaxFactor": 15,
        "paginationToolCap": 400
      }
    }
  }
}
```

#### 6. Orchestrator running many subagents

Loosen polling tolerance and fanout, raise block budget:

```json
{
  "mode": "on",
  "subagents": {
    "roleBehavior": "orchestrator",
    "fanoutThreshold": 12,
    "pollingMaxRepeats": 60,
    "roleOverrides": {
      "orchestrator": {
        "compactionThrashThreshold": 10,
        "maxTotalBlocks": 400
      }
    }
  }
}
```

#### 7. Bash-heavy workflow (sed/patch edits, no write tool)

Bash edits are neutral for `no-progress`, but a read-only workflow can still hit the counter:

```json
{
  "mode": "on",
  "noWriteProgressThreshold": 200,
  "readOffsetMaxFactor": 15
}
```

Or, if your agent uses `bash` for everything and you want `no-progress` disabled entirely:

```json
{
  "mode": "on",
  "noWriteProgressThreshold": 0
}
```

#### 8. Disable specific annoying detectors

If `bash-loop` is firing on legitimate shell loops:

```json
{
  "mode": "on",
  "bashLoopAction": "warn"
}
```

Or disable the detector entirely:

```json
{
  "mode": "on",
  "disableDetectors": ["bash-loop"]
}
```

#### 9. Custom planner/meta tools

If your agent has tools like `think`, `plan`, `sketch`, `outline` that are non-looping:

```json
{
  "mode": "on",
  "ignoreTools": ["todo", "think", "reflect", "plan", "list_tools", "scratchpad", "sketch", "outline"]
}
```

#### 10. Strict / paranoid mode

Aggressive thresholds — for high-cost models or when you've verified the workflow:

```json
{
  "mode": "on",
  "maxConsecutiveBlocks": 3,
  "maxTotalBlocks": 50,
  "repeatThreshold": 2,
  "repeatMaxChangingOutput": 8,
  "cycleRepeats": 2,
  "frequencyThreshold": 5,
  "repeatedErrorThreshold": 2,
  "editLoopThreshold": 2,
  "noWriteProgressThreshold": 25,
  "streamLoopThreshold": 3,
  "auditLog": true
}
```

#### 11. Silent observe (no startup warning)

For users who intentionally run audit-only:

```json
{
  "mode": "observe",
  "auditLog": true,
  "disableStartupWarning": true
}
```

---

### Roles & role overrides

#### How role resolution works

```text
1. Pinned roleBehavior != "auto"              -> that role
2. Role hint (PI_WATCHDOG_ROLE/PI_SUBAGENT_ROLE):
   a. Exact (case-insensitive) key in roleOverrides -> that role
   b. Built-in alias match (implementor->coder, scout->reviewer, etc.) -> that role
   c. Otherwise preserved lowercase -> custom role key
3. inferRoleFromTools == true and active tools exist:
   - has subagent tool       -> orchestrator
   - read-only toolset       -> reviewer
   - write, no edit, no read -> write-only
   - write, no read          -> coder
   - else                    -> standard
4. Fallback -> standard
```

#### Which fields a role override accepts

Every scalar top-level option plus `disableDetectors`, `ignoreTools`, and specific subagent fields:

```jsonc
{
  "subagents": {
    "roleOverrides": {
      "my-role": {
        // Scalar guard options (same names as top-level)
        "mode": "on",
        "noWriteProgressThreshold": 0,
        "readOffsetMaxFactor": 15,
        "paginationToolCap": 200,
        "maxTotalBlocks": 100,
        "maxElapsedMsWarn": 1800000,
        "compactionThrashThreshold": 5,

        // Arrays (empty array [] explicitly overrides base)
        "disableDetectors": [],
        "ignoreTools": ["todo"],
        "exemptDetectors": ["no-progress"],

        // Subagent fields
        "maxDepth": 4,
        "fanoutThreshold": 10,
        "fanoutWindow": 20,
        "pollingMaxRepeats": 40,
        "exemptTools": ["my_custom_tool"],
        "exemptDetectorsByTool": {
          "my_tool": ["no-progress", "output-stall"]
        }
      }
    }
  }
}
```

**Inheritance semantics:**

- Omitted field → inherits from top-level / base subagents config
- `null` → explicitly inherit (useful to override a built-in preset)
- `[]` → explicitly clear to empty list
- Non-null value → overrides

#### Adding a custom role

```json
{
  "subagents": {
    "roleOverrides": {
      "qa-bot": {
        "mode": "on",
        "noWriteProgressThreshold": 0,
        "exemptTools": ["run_e2e_suite"],
        "exemptDetectors": ["no-progress"],
        "maxTotalBlocks": 500
      }
    }
  }
}
```

Activate via:

- `PI_WATCHDOG_ROLE=qa-bot pi …`
- `"roleBehavior": "qa-bot"` in `subagents`

#### Overriding a built-in preset

To make the `standard` role _also_ set `compactionThrashThreshold: 5` (which is normally 0 for standard):

```json
{
  "subagents": {
    "roleOverrides": {
      "standard": {
        "compactionThrashThreshold": 5
      }
    }
  }
}
```

`standard`'s other fields (empty by default) still inherit top-level defaults. Only the specified field changes.

#### Clearing a built-in exemption

```json
{
  "subagents": {
    "roleOverrides": {
      "reviewer": {
        "exemptDetectors": [],
        "noWriteProgressThreshold": 50
      }
    }
  }
}
```

Empty array overrides the built-in `["no-progress", "write-noop", "edit-loop", "file-copy"]` to `[]`. `noWriteProgressThreshold: 50` re-enables the threshold (built-in reviewer sets it to 0 = disabled).

#### Nulling out an inherited value

If a project config sets `maxElapsedMsWarn: 3600000` globally, and you want the `coder` role to inherit it (rather than use the built-in preset's `1800000`):

```json
{
  "subagents": {
    "roleOverrides": {
      "coder": {
        "maxElapsedMsWarn": null
      }
    }
  }
}
```

`null` means "don't override — inherit from base."

---

### Per-tool exemptions

#### `ignoreTools` — bypass everything for this tool

```json
{
  "ignoreTools": ["todo", "think", "sketch"]
}
```

Detectors never see calls to these tools. Best for non-looping planner/meta tools. The safety-core detectors also skip — this is the nuclear option.

#### `exemptTools` (subagent config) — bypass non-safety detectors

```json
{
  "subagents": {
    "exemptTools": ["subagent_reply", "my_coordination_tool"]
  }
}
```

Safety-core detectors (`arg-size`, `malformed-tool`, `dangerous-path`, `interactive-cmd`, `root-search`, `subagent-depth`, `subagent-fanout`) still run. Use for orchestrator coordination tools that legitimately call each other in bursts.

#### `exemptDetectorsByTool` — per-tool, per-detector exemption

```json
{
  "subagents": {
    "exemptDetectorsByTool": {
      "subagent_status": ["no-progress", "output-stall", "repeat"],
      "my_poll_tool": ["*"]
    }
  }
}
```

- `"*"` wildcard → exempts all non-safety-core detectors (7 safety-core always protected)
- Explicit detector IDs → honored per-tool, including for safety-core (escape hatch)

**Detector IDs you can list:**

```text
repeat, cycle, frequency, output-stall, paraphrase-dedup, pagination-cap,
repeated-error, edit-loop, no-progress, write-noop, read-offset, file-copy,
bash-loop, interactive-cmd, dangerous-path, root-search, arg-size, malformed-tool,
subagent-depth, subagent-fanout, block-loop, run-block-budget, external-cancel,
reasoning-loop, empty-turn, compaction-thrash, stream-loop
```

#### `roleOverrides[role].exemptDetectors` — per-role, all tools

```json
{
  "subagents": {
    "roleOverrides": {
      "reviewer": {
        "exemptDetectors": ["no-progress", "write-noop", "edit-loop", "file-copy"]
      }
    }
  }
}
```

Applies to every tool for that role. Supports `"*"` wildcard.

---

### Subagent coordination

When running with external subagent extensions (`pi-subagents`, `pi-orchestration`, etc.), `pi-watchdog` reads these env vars set by the parent process:

| Var                                               | Purpose                                                          |
| :------------------------------------------------ | :--------------------------------------------------------------- |
| `PI_WATCHDOG_DEPTH` / `PI_SUBAGENT_DEPTH`         | Current nesting depth (for `subagent-depth` guard)               |
| `PI_WATCHDOG_MAX_DEPTH` / `PI_SUBAGENT_MAX_DEPTH` | Override `subagents.maxDepth`                                    |
| `PI_WATCHDOG_ROLE` / `PI_SUBAGENT_ROLE`           | Role hint (matched against roleOverrides keys)                   |
| `PI_WATCHDOG_RUN_NONCE`                           | Unique ID for this run's coordination directory                  |
| `PI_WATCHDOG_PARENT_NONCE`                        | Parent run's nonce (for cancel propagation)                      |
| `PI_WATCHDOG_RUN_DIR`                             | Custom coordination directory (default `~/.pi/agent/logs/runs/`) |
| `PI_WATCHDOG_BUDGET_TURNS`                        | Override `maxTurnsWarn` (applied as min with config value)       |
| `PI_WATCHDOG_PROTOCOL_VERSION`                    | Protocol version for parent interop                              |

With `subagents.sharedRunFiles: true` (default), each worker writes an atomic shard to `~/.pi/agent/logs/runs/<nonce>/summary-<worker>.json` and merges into `summary.json` under an advisory lock. A `cancel` sentinel file in that directory causes `external-cancel` to terminate the run.

---

### Environment variables

Config-equivalent overrides (highest precedence):

| var                          | values                               | Effect                                          |
| :--------------------------- | :----------------------------------- | :---------------------------------------------- |
| `PI_WATCHDOG_MODE`           | `observe` \| `warn` \| `on` \| `off` | Override `mode`                                 |
| `PI_WATCHDOG_LOG`            | `1`/`true`                           | `0`/`false` \| `<path>` \| Overrides `auditLog` |
| `PI_WATCHDOG_DISABLE_PROMPT` | `1`/`0`                              | Override `disablePrompt`                        |
| `PI_WATCHDOG_BUDGET_TURNS`   | integer                              | Override `maxTurnsWarn` (as min)                |

Subagent interop variables listed in Subagent coordination.

Invalid values (e.g. `PI_WATCHDOG_MODE=banana`) are ignored with a warning; the config value stands.

---

### Validation & error handling

- **Invalid enum values:** rejected with a warning, previous value retained (e.g. `mode: "banana"` → `mode` stays at previous value)
- **Out-of-range integers:** rejected if outside valid range (e.g. `repeatThreshold: 1` → rejected since valid is 0 or ≥ 2)
- **Type mismatches:** rejected with warning (e.g. `disablePrompt: "yes"` → previous value retained)
- **Unknown keys:** silently ignored (forward-compatible)
- **Config file missing:** uses defaults
- **Config file corrupt JSON:** warning emitted, uses defaults
- **Config file non-object at top level:** warning, uses defaults
- **Config file > 1 MiB:** ignored with warning

**Mid-session tamper detection:** if `~/.pi/agent/watchdog.json`, `.pi/watchdog.json`, or `PI_WATCHDOG_*` env vars change after session start, a `WATCHDOG[config-tamper]` notification fires and the startup policy is retained for that run. An agent cannot disable enforcement by writing to disk or mutating env mid-session.

### Related files

- [`examples/watchdog.documented.jsonc`](./examples/watchdog.documented.jsonc) — Full inline-annotated reference.
