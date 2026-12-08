# Personal agents

> Released in v1.0.0 · Make a bot for each job; each one has its own name, picture, instructions, folder and chat history.

## What it does
- The sidebar "+" button opens a menu: **New bot**, New team, Import…. ⌘N / Ctrl+N also opens New bot, and so does the "Create New Bot" button when there are no bots yet.
- The **Create New Bot** modal asks for a name (up to 60 characters) and one of 20 pictures. A random picture is picked at the start.
- A new bot is selected right away and starts onboarding in its chat (see [setup-in-chat.md](setup-in-chat.md)).
- Each bot has its own config (description, instructions, schedule, folders, web access, AI provider), its own chat history, and its own empty working folder under `<data dir>/agents/<bot id>`.
- In the chat you type a message. The bot replies through the agent CLI (Claude Code by default, or Codex). The reply streams into one bubble. While it works the chat shows a typing indicator and the send button turns into Stop.
- Each bot keeps its conversation going across messages and app restarts. It resumes the same CLI session until something resets it.

## How it works
1. **Create.** `Sidebar` → `PlusMenu` ("New bot") → `App` sets `creating` → `NewBotModal.create()` calls `backend.createBot(name, image)` in `src/lib/api.ts`. That invokes `create_bot`.
2. `commands::create_bot` builds a `Bot` with `Bot::clean_name`, `Avatar::Image`, `SetupState::Pending` and `AgentConfig::default()`. It saves it with `Store::insert_bot`, emits `kbot://bots` (`events::bots_changed`), then calls `setup::ensure`, which posts the first onboarding card.
3. `App` selects the returned bot. `useBots` (`src/lib/hooks.ts`) keeps the list in sync through `onBots`. `ChatView` loads history with `useMessages` (`get_messages` plus `kbot://message` upserts and `kbot://cleared`).
4. **Send.** `Composer.send()` → `ChatView.send()` → `backend.sendMessage(botId, text)` → `commands::send_message`. It trims the text and loads the bot. Then:
   - `/setup`, or a bot that is onboarding or editing (`setup_state = pending` or `editing`), goes to `setup::command` / `setup::answer_text` instead of the CLI.
   - A team member working on a task forwards the text to `teams` (`Signal::StepIn`). See [agent-teams.md](agent-teams.md).
   - Otherwise it claims the bot with `Runs::start` (returns `None` → error `BUSY`), saves the user message with `Store::push_message`, emits it, and calls `agent::spawn(app, ticket, Trigger::UserMessage(text))`.
5. `Runs::start` emits `kbot://run {running: true}`. `useRunning` turns that into the typing indicator and the Stop button. Dropping the `Ticket` emits `running: false`.
6. `agent::run` loads the bot and app settings and picks the provider (`AppSettings::provider_for`). `bot_binary` / `ready_binary` checks that the CLI is installed and signed in. It resumes `Store::session_id(bot, provider)` (`Session::Resume`), or starts `Session::New(uuid)`. Then it builds a `claude::RunSpec`:
   - `system_prompt(&bot)`: name, instructions (or description), schedule, folders and web rules.
   - `prompt(&trigger, …)`: the text with the local time in brackets in front.
   - `tools(&config)`: all tools, minus `WebSearch`/`WebFetch` when web access is off.
   - `add_dirs`: the workspace folders. `cwd`: `agent::workdir`.
   - model and effort: `AppSettings::model_for` / `effort_for`.
7. `claude::run` spawns `claude -p --output-format stream-json --input-format stream-json --permission-prompt-tool stdio --permission-mode bypassPermissions …` (`RunSpec::args`) and writes the prompt to stdin as JSON. Each stdout line goes through `claude::parse_line` into `Event`s. On Codex, `codex::run` is used instead (see [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md)).
8. `agent::Reply::on_event` turns events into chat messages:
   - `Init` saves the session id (`set_session_id`). An API-key login is refused with `not_subscription_error`.
   - `TextDelta` grows one `Agent` bubble and emits `kbot://message` at most every 50 ms (`events::message_only`). `Text` saves the final text (`set_current_text`).
   - `ToolUse` posts a one-line `System` note (`activity`).
   - `PermissionRequest` posts a `Permission` card (see [questions-and-approvals.md](questions-and-approvals.md)).
   - `RateLimited` and an error `Result` post `System` notes.
9. When the run ends, `agent::run` handles a few cases:
   - A missing session means it clears the session id and retries once with a new one.
   - Stop (`cancel_run` → `Runs::cancel`) posts "Stopped".
   - A crash posts "<CLI> stopped unexpectedly". A failure re-checks the CLI status, so the Connect screen can show.
10. **Mock backend.** `mockBackend.createBot` inserts the bot and calls `enter(id, "kind")`. `mockBackend.sendMessage` routes `/setup` and onboarding text the same way. Otherwise `reply()` streams a scripted answer word by word through `setRunning` and `emit`.

