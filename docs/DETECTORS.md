### Detectors reference

Grouped by the problem they solve. Detector IDs are stable and can be listed in `disableDetectors` or `exemptDetectorsByTool`.

#### Loops & repetition (pre-tool-call)

| ID                  | Fires when                                                                  | Default                                                                     |
| :------------------ | :-------------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| `repeat`            | Consecutive identical `tool + args` with unchanged output/error             | `repeatThreshold: 3` (blocks 4th)                                           |
| `repeat` (changing) | Consecutive identical calls even when output changes                        | `repeatMaxChangingOutput: 15`; polling tools use `pollingMaxRepeats: 20/30` |
| `cycle`             | Full period-2 (A-B) or period-3 (A-B-C) repetitions with stable outcomes    | `cycleRepeats: 3`                                                           |
| `frequency`         | Same `tool + args` many times in a sliding window                           | `frequencyThreshold: 10` in `frequencyWindow: 20` calls                     |
| `output-stall`      | Distinct read/search calls returning identical non-trivial output           | `outputStallThreshold: 3`, `minOutputLength: 64`                            |
| `paraphrase-dedup`  | Same query reworded (opt-in)                                                | `paraphraseDedup: false`                                                    |
| `pagination-cap`    | External tool paginated past per-run cap, or non-monotonic backwards offset | `paginationToolCap: 100`                                                    |

**Cross-tool aliasing** (`crossToolAliasing: true`) normalizes equivalent actions so switching tools to evade is caught: `read(f)` ≡ `cat f` ≡ `head f` ≡ `sed -n '1,10p' f` ≡ `awk 'NR<=10' f` ≡ `perl -ne` ≡ `dd if=f` ≡ `python -c "open('f')"` ≡ `node -e "readFileSync('f')"`.

#### Errors & edits (pre-tool-call)

| ID               | Fires when                                                                                                        | Default                                                                                           |
| :--------------- | :---------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| `repeated-error` | Identical normalized errors across the last N calls, OR strict two-error `E1 ↔ E2` oscillation across edit chains | `repeatedErrorThreshold: 3` (osc window `max(4, threshold+1)`)                                    |
| `edit-loop`      | Failed edit/write on the same file path                                                                           | `editLoopThreshold: 3`                                                                            |
| `no-progress`    | Many non-write calls without a successful write/edit                                                              | `noWriteProgressThreshold: 50` (100 for coder; 0 for reviewer/researcher/write-only/orchestrator) |

**Error normalization** collapses timestamps, UUIDs, hex pointers, `/tmp` paths, and digits before hashing, so superficial error variants share a class. **Oscillation** requires exactly 2 distinct error classes within the oscillation window — 3-class patterns (e.g. `E1 ↔ E2` with occasional `E3`) are not flagged. If you observe that pattern in audit logs, raise `repeatedErrorThreshold` to widen the window.

**Bash neutrality:** read-only `bash` (`cat`, `grep`, `git status`) counts toward `callsSinceLastWrite`; non-read-only `bash` (`sed -i`, `git commit`, redirects) is **neutral** — it neither increments nor resets `no-progress`, and does not reset `compactionsSinceWrite`. Only successful `write`/`edit` calls reset both counters.

#### File & exploration waste (pre-tool-call)

| ID            | Fires when                                                                                                      | Default                                                 |
| :------------ | :-------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------ |
| `write-noop`  | Write/edit produces content identical to disk, or oscillates `A→B→A→B`                                          | `writeOscillationHistory: 6`                            |
| `read-offset` | Cumulative bytes read / file size exceeds factor, OR repeated identical reads while `(mtimeMs, size)` unchanged | `readOffsetMaxFactor: 8`, `readStaleRereadThreshold: 4` |
| `file-copy`   | Numbered sibling file (`probe1.ts`, `probe2.ts`, …)                                                             | `fileCopyThreshold: 0` (disabled — opt-in)              |

