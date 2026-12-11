# Bot memory

> Unreleased · TASK-003 (storage) of the memory work in PRD Part B. Each bot keeps a short summary and up to 60 facts between conversations. TASK-004 puts them in the system prompt, TASK-005 writes them automatically, TASK-006 adds the Memory tab, `/remember` and `/memory`, TASK-007 rotates long sessions.

## What it does (so far)
- Every bot has a memory: a **summary** (0–2,400 chars) and **facts** (1–300 chars each, kind `profile` / `preference` / `fact` / `decision` / `task`). It starts empty.
- The switch `AgentConfig.memory` (TS `config.memory`) is on for every bot: new, team, old (saved without the key) and imported ones. A file that says `"memory": false` keeps it off. No UI shows it yet. Changing it starts a new CLI session (`commands::same_session`).
- Limits (chars = Unicode code points): 60 active facts, 20 pinned, 2,400-char summary, a `# Memory` block of at most 6,000 chars, 200 archived facts and 10 undo snapshots per bot (oldest purged).
- Secrets (`sk-…`, `AKIA…`, `gh[pousr]_…`, PEM key blocks, `password:` / `api key=` values) are stored as `[redacted]`.
- Memory is never exported. Deleting a bot deletes its memory.
- No UI yet. Use the commands, or `backend.*` from DevTools in the browser mock (see below).

## How it works
1. **Tables** (`migrations/0008_bot_memory.sql`): `bot_memory` (one row per bot: summary, version, watermark, …), `bot_memory_items` (facts, `archived` = deleted), `bot_memory_revisions` (undo snapshots). All `ON DELETE CASCADE` on `bots(id)`. A bot has no row until its first write.
2. **Rules** (`src-tauri/src/memory.rs`, pure): limits, error texts, `MEMORY_CHANGED`, `redact`, `clean_fact`, `clean_summary`, `sort` (fill order: pinned → user → auto by importance 3→1, newest first) and `block` (the `# Memory` text, ≤ 6,000 chars, skipping facts that don't fit). `FORGET_KEEPS_UNDO` decides whether Forget keeps a `clear` snapshot.
3. **Store** (`store.rs`, "Memory" section): `memory`, `memory_block`, `add_memory_item`, `update_memory_item`, `delete_memory_item` (archives), `set_memory_summary`, `forget_memory`, `apply_memory_ops` (summarizer writes, TASK-005), `memory_revisions`, `restore_memory_revision`, `pending_messages`. Every change saves a snapshot of the state before it, bumps `version` once and sets `updated_at`; a call that changes nothing is a no-op. `expected_version` guards against a concurrent write (`MEMORY_CHANGED`). Check order: unknown bot → unknown fact → version → length → counts.
4. **Commands** (`commands.rs`): `bot_memory`, `add_memory_item`, `update_memory_item`, `delete_memory_item`, `set_memory_summary`, `forget_memory`. They emit `kbot://memory` `{ botId }` (`events::memory_changed`) only when the version changed. They don't take the bot's `Runs` ticket.
5. **UI side**: types in `src/lib/types.ts` (`Memory`, `MemoryItem`, `MEMORY_LIMITS`, `MEMORY_CHANGED`, `memoryTokens`), `backend.botMemory` … `backend.onMemory` in `api.ts`, the same rules in `src/lib/memory.ts`, and an in-memory copy in `mockBackend.ts` (`memories`, no snapshots).

## Core files
| File | What to look at |
|---|---|
| `src-tauri/migrations/0008_bot_memory.sql` | The three tables and their `CHECK`s |
| `src-tauri/src/memory.rs` | Limits, texts, `redact`, `block` |
| `src-tauri/src/store.rs` | Memory section of `impl Store`, helpers `memory_snapshot`, `bump_memory`, `purge_archived` |
| `src-tauri/src/models.rs` | `AgentConfig.memory` and the hand-written `Default`; `Memory`, `MemoryItem`, `MemoryOps`, `MemoryRevision` |
| `src-tauri/src/commands.rs` | The six commands, `same_session` |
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
- TS: `unit/memory.test.ts`.
- e2e: `e2e/memory.test.ts` (3 tests; the third checks `--resume` in the fake CLI's log after the memory switch changes).

```sh
npm run build:e2e
node --test --test-concurrency=1 e2e/memory.test.ts
```

## Notes
- `AgentConfig` has a hand-written `Default` so that `memory` is `true` in `AgentConfig::default()` and in a config saved without it. A new `AgentConfig` field must be added there too.
- Every user edit (even a pin) uses one of the 10 snapshots, so a burst of edits can push out the undo for the last automatic update.
- A future migration that rebuilds `bots` with foreign keys on would cascade-delete all memory; see the warning in `0008_bot_memory.sql`.
