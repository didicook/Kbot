# Setup in the chat

> Released in v1.0.0 · A new bot asks what it should do, then writes its own instructions for you to confirm.

## What it does
- A new bot greets you in its chat: "Hi, I'm <name>! What should I do for you?". It offers four buttons: **Chat with me**, **Run a daily job**, **Run on an interval**, **Schedule a task**.
- It then asks you to describe the job in your own words.
- For a scheduled kind, a schedule card asks for the time and days, an interval, or a date (once or monthly), plus a "Notify me" switch.
- Next comes "Any folders I should look into?" (folder picker, Skip / Continue). There is no web question: new bots start with web search and MCP servers & tools on (`AgentConfig::for_new_bot`); the review card shows both (Web, Tools) and `/setup` or Edit › Agent Info turns them off.
- The agent CLI asks up to 3 clarifying questions, one at a time. You answer them by typing.
- The CLI writes the instructions (and, for a scheduled job, the "Each run" task). A review card shows them: **Looks good**, or **Edit** to change the text first.
- Confirming posts "Setup complete", plus "Next run: …" or "Runs every …" for scheduled bots.
- **Skip setup** under the chat ends onboarding at any time ("Setup skipped. Type /setup any time to set me up.").
- **Redo setup** in the chat's Settings panel starts onboarding over.
- Quitting mid-setup is safe: the current step is saved and the bot picks up from there.

## How it works
1. **Start.** `commands::create_bot` calls `setup::ensure`. `ChatView` also calls `backend.ensureSetup` (→ `ensure_setup`) whenever a bot with `setupState === "pending"` or `editing` opens. `setup::ensure` is idempotent:
   - With no saved step, it calls `enter(Step::Kind)`.
   - With `Step::Generating`, it restarts the CLI call that was cut off by a quit.
2. **Steps.** `setup::Step` is `Kind → Description → Schedule (only if scheduled) → Workspace → Generating{Questions} → Clarify → Generating{Review} → Review`. `Step::Web` is kept only to finish a setup saved before the upgrade (a bot waiting on the web question still gets its card and goes on to Workspace). `enter()` saves the step in `bots.setup_step` (`Store::set_setup`) and posts the matching card with `agent::post`:
   - `SetupChoice` for Kind (and a legacy Web card).
   - `Agent` text for Description and the Clarify questions.
   - `SetupSchedule`, `SetupFolders`, then `SetupReview` with `previous: None`. The review card's `Summary` rows: Kind, Notify, Web, Tools ("Your MCP servers & tools" + "Uses your MCP servers without asking", or "Isolated"), Folders.
3. **Card answers.** `SetupCards.tsx` (`SetupChoiceCard`, `SetupScheduleCard`, `SetupFoldersCard`, `SetupReviewCard`) calls `backend.answerSetup(botId, messageId, answer)` through `useAnswer`. That goes to `answer_setup` → `setup::answer_card`, which:
   - checks the card is still open and matches the step (`card_matches`);
   - validates with `apply()` before locking, so a bad schedule leaves the card editable;
   - locks the card with `mark_answered` and calls `advance()`.
4. **Typed answers.** `send_message` sees `setup_state = pending` and calls `setup::answer_text` → `advance(Input::Text)`. It does not claim a run or call the CLI. If the text does not fit the step, `advance` posts the hint from `apply()` as an `Agent` message instead of failing the send ("Please answer with the card above, or skip setup.").
5. **Pure state machine.** `setup::apply(step, input, &mut config)` updates `AgentConfig` (schedule via `Schedule::interval` / `Schedule::on_date`, `web_access`, `workspace_folders` via `dedupe`, `instructions`) and returns `Next::Ask`, `Next::Generate` or `Next::Done`. `advance` saves the config with `Store::set_config` after each step.
6. **CLI calls.** `Next::Generate` saves `Step::Generating`, claims the bot with `Runs::start` (so the typing indicator shows), and calls `generate()` → `run_generate()`. This calls `agent::ask_json` with a JSON schema:
   - `QUESTIONS_PROMPT` + `describe_for_claude(bot)` returns up to 3 questions. An empty list skips straight to Review.
   - `REVIEW_PROMPT` + the clarifications returns `instructions` and `task`. If the call fails, the description is used instead.
   - `ask_json` uses `Session::Ephemeral` (`--no-session-persistence`), `Tools::None` and `--json-schema`, on the bot's own provider and model.
   - If the step changed while the CLI was thinking (skip, restart), the result is dropped.
