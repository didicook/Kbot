# Chat commands

> Released in v1.0.3 · Type / in the chat box for /setup (change the bot), /clear-history (clear the chat) and /delete (remove the bot). Unreleased (TASK-006): /remember <text> and /memory.

## What it does
- Typing `/` in a bot's chat box opens a **Commands** list:
  - `/setup`: "Set up or change this bot".
  - `/remember`: "Remember something for next time" (TASK-006). Takes text: `/remember My manager is Lan`.
  - `/memory`: "See what this bot remembers" (TASK-006). Opens Edit on the Memory tab.
  - `/clear-history`: "Clear chat history".
  - `/delete`: "Delete this bot".
- More letters filter the list (`/c` → `/clear-history`, `/m` → `/memory`, `/re` → `/remember`). Arrow keys move and wrap around. **Tab** completes the name. **Enter** or a click runs it. **Escape** hides the list until the text changes.
- A command typed out in full and sent with Enter or the Send button also runs.
- `/setup` is hidden while the bot is replying.
- **Commands with an argument** (TASK-006). Picking `/remember` from the list (Enter or click) types `/remember ` and shows the hint "Type what to remember after /remember" at once; nothing is added until the user writes the text and sends. Sending `/remember <text>` (the text may span lines) adds a fact of kind `fact`, tagged `you`, and posts the note "Remembered: {text}" with the text as stored (whitespace collapsed, secrets redacted). It works while the bot is replying. It refuses, keeping the text and showing why on the line above the chat box: nothing after it ("Type what to remember after /remember", the box keeps `/remember `), over 300 chars ("A memory can be 1–300 characters."), 60 facts ("{bot} remembers 60 things at most. …"), memory off in the saved config ("{bot} has memory turned off. Turn it on in Edit › Memory."), during onboarding or a `/setup` change ("Finish or skip setup first."; it isn't listed then). The other commands still run only when the whole text is `/{name}`; `/setup foo` is a message.
- `/memory` works in any state, also while replying and during setup.
- `/setup` is sent to the bot like a message. See [edit-any-time.md](edit-any-time.md) and [setup-in-chat.md](setup-in-chat.md).
- `/clear-history` and `/delete` first ask in a confirm dialog, the same one as the right-click menu items **Clear History** and **Delete Chat**.
- **Clear History** deletes the chat's messages and starts a new CLI session. Settings, tags and setup are kept. For a bot (TASK-006) the dialog has a checkbox "Also forget what {bot} remembers", unchecked: Kbot first saves the chat into memory ("Saving memory…", up to 60 s; Cancel stays available and clears nothing), then clears. If saving fails it shows "Couldn't save memory: {reason}" with **Clear anyway** and **Cancel**. Checked: it clears, then forgets everything (no save). See [memory.md](memory.md). A bot still in onboarding starts setup over. An open `/setup` change is dropped.
- **Delete Chat** removes the bot, its messages, its settings, its working folder and its Claude Code state (`claude purge`). Then another chat opens.
- In a team chat only `/clear-history` is offered; `/remember` typed there is sent as a message. The team chat's Clear History has no memory checkbox. See [agent-teams.md](agent-teams.md).

## How it works
1. **Menu.** `Composer` keeps `text`.
   - `COMMANDS` is filtered by the `commands` prop and by `running` (no `/setup` while running).
   - When the text matches `/^\/\S*$/`, `matches` are the commands whose name starts with the query. They render as a `role="listbox"` labelled "Commands".
   - `onKeyDown` handles ArrowUp/Down, Enter, Tab and Escape. `send()` also catches a fully typed command.
   - `run(command)` clears the box and calls `onCommand(name)`. If that resolves `false`, the text is put back. A command with `arg: true` (`remember`) is typed as `/{name} ` instead and run with no text (`menuPick` in `src/lib/memory.ts`), which shows its hint.
   - `send()` first tries `parseRemember` (`src/lib/memory.ts`) when `remember` is allowed, then the exact `/{name}` match. `unlisted` hides a command from the list while it still runs when typed (`ChatView` passes `["remember"]` during setup, so the refusal shows).
2. **Dispatch.** `ChatView.runCommand(name, arg)`: `"setup"` → `send("/setup")` (see step 3). `"remember"` → `backend.remember(botId, arg)` (`commands::remember` → `memory::remember_with` + a `System` note; errors on the chat's error line). `"memory"` → `EditBotDialog` with `initialTab="memory"`. The other two set `dialog` to `"clear-history"` or `"delete"`, which renders `ClearHistoryDialog` or `DeleteBotDialog` from `ConfirmDialog.tsx`. The sidebar `BotRow` / `TeamMemberRow` context menu opens the same two dialogs. `ConfirmDialog` shows the backend error if the action fails.
3. **/setup.** `backend.sendMessage(id, "/setup")` → `send_message` → `setup::command`. The command is matched without regard to case, and it refuses while the bot is running.
4. **Clear.** `ClearHistoryDialog` (TASK-006: unchecked → `backend.flushMemory` then `clearChat`; checked → `clearChat` then `forgetMemory`) → `backend.clearChat(botId)` → `commands::clear_chat`:
   - It refuses while a run is active (`BUSY`).
   - For a team id it clears the team chat and emits `kbot://cleared` and `kbot://teams`.
   - For a bot it calls `Store::clear_messages`, which deletes the `messages` rows, empties `preview`, and sets `claude_session_id` and `codex_session_id` to `NULL` in one transaction.
   - If the bot was `editing`, it sets `SetupState::Done` with no step. Then it emits `events::cleared` (`kbot://cleared`).
   - A `pending` bot gets `setup::restart`. Finally `events::bots_changed`.
   - `useMessages` empties the list on `onCleared`. The next message starts with `--session-id <new uuid>`.
5. **Delete.** `DeleteBotDialog` → `backend.deleteBot(botId)` → `commands::delete_bot`:
   - It refuses while running.
   - `leave_team` takes the bot out of its team and flow. It refuses for a team's orchestrator, or while the team is working.
   - `Store::delete_bot` deletes the row. The `bots_delete_messages` trigger deletes its messages.
   - It removes `agent::workdir` (`<data dir>/agents/<id>`) with `remove_dir_all`.
   - It spawns `claude::purge(&app, &workdir)` in the background. That runs `claude purge --yes <workdir>` with a 30 s timeout and logs failures, ignoring "No Claude Code project state found".
   - It emits `kbot://bots` and `kbot://teams`.
6. `App`'s selection effect sees the selected id is gone and opens the most recently active bot or team.
7. **Mock backend.** `mockBackend.clearChat` (empties `conversations`, calls `clearedListeners`, restarts `"kind"` for pending bots, ends an `"edit"` step) and `mockBackend.deleteBot` (removes the bot, its messages and step; no purge).

## Core files
| File | What to look at |
|---|---|
| `src/components/Composer.tsx` | `CommandName`, `COMMANDS` (`arg`), `commands` / `unlisted` filters, `run`, `remember`, `send`, `onKeyDown` |
| `src/components/ChatView.tsx` | `runCommand`, `remember`, `editTab`, `dialog` state, renders `ClearHistoryDialog` / `DeleteBotDialog` / `EditBotDialog` |
| `src/components/ConfirmDialog.tsx` | `DialogShell`, `ConfirmDialog`, `ClearHistoryDialog` (memory checkbox, save first, Clear anyway), `DeleteBotDialog` |
| `src/lib/memory.ts` | `parseRemember`, `REMEMBER_HINT`, `FINISH_SETUP`, `saveMemoryError` |
| `src/components/Sidebar.tsx` | `BotRow`, `TeamMemberRow`, `TeamGroup` context menus ("Clear History", "Delete Chat") |
| `src/components/teams/TeamChatView.tsx` | `Composer commands={["clear-history"]}` for team chats |
| `src/App.tsx` | selection effect that opens another chat after a delete |
| `src/lib/api.ts` | `clearChat`, `deleteBot`, `onCleared` |
| `src/lib/hooks.ts` | `useMessages` (`onCleared` empties the list) |
| `src-tauri/src/commands.rs` | `clear_chat`, `delete_bot`, `leave_team`, `send_message` (`/setup`) |
| `src-tauri/src/store.rs` | `clear_messages`, `delete_bot` |
| `src-tauri/src/claude.rs` | `purge` |
| `src-tauri/src/agent.rs` | `workdir` |
| `src-tauri/src/events.rs` | `cleared` (`kbot://cleared`), `bots_changed`, `teams_changed` |
| `src/lib/mockBackend.ts` | `clearChat`, `deleteBot` |

## Data
- `messages` rows of the bot are deleted (by `clear_messages`, or by the `bots_delete_messages` trigger from `0006_teams.sql` on delete).
- `bots.preview`, `bots.claude_session_id` and `bots.codex_session_id` are reset on clear. `config`, `setup_state`, tags and team membership are kept.
- On delete, the `bots` row goes, and so does the folder `<data dir>/agents/<bot id>/`. Claude Code's own per-project state for that folder is purged.
- Events: `kbot://cleared` (payload: the bot or team id), `kbot://bots`, `kbot://teams`.
- TS: `CommandName` in `Composer.tsx`. `Backend.clearChat` / `deleteBot` / `onCleared` in `api.ts`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `commands.test.ts` | the / menu filters commands, and /clear-history and /delete ask before acting | The whole "/" menu: list, filter, arrows, Escape, Tab, Enter. Cancel keeps messages. Confirmed clear and delete. A fully typed `/delete` sent with the button |
| `chat-menu.test.ts` | clearing a chat deletes its messages and starts a new Claude session | Right-click Clear History: rows deleted, new `--session-id`, a pending bot restarts setup |
| `chat-menu.test.ts` | deleting a chat removes the bot, its Claude Code state, and opens another one | Right-click Delete Chat: Cancel keeps it, bot and messages deleted, working folder removed, `claude purge --yes <dir>` run, another bot selected |
| `setup-command.test.ts` | /setup shows the current setup and saves a change made in words | Sends `/setup` and `/SETUP` as commands (case-insensitive) |
| `memory-ui.test.ts` | /remember adds a `you` fact with a note, the live session hears about it, and errors keep the text | `/remember <text>`, the note, the > 300 refusal keeping the text |
| `memory-ui.test.ts` | the switch is saved only with Save …; /remember refuses while it is off | `/remember` with memory off |
| `memory-ui-cases.test.ts` | TC-006-03, 09, 35, 36, 38, 41 | The empty `/remember` hint (typed, and picked from the menu), `/memory` (typed, picked, during setup), Clear History keep / Also forget / save failed → Clear anyway / Cancel / Cancel while saving, the next session's `# Memory` |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="the / menu filters|clearing a chat|deleting a chat|saves a change made in words" e2e/commands.test.ts e2e/chat-menu.test.ts e2e/setup-command.test.ts
```

## Notes
- Not covered by e2e: `/setup` hidden while running, the `BUSY` refusal for clear and delete, clearing while a `/setup` change is open, deleting a team member or orchestrator, and clearing a team chat.
- Only Claude Code's state is purged. Nothing is run for Codex threads (`codex.rs` has no purge), so a bot that ran on Codex leaves its Codex history behind. See [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md).
- The purge looks for the `claude` binary even if Claude was never checked this session (`find_binary` with the saved `claude_path`). In e2e it is `fake-claude.ts`, which logs the call to `FAKE_CLAUDE_LOG`.
- Where the data lives: [local-data.md](local-data.md). Clearing does not touch the unread flag. See [unread-counts-dock-badge.md](unread-counts-dock-badge.md).
