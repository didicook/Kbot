# Your data stays local

> Released in v1.0.0 · Bots, chats, tags, teams and settings live in a SQLite file on your Mac, and each bot runs the Claude Code or Codex CLI you're already signed in to, in its own folder.

## What it does
- Everything Kbot stores goes into one SQLite database, `kbot.db`, in the app-data folder. On macOS that is `~/Library/Application Support/com.keytechx.kbot/` (identifier from `tauri.conf.json`). There is no Kbot server or account.
- Each bot gets an empty working folder, `<data dir>/agents/<bot id>/`, used as the CLI's working directory. Files the bot makes go there unless you name another folder.
- Kbot doesn't call a model API itself. It runs your local `claude` (`claude -p`) or `codex exec`, with your existing subscription sign-in. API-key variables are removed from the child environment.
- Each bot keeps its own Claude and Codex session ids, so a chat continues where it left off.
- Deleting a bot removes its rows, its working folder, and Claude Code's transcripts for that folder (`claude purge`). Clearing a chat deletes the messages and forgets the CLI sessions.
- A bot does one thing at a time: a reply, a job, or an onboarding step. A Stop button cancels it.

## How it works
1. **Data dir.** `lib.rs` `run()` → `.setup`. It uses `KBOT_DATA_DIR` if set, otherwise `app.path().app_data_dir()`. An `e2e` build refuses to start without `KBOT_DATA_DIR`, so tests never touch the real database. The path is kept in `AppState.data_dir`.
2. **Open the store.** `store::Store::open(dir)` creates the folder, opens `kbot.db`, and `init` sets `journal_mode = WAL`, `foreign_keys = ON` and `busy_timeout = 5000`. Then it calls `migrate::run`. The `Store` sits behind `Mutex` in `AppState.store`, and every command locks it.
3. **Migrations.** `build.rs` `embed_migrations` reads `src-tauri/migrations/NNNN_name.sql`. It fails the build on a bad name or a duplicate number, and writes `migrations.rs` into `OUT_DIR`. `migrate::MIGRATIONS` includes that file. `migrate::run` creates `schema_migrations`, reads `MAX(version)`, and applies each newer file in its own transaction, recording `(version, name, applied_at)`. To change the schema, add a new numbered file. Never edit a shipped one.
4. **Reads and writes.** `api.ts` `tauriBackend` calls `invoke(...)` → `commands.rs` → `Store` methods (`bots`, `bot`, `messages`, `insert_bot`, `push_message`, `update_message`, `set_config`, `set_session_id`, `forget_sessions`, `clear_messages`, `delete_bot`, `app_settings`/`set_app_settings`, …). Changes go back to the UI as events from `events.rs` (`kbot://bots`, `kbot://message`, …).
5. **CLI runs.** `agent::run` builds a `claude::RunSpec` with `cwd: agent::workdir(app, bot_id)` (= `data_dir/agents/<id>`) and `Session::Resume(id)` or `Session::New(uuid)` from `Store::session_id(bot_id, provider)`. `claude::run` / `codex::run` create the folder and spawn the CLI via `claude::command`, which strips `API_ENV`. On `Event::Init` the session id is saved with `set_session_id`. If a resumed session is gone, `agent::run` clears it and retries once with a new session.
6. **Isolation.** By default `RunSpec::args` passes `--setting-sources ""` and `--strict-mcp-config`, so the bot doesn't load your CLAUDE.md, hooks or MCP servers. `extended_tools` switches this to your own setup (see `mcp-servers-and-tools.md`).
7. **Run / cancel model (`runs.rs`).** `Runs::start(app, bot_id)` returns a `Ticket`, or `None` if the bot is busy. Commands turn `None` into the `BUSY` error "Wait for the current reply to finish, or stop it." Starting emits `kbot://run {running: true}`. `Ticket` holds a `cancel: Arc<Notify>` and an `input` channel for CLI stdin. Dropping the ticket removes the entry and emits `running: false`. `cancel_run` → `Runs::cancel` calls `notify_one`, and `claude::run` kills the child. `running_bots` → `Runs::running` lets the UI restore its spinners (`useRunning` in `hooks.ts`). `Runs::send` delivers permission answers (see `questions-and-approvals.md`).
8. **Delete / clear.** `delete_bot` refuses while running. It deletes the row (trigger `bots_delete_messages` removes the messages), runs `remove_dir_all` on the workdir, and spawns `claude::purge`, which runs `claude purge --yes <workdir>`. `clear_chat` → `Store::clear_messages` empties the messages and nulls both session columns.
9. **Mock backend.** `mockBackend.ts` keeps everything in memory (`bots`, `conversations`, `running` maps) and is lost on reload. There is no SQLite, no CLI and no workdir. `running` and `setRunning` mirror `kbot://run`.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/lib.rs` | `AppState` (`store`, `data_dir`, `runs`, `viewing`), `KBOT_DATA_DIR` handling, `invoke_handler` list |
| `src-tauri/src/store.rs` | `Store::open`, `init` (PRAGMAs), `BOTS` query, `bot_from_row`, `push_message`, `clear_messages`, `delete_bot`, `session_id`/`set_session_id`/`forget_sessions`, `app_setting`/`app_settings` |
| `src-tauri/src/migrate.rs` | `MIGRATIONS`, `run`, `schema_migrations` |
| `src-tauri/build.rs` | `embed_migrations` |
| `src-tauri/migrations/*.sql` | The schema, see below |
| `src-tauri/src/runs.rs` | `Runs`, `Ticket`, `start`, `cancel`, `send`, `running`, `Drop for Ticket` |
| `src-tauri/src/agent.rs` | `workdir`, `run` (session pick and retry), `ready_binary`/`bot_binary` |
| `src-tauri/src/claude.rs` | `find_binary` (`KBOT_CLAUDE_BIN`, `claude_path`), `command` (`API_ENV`), `RunSpec::args`, `purge` |
| `src-tauri/src/codex.rs` | `codex_home`, `run`, `SESSION_MISSING` |
| `src-tauri/src/commands.rs` | `delete_bot`, `clear_chat`, `cancel_run`, `running_bots`, `BUSY` |
| `src/lib/api.ts` | `isTauri`, `tauriBackend` vs `mockBackend` |
| `src/lib/hooks.ts` | `useRunning` |

## Data
Migrations, in order:
- `0001_create_bots_and_messages`: `bots` (id, name, kind/icon/shape/color, pinned, created_at, updated_at, preview) and `messages` (id, bot_id, created_at, `body` = `MessageBody` JSON), plus index `messages_bot_id_created_at`.
- `0002_agent_config`: `bots.setup_state`, `setup_step`, `config` (`AgentConfig` JSON), `claude_session_id`, `last_run_at`; table `app_settings(key, value)`.
- `0003_unread`: `bots.unread`.
- `0004_codex_session`: `bots.codex_session_id`.
- `0005_tags`: `tags`, `bot_tags`, index `bot_tags_tag`.
- `0006_teams`: `teams`; `bots.team_id`, `team_role`, `team_order`. It rebuilds `messages` without its foreign key, because `bot_id` can now be a team id, and adds triggers `bots_delete_messages` and `teams_delete_messages`.
- `0007_antigravity_session`: `bots.antigravity_session_id`.
- `0008_bot_memory`: `bot_memory`, `bot_memory_items` (index `bot_memory_items_bot`), `bot_memory_revisions`: each bot's summary, facts and undo snapshots (see `memory.md`). They reference `bots(id)` with `ON DELETE CASCADE`, so deleting a bot deletes its memory. Memory is never exported.

`app_settings` keys: `provider`, `default_model`, `codex_model`, `effort`, `theme`, `sidebar_tag` (uncommitted work in progress), and `claude_path` / `codex_path` (read only if present).

Outside `kbot.db`: `<data dir>/agents/<bot id>/` workdirs. The CLIs' own history stays in their usual homes (Claude Code's project state, `CODEX_HOME` / `~/.codex`).

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `create-bot.test.ts` | a new bot is saved to SQLite and listed in the sidebar | Checks the row in `kbot.db` under `KBOT_DATA_DIR`, and that the sidebar reloads from it after a restart |
| `chat-menu.test.ts` | deleting a chat removes the bot, its Claude Code state, and opens another one | `agents/<id>` exists after a reply and is removed on delete; no orphan messages; `claude purge --yes <workdir>` runs |
| `chat-menu.test.ts` | clearing a chat deletes its messages and starts a new Claude session | `clear_messages` empties the chat and the next run uses a new `--session-id` |
| `onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | Saves `claude_session_id`; runs with `bypassPermissions`, `--setting-sources ""` and `--strict-mcp-config` |
| `permissions.test.ts` | questions and tool approvals are answered in the chat | Stop → `cancel_run` ends a run and the `bot-working` spinner clears (the `runs.rs` path) |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="saved to SQLite|deleting a chat|clearing a chat|set up in the chat, then replies|questions and tool approvals" e2e/create-bot.test.ts e2e/chat-menu.test.ts e2e/onboarding.test.ts e2e/permissions.test.ts
```

## Notes
- Every e2e test uses a temp `KBOT_DATA_DIR` and `KBOT_CLAUDE_BIN=e2e/fake-claude.ts` (`e2e/app.ts` `launch`).
- The migration runner is covered by the Rust unit test `applies_all_migrations_once`. No e2e test upgrades an old database.
- Deleting a bot doesn't remove Codex's thread history. `claude purge` is the only CLI cleanup.
- `0001` limits `bots.kind` to `icon`/`shape`, so a picture avatar is saved as `kind = 'icon'` with an empty `color` (see `insert_bot`, and `bot-pictures-resizable-sidebar.md`).
- `config` and `body` are JSON so new fields don't need a migration. Add `#[serde(default)]` instead.
- `foreign_keys` is ON while migrations run. A migration that drops and recreates `bots` would cascade-delete every bot's memory (`0008`): copy those rows aside first.
- A Codex run also writes a temp `kbot-schema-*.json` for structured calls and deletes it afterwards.
- Related: `personal-agents.md`, `claude-or-codex-dark-mode.md`, `chat-commands.md`, `ai-model-per-bot.md`, `mcp-servers-and-tools.md`.
