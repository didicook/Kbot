# Edit any time

> Released in v1.0.1 · Change a bot by typing /setup and saying what to change in your own words, or right-click it and choose Edit to change everything in one dialog.

## What it does
- **/setup in the chat** on a bot that is already set up:
  - Posts "Here's my current setup." with kind, notify, web, tools, folders, description, instructions and the "Each run" task, plus example requests.
  - You type a change in plain words ("Keep answers under 5 bullets", "Rename yourself to Week Planner", "Run at 7:00 on weekdays only", "Turn off web search or my MCP tools").
  - The agent CLI applies it and posts "Here's my updated setup. Save it?". Changed fields are marked "changed" and a new name is shown.
  - **Save** applies it and posts "Setup updated". **Exit setup** posts "Setup closed. Nothing changed." and marks any open change "Not saved".
  - A newer request replaces the change under review. Nothing is saved until you press Save.
- **/setup on a bot with no setup** (skipped onboarding, no team, no instructions) starts onboarding over. See [setup-in-chat.md](setup-in-chat.md).
- **Right-click → Edit** opens the Edit bot dialog with four tabs:
  - **Agent Info**: Name, Description, Instructions, Folders, "Search the web", "MCP servers & tools".
  - **AI Provider**: see [ai-model-per-bot.md](ai-model-per-bot.md).
  - **Memory** (TASK-006): the switch "Remember things between conversations", what the bot remembers and its controls; `/memory` opens the dialog here. See [memory.md](memory.md).
  - **Tags**: see [tags-filters-search.md](tags-filters-search.md).
  - Agent Info and AI Provider edits, and the memory switch, are held until **Save** (the Memory nav item shows the unsaved dot). Everything else on the Memory tab saves right away, like Tags. "Unsaved changes" shows when the draft differs. Cancel or Escape drops them. Nothing is posted in the chat.
- Edit is disabled in the menu while the bot is busy. Team members have the same Edit item.

## How it works
### /setup on a set-up bot
1. `Composer` sends "/setup" (typed, or picked from the "/" menu; see [chat-commands.md](chat-commands.md)). `ChatView.runCommand("setup")` → `backend.sendMessage(botId, "/setup")` → `commands::send_message`.
2. `send_message` matches `setup::COMMAND` with any capitalisation. It refuses while the bot is running (`BUSY`), saves the user message, and calls `setup::command`.
3. `setup::command`:
   - If `has_setup(bot)` is false (not `Done`, no `team_id`, empty instructions), it calls `setup::restart`.
   - Otherwise it calls `discard_changes`, then `enter(Step::Edit { draft: config, name: None })`, then posts `MessageBody::SetupCurrent`.
   - `Step::state()` keeps `setup_state = done` while `setup_step` is set. `Store` reads that as `Bot.editing = true`.
4. `ChatView` sees `bot.editing`, so it shows "Exit setup". Typed text now goes to `setup::answer_text` → `advance` → `apply(Step::Edit, Text)`, which returns `Next::Generate(Generate::Edit { request, draft, name })`. The old open review is discarded first.
5. `run_generate` (Edit branch):
   - Calls `agent::ask_json` with `EDIT_PROMPT`, `describe_edit(name, draft, request)` (the current setup as JSON plus the request) and `edit_schema()`.
   - `apply_edit` builds the new config, including `webAccess` and `extendedTools`. It keeps anything missing or invalid, clamps `everyMinutes`, expands `~`, and drops folders that do not exist (with a note). `edit_name` checks the proposed name with `Bot::clean_name`.
   - A date in the past is reverted by `scheduler::check_date`.
   - It posts the CLI's `note` as an `Agent` message, then a `SetupReview { previous: Some(old config), name }`. If nothing changed it says "That's how I'm set up already."
6. **Save** on the review card → `answer_setup` → `apply(Step::Edit, Card(Review))`, which copies the draft and applies the edited instructions and task. Then `advance` (`Next::Done`) calls `Store::set_name` if a new name was proposed, and `finish(updated = true)`: `SetupState::Done`, step cleared, `forget_sessions`, "Setup updated · …".
7. **Exit setup** → `backend.exitSetup` → `exit_setup` → `setup::exit_edit`. It cancels a running CLI call, calls `discard_changes` (sets `discarded: true` on open reviews), clears the step and posts "Setup closed. Nothing changed."