## Core files
| File | What to look at |
|---|---|
| `src/components/Sidebar.tsx` | `PlusMenu`, `BotRow`: "+" menu and the bot row (preview, spinner, unread dot) |
| `src/components/NewBotModal.tsx` | `NewBotModal`: name and picture, calls `backend.createBot` |
| `src/App.tsx` | `creating` state, ⌘N shortcut, `onCreated` selects the bot, picks the most recent bot on start |
| `src/components/ChatView.tsx` | `ChatView.send`, `MessageItem`, `Typing`, `EmptyState` |
| `src/components/Composer.tsx` | `Composer.send`: Enter sends, Stop button while `running` |
| `src/lib/api.ts` | `createBot`, `sendMessage`, `cancelRun`, `onMessage`, `onRun` |
| `src/lib/hooks.ts` | `useBots`, `useMessages`, `useRunning` |
| `src-tauri/src/commands.rs` | `create_bot`, `send_message`, `get_messages`, `cancel_run`, `running_bots` |
| `src-tauri/src/agent.rs` | `spawn`, `run`, `Reply::on_event`, `system_prompt`, `prompt`, `tools`, `workdir`, `post` |
| `src-tauri/src/claude.rs` | `RunSpec::args`, `run`, `parse_line`, `Session`, `find_binary` (`KBOT_CLAUDE_BIN`) |
| `src-tauri/src/runs.rs` | `Runs::start` / `cancel` / `send`, `Ticket` drop: one run per bot |
| `src-tauri/src/events.rs` | `message`, `message_only`, `bots_changed`, `run` |
| `src-tauri/src/store.rs` | `insert_bot`, `push_message`, `update_message`, `session_id`, `set_session_id` |
| `src-tauri/src/models.rs` | `Bot`, `Bot::clean_name`, `Avatar`, `BotImage`, `AgentConfig`, `MessageBody`, `Message` |
| `src/lib/mockBackend.ts` | `createBot`, `sendMessage`, `reply`, `push`, `emit` |

## Data
- `bots` table (migration `0001_create_bots_and_messages.sql`): `id`, `name`, `kind`/`icon`/`shape`/`color` (a picture is stored as `kind='icon'`, `icon='botNN'`, `color=''`), `pinned`, `created_at`, `updated_at`, `preview`.
- Migration `0002_agent_config.sql` adds `setup_state`, `setup_step`, `config` (`AgentConfig` JSON), `claude_session_id`, `last_run_at`. Migration `0004_codex_session.sql` adds `codex_session_id`.
- `messages` table: `id`, `bot_id`, `created_at`, `body` (the `MessageBody` JSON, so new message types need no migration).
- Rust types in `models.rs` are mirrored in `src/lib/types.ts`: `Bot`, `Avatar`, `BOT_IMAGES`, `AgentConfig`, `MessageBody`, `Message`, `MessageEvent`, `RunEvent`.
- On disk: `<data dir>/kbot.db` and `<data dir>/agents/<bot id>/` (the CLI's working directory). See [local-data.md](local-data.md).

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `create-bot.test.ts` | a new bot is saved to SQLite and listed in the sidebar | "+" → New bot, picture saved as `icon`, bot listed again after a restart |
| `onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | Sends a chat message after setup. Checks the reply, the saved `claude_session_id` and the CLI flags (`--session-id`, `--tools default`, `bypassPermissions`, `--strict-mcp-config`) |
| `chat-menu.test.ts` | clearing a chat deletes its messages and starts a new Claude session | Two chat sends. Shows how the session id is used (`--session-id`, never `--resume` after a clear) |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="saved to SQLite|replies through Claude Code|starts a new Claude session" e2e/create-bot.test.ts e2e/onboarding.test.ts e2e/chat-menu.test.ts
```

## Notes
- No e2e test checks the Stop button on a plain reply, or the `BUSY` error when you send while a reply is running. Stop is only exercised in `permissions.test.ts`.
- The system prompt is fixed when a session starts, so changes to the name, instructions, folders or web access call `Store::forget_sessions` (see [edit-any-time.md](edit-any-time.md)). Changing only the provider, model or effort keeps the session ([ai-model-per-bot.md](ai-model-per-bot.md)).
- `Store::push_message` also updates the bot's `preview` and `updated_at`, which sort and label the sidebar row.
- Pictures and the resizable sidebar: [bot-pictures-resizable-sidebar.md](bot-pictures-resizable-sidebar.md). Tool access switch: [mcp-servers-and-tools.md](mcp-servers-and-tools.md). Scheduled runs use the same `agent::run` with `Trigger::Job`: [scheduled-jobs.md](scheduled-jobs.md).
- Rust unit tests: `agent.rs` (`system_prompt_includes_config`, `tools_follow_config`) and `claude.rs` (`parses_real_stream`, `args_limit_tools_and_folders`). Run them with `cargo test` in `src-tauri/`.
