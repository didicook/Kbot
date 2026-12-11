# Bot memory

> Unreleased · TASK-003 (storage), TASK-004 (memory in the model's context) and TASK-005 (automatic updates) of the memory work in PRD Part B. Each bot keeps a short summary and up to 60 facts between conversations. TASK-004 puts them in the system prompt, TASK-005 writes them automatically, TASK-006 adds the Memory tab, `/remember` and `/memory`, TASK-007 rotates long sessions.

## What it does (so far)
- Every bot has a memory: a **summary** (0–2,400 chars) and **facts** (1–300 chars each, kind `profile` / `preference` / `fact` / `decision` / `task`). It starts empty.
- The switch `AgentConfig.memory` (TS `config.memory`) is on for every bot: new, team, old (saved without the key) and imported ones. A file that says `"memory": false` keeps it off. No UI shows it yet. Changing it starts a new CLI session (`commands::same_session`).
- Limits (chars = Unicode code points): 60 active facts, 20 pinned, 2,400-char summary, a `# Memory` block of at most 6,000 chars, 200 archived facts and 10 undo snapshots per bot (oldest purged).
- Secrets (`sk-…`, `AKIA…`, `gh[pousr]_…`, PEM key blocks, `password:` / `api key=` values) are stored as `[redacted]`.
- Memory is never exported. Deleting a bot deletes its memory.
- Every new CLI session starts with the bot's memory in its system instructions, on Claude Code, Codex and Antigravity (TASK-004). When the user changes memory during a conversation, the next turn is told what changed; the conversation isn't restarted.
- Memory updates itself (TASK-005): after a turn, when a chat goes quiet, and on `flush_memory`, Kbot folds new messages into the summary and facts in the background. It never changes or removes facts the user added or pinned.
- Forget is for good: it also deletes the bot's undo snapshots (owner decision, `FORGET_KEEPS_UNDO = false`).
- No UI yet. Use the commands, or `backend.*` from DevTools in the browser mock (see below).

## How it works
1. **Tables** (`migrations/0008_bot_memory.sql`): `bot_memory` (one row per bot: summary, version, watermark, …), `bot_memory_items` (facts, `archived` = deleted), `bot_memory_revisions` (undo snapshots). All `ON DELETE CASCADE` on `bots(id)`. A bot has no row until its first write.
2. **Rules** (`src-tauri/src/memory.rs`, pure): limits, error texts, `MEMORY_CHANGED`, `redact`, `clean_fact`, `clean_summary`, `sort` (fill order: pinned → user → auto by importance 3→1, newest first) and `block` (the `# Memory` text, ≤ 6,000 chars, skipping facts that don't fit). `FORGET_KEEPS_UNDO` decides whether Forget keeps a `clear` snapshot.
3. **Store** (`store.rs`, "Memory" section): `memory`, `memory_block`, `add_memory_item`, `update_memory_item`, `delete_memory_item` (archives), `set_memory_summary`, `forget_memory`, `apply_memory_ops` (summarizer writes, TASK-005), `memory_revisions`, `restore_memory_revision`, `pending_messages`. Every change saves a snapshot of the state before it, bumps `version` once and sets `updated_at`; a call that changes nothing is a no-op. `expected_version` guards against a concurrent write (`MEMORY_CHANGED`). Check order: unknown bot → unknown fact → version → length → counts.
4. **Commands** (`commands.rs`): `bot_memory`, `add_memory_item`, `update_memory_item`, `delete_memory_item`, `set_memory_summary`, `forget_memory`. They emit `kbot://memory` `{ botId }` (`events::memory_changed`) only when the version changed. They don't take the bot's `Runs` ticket.
5. **UI side**: types in `src/lib/types.ts` (`Memory`, `MemoryItem`, `MEMORY_LIMITS`, `MEMORY_CHANGED`, `memoryTokens`), `backend.botMemory` … `backend.onMemory` in `api.ts`, the same rules in `src/lib/memory.ts`, and an in-memory copy in `mockBackend.ts` (`memories`, no snapshots).

## How memory reaches the model (TASK-004)
1. **New session** (first message, after Clear History, a config change, a rename, Redo setup, a `/setup` change, a provider switch, or `SESSION_MISSING`): `agent::system_prompt(bot, block)` adds the `# Memory` block (`memory::block`) after `# Instructions` (and the `# Daily job` / `# Scheduled job` / `# Scheduled task` section) and before `# Access`, with one blank line before each. Claude: `--system-prompt`; Codex: `-c developer_instructions=…`; Antigravity: inside `<system_instructions>` in front of the first message. Empty memory or the switch off → no section (the prompt is exactly as before).
2. **Resumed session**: `Store::memory_for_turn(bot, provider, resume)` returns the block, its `version`, and an optional `<memory_update>` (`memory::update_block`), which `agent::with_memory_update` puts in front of the prompt, followed by one blank line (before the `[time]` line; plan risk R-3):
   - **Form 1** `The user changed what you remember. Where this differs from what you were told before, this is right.` then `Added:` / `Changed:` (`… (was: (kind) old text)`) / `Removed:` / `Summary now:` or `The summary was cleared.`, only the parts with lines. Pin-only or net-zero changes → no block.
   - **Form 2** `… This is all of it now and replaces what you were told before.` + a blank line + the whole block: no record of what the session saw (a session from before TASK-004), more than 10 changes since (its snapshot was purged), an unreadable snapshot, or Form 1 longer than 6,000 chars.
   - **Form 3** `The user cleared what you remember. Don't rely on the earlier # Memory section any more.`: memory is empty now and the session had seen some (or can't tell).
   - Only user changes trigger it (revision reason `user` or `clear`); changes the summarizer makes (`auto`, TASK-005) wait for the next new session. When a user change follows, Form 1 is the net difference and can list the auto ones too.
3. **The `injected` record** (`bot_memory.injected`, JSON `{"claude": 12, "antigravity": 9}`): what each provider's session has seen. `Reply::on_event(Event::Init)` records the version the turn was built from, so "seen" means "the CLI took the turn"; a turn that never started (CLI missing, stopped before Init) is told again next time. Bookkeeping only: no version bump, snapshot, `updated_at` or event (`Store::set_memory_injected`, `memory_injected`). `forget_sessions` and `clear_messages` reset it to `{}`; `set_session_id(…, None)` drops that provider's key.
4. **`SESSION_MISSING`**: the retry starts a new session with the same `# Memory` and the plain prompt (no `<memory_update>`).
5. **Off or unreadable**: the switch off → nothing sent or recorded. A read error → the turn runs without memory, `memory {botId}: couldn't read it, running without memory: …` goes to stderr only, nothing is recorded (`agent::memory_or_none`).
6. **Never memory**: `ask_json` / `ask_json_as_bot` (onboarding helpers, `/setup` changes, team lead planning/review). Scheduled jobs, Run now, team member turns and the Computer hand-back all go through `agent::run`, so they get memory like a chat message.
7. **Codex on resume (plan risk R-2)**: Kbot passes the current system prompt (with the current `# Memory`) as `developer_instructions` on every `codex exec`, also on `resume`. Whether Codex applies a changed value to a resumed thread isn't verified (there is no fake Codex yet; TASK-007 adds one). Either way the update block and the instructions say the same current memory.

## How memory updates itself (TASK-005)
1. **Triggers** (`memory.rs`, runtime at the bottom). None runs for a bot with the switch off, one being set up (`setup_state = pending`) or in a `/setup` change, a team chat, or one already compacting.
   - **T1 after a turn**: `agent::spawn` (chat message, Computer hand-back, Run now, scheduled job) calls `memory::after_turn` (core: `after_turn_start`) once the run finished (`agent::compacts_after`: not stopped, not failed) and freed the bot. Runs when there are ≥ 10 pending messages or ≥ 8,000 chars of them. Team member turns (`run_turn`) don't fire it.
   - **T2 idle**: `scheduler` tick (30 s) → `memory::idle_tick` (core: `idle_start`): ≥ 2 pending, newest message ≥ 10 min old, bot not running, no failure in the last 10 min. At most one start per tick, none while any compaction runs (`Store::idle_memory_bots`, quietest chat first).
   - **T3 flush**: `flush_memory` (`backend.flushMemory`) folds everything pending and waits, ≤ 60 s. Ignores the thresholds and the 3-failure stop. `memory::flush(…, Why::Rotate)` is for TASK-007.
   - **Switch off → on**: what was said while it was off is learned (owner decision on plan Q1): the watermark isn't moved and a background flush starts (`memory::after_switch_on`).
2. **What is sent** (`memory::pending`, `chunks`, `summarizer_prompt`): user and agent messages after the watermark (the last 40 when it is unset) and not onboarding (`messages.onboarding`, set on messages posted while the bot is being set up, so after "Redo setup" chat from before the redo that wasn't folded in yet stays pending; migration 0010, which replaces 0009's `bots.memory_from`), older than the run still going (`Runs::started_at`), rendered `User: …` / `Bot: …` / `Bot (scheduled job): …`, each cut at 1,500 chars, consecutive job results (`MessageBody::Agent { job: true }`) collapsed to the latest. ≤ 30,000 chars per call (lines joined by a blank line, none after the last), oldest first, never splitting equal `created_at`, ≤ 5 calls per run. Job results at the start that collapse away just move the watermark. The prompt lists the facts the summarizer may change with their ids and the user's and pinned ones without (read-only). Past 48 facts or a full block over 6,000 chars it also asks to merge and prune. The system prompt starts with `You keep the long-term memory of a bot in Kbot.` and never has `# Memory`.
3. **The call**: `agent::ask_json_with` + `JsonOptions`: ephemeral, no tools, JSON schema (`memory::schema`, strict). Claude → `claude-haiku-5-5`, Codex / Antigravity → the bot's model; effort `low`.
4. **The write** (`memory::parse_reply`, `fit_summary`, then `Store::apply_memory_ops`): the reply must have exactly `summary`, `add`, `update`, `remove`; a long summary is cut at a sentence end, and an empty one leaves the current summary as it is. One transaction per call with revision reason `auto` (`rotate` for TASK-007), watermark = newest message covered. A version conflict re-reads and retries once, then gives up quietly; a deleted bot or the switch turned off meanwhile → discarded. The store lock is never held during the call. `kbot://memory` after a version change.
5. **Failures**: nothing is written and the watermark stays. After 3 in a row (`Compactions`, in memory) T1/T2 stop for that bot until the app restarts and `bot_memory().error` = `Couldn't update memory: {reason}` (emits once). Any success clears it. `flushMemory` rejects with that text, or `… it took longer than 60 seconds.` (a failure only when the flush's own compaction ran out of time, not while it waited for another one). Being cancelled (bot deleted, app quit via `RunEvent::Exit`) isn't a failure. Nothing goes in the chat; logs carry ids and counts only.
6. **e2e switches** (only in `--features e2e` builds): `KBOT_MEMORY_AUTO=0` turns T1, T2 and the switch-on flush off (`e2e/app.ts` sets it for every suite; `memory-compact.test.ts` sets `1`); `KBOT_MEMORY_IDLE_SECS` replaces the 10-minute idle time. `fake-claude.ts` answers the summarizer from `FAKE_CLAUDE_MEMORY` (`{mode: ok|fail|invalid, delayMs, ops}`).

## Core files
| File | What to look at |
|---|---|
| `src-tauri/migrations/0008_bot_memory.sql` | The three tables and their `CHECK`s |
| `src-tauri/src/memory.rs` | Limits, texts, `redact`, `block`, `update_block` and the `UPDATE_*` texts; compaction: `pending`, `chunks`, `summarizer_prompt`, `schema`, `parse_reply`, `Compactions`, `compact_with`, `flush_with`, `after_turn`, `idle_tick`, `flush` |
| `src-tauri/src/runs.rs` | `Runs::started_at` (the compaction cutoff) |
| `src-tauri/src/scheduler.rs` | `memory::idle_tick` on every tick |
| `src-tauri/src/store.rs` | Memory section of `impl Store`, helpers `memory_snapshot`, `bump_memory`, `purge_archived`; `TurnMemory`, `memory_for_turn`, `memory_injected`, `set_memory_injected` |
| `src-tauri/src/agent.rs` | `system_prompt(bot, block)`, `turn_memory` / `memory_or_none`, `with_memory_update`, recording on `Event::Init`, the `SESSION_MISSING` retry; `JsonOptions` / `ask_json_with`, `spawn` → `memory::after_turn`, job replies marked |
| `src-tauri/src/models.rs` | `AgentConfig.memory` and the hand-written `Default`; `Memory`, `MemoryItem`, `MemoryOps`, `MemoryRevision` |
| `src-tauri/src/commands.rs` | The memory commands (+ `flush_memory`, `bot_memory().error`), `same_session`, `delete_bot` cancels a compaction |
| `src/lib/memory.ts`, `src/lib/mockBackend.ts` | TS mirror and mock |

## Browser mock (no UI yet)
In `npm run dev`, DevTools › Console:
```js
const { backend } = await import('/src/lib/api.ts');
backend.onMemory(e => console.log('memory event', e));
const bot = (await backend.listBots())[0];
await backend.addMemoryItem(bot.id, 'preference', 'Answer in Vietnamese');
await backend.botMemory(bot.id);
```

## Related tests
- Rust: `memory::tests`, `store::tests` (`migration_0008_…`, `add_update_delete_round_trip`, `limits_60_active_20_pinned`, `apply_ops_validates_and_snapshots`, `revisions_capped_and_restorable`, `archived_capped_at_200`, `forget_empties_and_moves_watermark`, `pending_messages_after_watermark`, `deleting_a_bot_deletes_its_memory`, the `tc_003_24_…` / `tc_003_27_…` / `tc_003_28_…` / `tc_003_29_…` case tests, …), `sharing::tests` (`exports_never_contain_memory`, `imported_bots_start_with_empty_memory`), `commands::tests` (`memory_switch_is_not_an_ai_field`, `tc_003_30_memory_switch_drops_sessions_either_way`).
- Rust (TASK-004): `memory::tests::update_*`, `store::tests` (`injected_is_bookkeeping_only`, `forgetting_sessions_resets_injected`, `memory_for_turn_*`), `agent::tests` (`system_prompt_puts_memory_before_access`, `system_prompt_without_memory_is_unchanged`, `memory_update_goes_in_front_of_the_prompt`, `memory_read_errors_run_without_memory`), `claude::tests::memory_reaches_the_system_prompt_flag`, `codex::tests::memory_reaches_developer_instructions`, `antigravity::tests::memory_goes_in_system_instructions_and_updates_in_the_prompt`.
- TS: `unit/memory.test.ts`.
- Rust (TASK-005): `memory::compaction_tests` (pure rules and the runtime core on a real store with a fake summarizer), `memory::tc005_tests` (one `tc_005_<nn>_…` test per Rust-only TC row of `e2e-cases.md`), `store::tests::onboarding_messages_are_never_pending`, `store::tests::tc_005_26_…`, `agent::tests::tc_005_18_…`, `store::tests` (`idle_memory_bots_filters`, `forget_without_undo_deletes_every_revision_and_spares_other_bots`, `forget_with_undo_keeps_one_clear_snapshot`), `commands::tests::memory_off_to_on_keeps_the_off_period_pending`, `agent::tests` (`json_options_override_model_and_effort`, `job_replies_are_marked`), `models::tests::agent_job_flag_serde`.
- e2e (TASK-005): `e2e/memory-compact.test.ts` (6 tests: after a turn, chatting while it runs, protected facts, failures and the stop, the switch, job results).
- e2e: `e2e/memory.test.ts` (3 tests; the third checks `--resume` in the fake CLI's log after the memory switch changes). `e2e/memory-inject.test.ts` (3 tests: Claude via `FAKE_CLAUDE_PROMPTS`, Antigravity via `FAKE_AGY_LOG` / `FAKE_AGY_SESSIONS`, Run now). Codex is covered by Rust tests only.

```sh
npm run build:e2e
node --test --test-concurrency=1 e2e/memory.test.ts e2e/memory-inject.test.ts e2e/memory-compact.test.ts
```

## Notes
- `AgentConfig` has a hand-written `Default` so that `memory` is `true` in `AgentConfig::default()` and in a config saved without it. A new `AgentConfig` field must be added there too.
- Every user edit (even a pin) uses one of the 10 snapshots, so a burst of edits can push out the undo for the last automatic update. Each compaction call uses one too.
- The summarizer's model (`claude-haiku-5-5`) may be missing on some plans; that shows as a failure (plan risk R-9). The summarizer schema holds only keywords OpenAI strict mode takes (no `maxLength`; limits are enforced on the reply), checked by `memory::tests::schema_uses_only_keywords_codex_strict_mode_takes`. A real `agy` accepts it; it is still unverified against a real Codex, since no OpenAI access was available (plan risk R-4).
- A future migration that rebuilds `bots` with foreign keys on would cascade-delete all memory; see the warning in `0008_bot_memory.sql`.