### Edit bot dialog
1. `Sidebar` `BotRow` (or `TeamMemberRow`) `onContextMenu` → `ContextMenu` → "Edit" → `EditBotDialog`.
2. The dialog keeps `name` and a `Draft` (`infoOf` + `aiOf` + `memory`) in local state. `initialTab` picks the first tab (`"ai"` from the AI chip's "More settings…", `"memory"` from `/memory`). The Memory tab body is `MemoryTab.tsx`, rendered inside the dialog's form so Save / Cancel are shared. `renamed`, `changed` and `dirty` compare the draft with `bot.config`.
3. `save()` calls `backend.renameBot(id, name)` if the name changed, then `backend.updateBotConfig(id, { ...bot.config, ...draft })` if the config changed. The schedule is kept as it is. Errors show in the dialog.
4. `commands::rename_bot` → `Bot::clean_name`, `Store::set_name`, `forget_sessions` (the system prompt names the bot), then `kbot://bots`.
5. `commands::update_bot_config`:
   - Dedupes folders and trims model names.
   - Validates the schedule (`Schedule::validate`, `scheduler::check_date`).
   - Saves with `Store::set_config`.
   - Calls `forget_sessions` only if something other than provider, model, codex model or effort changed.
6. **Mock backend.** `setupCommand`, `advance` (`"edit"` step; `think()` then a review that renames on "rename (yourself) to …" or appends the text to the instructions), `exitSetup`, `renameBot` and `updateBotConfig` in `src/lib/mockBackend.ts`.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/setup.rs` | `COMMAND`, `command`, `has_setup`, `Step::Edit`, `Generate::Edit`, `exit_edit`, `discard_changes`, `describe_edit`, `edit_schema`, `apply_edit`, `edit_name`, `EDIT_PROMPT`, `finish` |
| `src-tauri/src/commands.rs` | `send_message` (`setup_command`), `exit_setup`, `rename_bot`, `update_bot_config` |
| `src-tauri/src/store.rs` | `bot_from_row` (`editing`), `set_name`, `set_config`, `forget_sessions` |
| `src-tauri/src/models.rs` | `MessageBody::SetupCurrent`, `MessageBody::SetupReview` (`previous`, `name`, `discarded`), `AgentConfig`, `Bot::editing` |
| `src/components/messages/SetupCards.tsx` | `SetupCurrentCard`, `SetupReviewCard` (Save, Edit, "changed" marks, "Not saved"), `Summary` |
| `src/components/ChatView.tsx` | `runCommand`, `inSetup`, "Exit setup" link |
| `src/components/EditBotDialog.tsx` | `EditBotDialog`, `EditBotTab`, `infoOf`, `draftOf`, `save`; `TagsTab`, `BotAiFields` and `MemoryTab.tsx` are other tabs |
| `src/components/Sidebar.tsx` | `BotRow` and `TeamMemberRow` context menus ("Edit", disabled while `busy`) |
| `src/lib/api.ts` | `sendMessage`, `exitSetup`, `renameBot`, `updateBotConfig` |
| `src/lib/mockBackend.ts` | `setupCommand`, `advance`, `discardChanges`, `exitSetup`, `renameBot`, `updateBotConfig` |

## Data
- `bots.name`, `bots.config` (`AgentConfig` JSON), `bots.setup_state`, `bots.setup_step` (holds `Step::Edit { draft, name }` while editing, so it survives a restart).
- `bots.claude_session_id` / `codex_session_id` are set to `NULL` after a saved change (`forget_sessions`).
- `Bot.editing` is not a column. `bot_from_row` derives it from `setup_state = 'done'` with a non-null `setup_step`.
- TS: `Bot.editing`, `AgentConfig`, the `setupCurrent` / `setupReview` members of `MessageBody` in `src/lib/types.ts`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `setup-command.test.ts` | /setup shows the current setup and saves a change made in words | Current setup card, change in words, "changed" mark, Save, new session. Then `/SETUP`, Exit setup, "Not saved" |
| `setup-command.test.ts` | /setup renames the bot once the change is saved | "Rename yourself to …": name shown in review, not saved before Save, sidebar renamed, session reset |
| `setup-command.test.ts` | /setup on a bot that skipped setup starts onboarding | The `has_setup` = false branch |
| `setup-command.test.ts` | Edit in a bot's menu changes its setup in a dialog, not in the chat | Agent Info tab: Cancel keeps the config; Save renames and changes description, instructions and web search; schedule kept; no chat cards |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 e2e/setup-command.test.ts
```

## Notes
- Not covered by e2e: Folders and "MCP servers & tools" in the dialog, schedule changes made through `/setup`, and `/setup` on a team member (`has_setup` via `team_id`). Rust unit tests cover these rules: `edit_takes_requests_then_saves_the_draft`, `setup_command_edits_bots_set_up_any_way`, `apply_edit_keeps_what_claude_got_wrong`, `edit_name_keeps_a_name_that_doesnt_fit` (`cargo test` in `src-tauri/`).
- `memory-ui.test.ts` and `memory-ui-cases.test.ts` open the Edit dialog's Memory tab (switch saved only with Save, read-only when off, edits that save at once). See [memory.md](memory.md).
- `tags.test.ts` also opens the Edit dialog, but for the Tags tab. See [tags-filters-search.md](tags-filters-search.md).
- The chat header's Settings panel (`SettingsPanel`) is a third place that calls `updateBotConfig` (description, instructions, schedule, access, model). It also has "Redo setup". Schedule details: [scheduled-jobs.md](scheduled-jobs.md).
- Clearing history while editing drops the edit (`clear_chat` sets `SetupState::Done` with no step).
- The `/setup` change call (`ask_json`) runs on the bot's provider with no tools and no saved session, so it never touches the chat session.