7. **Finish.** `Next::Done` → `setup::finish`. It sets `SetupState::Done` with no step, calls `forget_sessions` so the first chat starts with the new system prompt, and posts the "Setup complete · …" `System` message (`scheduler::next_run` / `describe_next_run`).
8. **Skip and redo.** "Skip setup" → `skip_setup`, which cancels any run and calls `setup::skip` (`SetupState::Skipped`). "Redo setup" (`SettingsPanel`) → `redo_setup` → `forget_sessions` + `setup::restart` (`Pending`, step cleared, then `ensure`); the saved config, including the Web and Tools switches, is kept. Clearing the history of a pending bot also calls `setup::restart` (see [chat-commands.md](chat-commands.md)).
9. **Mock backend.** `mockBackend.ts` mirrors this with string steps:
   - `createBot` starts from `newBotConfig()`; `enter`, `advance` and `finish` post the same cards (Description → Workspace, Schedule → Workspace). `/setup` restart keeps `webAccess` / `extendedTools`.
   - `think()` stands in for the CLI with a 900 ms timer and asks one fixed clarifying question.
   - `answerSetup`, `ensureSetup`, `skipSetup` and `redoSetup` match the Tauri commands.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/setup.rs` | `Step`, `Generate`, `apply`, `ensure`, `enter`, `advance`, `answer_card`, `answer_text`, `generate`, `run_generate`, `finish`, `skip`, `restart`, `describe_for_claude`, `QUESTIONS_PROMPT`, `REVIEW_PROMPT` |
| `src-tauri/src/commands.rs` | `create_bot`, `send_message` (the `in_setup` branch), `ensure_setup`, `answer_setup`, `skip_setup`, `redo_setup` |
| `src-tauri/src/agent.rs` | `ask_json` / `structured`: one-off schema calls with no tools; `post` |
| `src-tauri/src/claude.rs` | `ask_json`, `Session::Ephemeral`, `RunSpec::args` (`--json-schema`) |
| `src-tauri/src/models.rs` | `SetupState`, `SetupAnswer`, `MessageBody::SetupChoice` / `SetupSchedule` / `SetupFolders` / `SetupReview`, `Schedule` |
| `src-tauri/src/store.rs` | `setup_step`, `set_setup`, `set_config`, `forget_sessions`; `bot_from_row` derives `editing` |
| `src/components/messages/SetupCards.tsx` | `useAnswer`, `SetupChoiceCard`, `SetupScheduleCard`, `SetupFoldersCard`, `SetupReviewCard`, `Summary` |
| `src/components/fields.tsx` | `TimeInput`, `DayPicker`, `IntervalPicker`, `DatePicker`, `FolderList`, `describeSchedule` used by the cards |
| `src/components/ChatView.tsx` | `ensureSetup` effect, "Skip setup" link, `MessageItem` card switch |
| `src/components/SettingsPanel.tsx` | "Redo setup" button |
| `src/lib/mockBackend.ts` | `enter`, `advance`, `think`, `finish`, `answerSetup`, `ensureSetup`, `skipSetup`, `redoSetup` |

## Data
- `bots.setup_state` (`'pending' | 'done' | 'skipped'`) and `bots.setup_step` (`setup::Step` as JSON, `NULL` when not onboarding), both from `0002_agent_config.sql`. Bots that existed before that migration start as `pending`.
- `bots.config` (`AgentConfig` JSON): `description`, `instructions`, `schedule` (`time`, `days`, `everyMinutes`, `date`, `monthly`, `task`, `notify`), `webAccess`, `extendedTools`, `workspaceFolders`. New bots get `webAccess` and `extendedTools` on; configs without the keys read `false`.
- The cards are `messages` rows. Their `body` holds the answered state (`selected`, `submitted`, `confirmed`).
- TS: `SetupState`, `SetupAnswer`, the `setup*` members of `MessageBody`, `AgentConfig`, `Schedule` in `src/lib/types.ts`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | Full daily-job onboarding: kind, description, schedule, folders (no web question), clarifying question, review with Web and Tools rows, "Setup complete". Checks `setup_state`, `setup_step`, config (`webAccess`, `extendedTools` on) and that helpers run isolated with `--json-schema` and no tools |
| `onboarding.test.ts` | a bot can run on an interval instead of daily | Interval branch of the schedule card, including validation (2 min refused) |
| `onboarding.test.ts` | a bot can do a task on a date, every month | Date branch: past date refused, monthly on the 31st, "Next run" text |
| `setup-command.test.ts` | /setup on a bot that skipped setup starts onboarding | "Skip setup", then `/setup` restarts onboarding (`setup_state` back to `pending`) |
| `chat-menu.test.ts` | clearing a chat deletes its messages and starts a new Claude session | Second half: clearing a pending bot starts its setup over |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="set up in the chat|on an interval instead|task on a date|skipped setup starts onboarding|starts a new Claude session" e2e/onboarding.test.ts e2e/setup-command.test.ts e2e/chat-menu.test.ts
```

## Notes
- Not covered by e2e: resuming a setup after a quit (`ensure` with `Step::Generating`), "Redo setup" in the Settings panel, the **Edit** button on the review card, and a failed CLI call falling back to the description.
- `fake-claude.ts` always returns one clarifying question ("Which topics matter most to you?") and builds the instructions from the prompt. The real CLI may return none.
- The scheduler skips bots whose `setup_state` is `pending` (`Store::scheduled_bots`). How jobs run: [scheduled-jobs.md](scheduled-jobs.md).
- If the bot's provider is not ready, `ask_json` fails and the review falls back to the description. The Connect screen is covered in [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md).
- Changing a bot after setup (`/setup` on a set-up bot, `Step::Edit`) is in [edit-any-time.md](edit-any-time.md).
- Rust unit tests in `setup.rs` cover `apply` step by step (`daily_job_walks_every_step`, `interval_job_runs_every_few_minutes`, `a_task_runs_on_a_date`, `chat_agent_goes_from_description_to_folders`, `legacy_web_step_still_answers`, `rejects_answers_that_dont_fit`, `step_round_trips_as_json`). Run them with `cargo test` in `src-tauri/`.
- Design history: `specs/agent-setup-and-claude-cli.md`.