#### TTY hang & input safety (pre-tool-call)

| ID                | Fires when                                                                                                                                           | Default                                                   |
| :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| `interactive-cmd` | Pager (`less`, `vim`), unpiped `git log`, bare REPL, foreground `npm run dev`, `tail -f`/`-100f`, `sudo` without `-n`, `ssh` without `BatchMode=yes` | `interactiveCmdAction: "block"`                           |
| `dangerous-path`  | `/dev/random`, `/dev/zero`, FIFOs, character/block devices, >5 MiB binary reads                                                                      | `dangerousPathAction: "block"`, `maxReadFileBytes: 5 MiB` |
| `root-search`     | find/grep/ls -R from / or ~ without -maxdepth 1                                                                                                      | —                                                         |
| `arg-size`        | Tool input exceeds max serialized size                                                                                                               | `maxArgBytes: 512 KiB`                                    |
| `bash-loop`       | Top-level `for` / `while` / `until` loop in bash                                                                                                     | `bashLoopAction: "warn"`                                  |
| `malformed-tool`  | Empty `{}` args for tools that require them, or unknown tool name                                                                                    | `validateToolNames: true`                                 |

**`sudo` note:** `sudo` without `-n`/`--non-interactive` is flagged _even_ for `-y` subcommands (e.g. `sudo apt-get install -y`) because `sudo` itself may prompt for a password. Use `sudo -n` or set `interactiveCmdAction: "warn"`.

#### Turn-time detectors

| ID                  | Hook              | Fires when                                                                 | Default                        |
| :------------------ | :---------------- | :------------------------------------------------------------------------- | :----------------------------- |
| `stream-loop`       | `message_update`  | Same normalized sentence/clause (≥44 chars, ≥6 words) repeating mid-stream | `streamLoopThreshold: 5`       |
| `reasoning-loop`    | `turn_end`        | Identical normalized thinking blocks (≥64 chars) repeated across turns     | `reasoningLoopThreshold: 3`    |
| `empty-turn`        | `turn_end`        | Consecutive turns with empty or identical non-tool text                    | `emptyTurnThreshold: 3`        |
| `compaction-thrash` | `session_compact` | Context compacted N times without a successful write/edit                  | `compactionThrashThreshold: 0` |

**Mid-turn `ctx.abort()`** — in `on` mode, `stream-loop` aborts generation _as it streams_, saving thousands of output tokens.

#### Escalation & circuit breaker

| ID                 | Fires when                                                                                                               |
| :----------------- | :----------------------------------------------------------------------------------------------------------------------- |
| `block-loop`       | Same `tool + args` blocked `blockLoopThreshold` times in a run (default 3) — even across intervening allowed calls       |
| `run-block-budget` | `maxTotalBlocks` reached across the run (default 0 = unbounded globally; 150 for coder/write-only, 200 for orchestrator) |
| `circuit-breaker`  | `maxConsecutiveBlocks` reached with no meaningful progress (default 5)                                                   |
| `external-cancel`  | Parent orchestrator wrote a cancel sentinel for this run nonce                                                           |

#### Subagent coordination

| ID                | Fires when                                                    | Default                                                               |
| :---------------- | :------------------------------------------------------------ | :-------------------------------------------------------------------- |
| `subagent-depth`  | Subagent spawn at depth ≥ `maxDepth`                          | `maxDepth: 3`                                                         |
| `subagent-fanout` | More than `fanoutThreshold` spawn calls within `fanoutWindow` | `fanoutThreshold: 6` (8 for orchestrator) in `fanoutWindow: 12` calls |

`pi-watchdog` does **not** spawn subagents. It reads `PI_WATCHDOG_*` / `PI_SUBAGENT_*` env vars (depth, run nonce, role) to adapt thresholds and coordinate with external subagent extensions via atomic shard files under `~/.pi/agent/logs/runs/<nonce>/`.
