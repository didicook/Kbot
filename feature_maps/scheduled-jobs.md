# Scheduled jobs

> Released in v1.0.0 · A bot can run a task by itself (daily on chosen weekdays, every few minutes or hours, once on a date, or monthly) and post the result in its chat.

## What it does
- Four kinds of job: **Daily** at a time on chosen weekdays, **Interval** every N minutes (5 min to 24 h) on chosen weekdays, **On a date** once at a date and time, or **monthly** on that day. In shorter months a monthly job runs on the last day.
- You set it up in onboarding ("Run a daily job", "Run on an interval", "Schedule a task") or later in the bot's Settings panel (click the chat header). There, "Scheduled job" has a toggle and Daily / Interval / On a date pills.
- Jobs only run while Kbot is open. A missed daily, interval or monthly run is skipped, not caught up. A missed one-time task runs as soon as the app opens and says "Due … , running late".
- Each run posts a system line ("Daily job · 08:00", "Every 15 min · 10:42", "Scheduled task · Run now") and then the streamed reply.
- "Run now" is in the Settings panel for every job. A task on a date also has "Run now" in the chat header.
- "Notify me when it's done" shows a macOS notification with the start of the reply. It is on by default, but off for new interval jobs.
- The sidebar row shows a clock icon with a tooltip such as "Runs weekdays at 08:00". A result that comes in while you're away marks the bot unread (see `unread-counts-dock-badge.md`).

## How it works
1. **Setup in onboarding.** `setup::apply` handles `Step::Kind`: the option (`DAILY`, `INTERVAL`, `ON_DATE`) creates `Schedule::default()`, `Schedule::interval()` or `Schedule::on_date(tomorrow)`. `Step::Schedule` posts a `MessageBody::SetupSchedule` card, rendered by `SetupScheduleCard` (`SetupCards.tsx`) with `TimeInput`, `DayPicker`, `IntervalPicker` and `DatePicker` from `fields.tsx`. Submitting calls `backend.answerSetup` → `answer_setup` → `setup::answer_card`, which runs `Schedule::validate` and `scheduler::check_date`. When setup ends, `setup::finish` posts "Setup complete · Next run: …" using `scheduler::next_run` and `describe_next_run`. The steps are covered in `setup-in-chat.md`.
2. **Editing in Settings.** `SettingsPanel` edits a draft `AgentConfig.schedule` and calls `backend.updateBotConfig` → `update_bot_config`. That runs `validate()` and `check_date`, saves with `Store::set_config`, and calls `forget_sessions`, because the system prompt describes the job. The Edit dialog (`EditBotDialog`) keeps the schedule as it is (see `edit-any-time.md`). `/setup` can change it in words through `setup::apply_edit`.
3. **Scheduler loop.** `lib.rs` calls `scheduler::start` at launch. It ticks every 30 s (`TICK`). The first tick fires at once. `run_due` loads `Store::scheduled_bots`, which are bots whose setup isn't pending and whose `config.schedule` is set. Then:
   - Interval jobs: `is_due_interval`. The `Armed` map holds when counting started (app start, or when the interval changed), so opening the app doesn't fire them at once.
   - Daily and dated jobs: `is_due`. It uses `slot` or `dated_runs`, compared against `last_run_at` and `started_at`. Only a one-time task (`is_one_time`) ignores `started_at`, so it gets caught up.
4. If due, `Runs::start` claims the bot. If the bot is busy (for example you're chatting), it retries on the next tick. `Store::set_last_run_at` is saved before the run starts. `late_run` / `describe_late` give the late label. Then `agent::spawn(…, Trigger::Job { manual: false, late })`.
5. **Run now.** `SettingsPanel` or the `ChatView` header button calls `backend.runNow` → `run_now`. It refuses a bot with no schedule, or a busy bot (`BUSY`). It sets `last_run_at` and spawns `Trigger::Job { manual: true, late: None }`.
6. **The run.** `agent::run` posts the "job · when" system line. Then it builds the `RunSpec`: `prompt()` produces "It's time for your daily job. Do it now and post the result." plus `schedule.task`, and `system_prompt()` adds a "# Daily job" / "# Scheduled job" / "# Scheduled task" section. The run resumes the bot's saved session, on Claude (`claude::run`) or Codex (`codex::run`). `Reply::on_event` streams text into an agent bubble through `kbot://message`.
7. **Result.** When the run ends, `notify()` fires if `schedule.notify` is on. `mark_unread` runs unless the run was stopped. The UI's `useMessages` and `useBots` hooks pick up `kbot://message` and `kbot://bots`.
8. **Mock backend.** `mockBackend.ts` checks schedules with `validateSchedule` / `checkDate` in `updateBotConfig`, and `runNow` posts the system line and a scripted reply, then marks the bot unread if it isn't being viewed. It has **no scheduler loop**: jobs never fire by themselves in the browser build.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/scheduler.rs` | `start`, `run_due`, `is_due`, `is_due_interval`, `dated_runs`, `late_run`, `next_run`, `check_date`, `describe_next_run`: when jobs fire; unit tests at the bottom |
| `src-tauri/src/agent.rs` | `Trigger::Job`, `run` (job header line, `mark_unread`), `prompt`, `system_prompt`, `describe_every`, `describe_date`, `notify` |
| `src-tauri/src/models.rs` | `Schedule` (`validate`, `interval`, `on_date`, `MIN_EVERY`/`MAX_EVERY`/`DEFAULT_EVERY`), `Weekday`, `MessageBody::SetupSchedule`, `SetupAnswer::Schedule` |
| `src-tauri/src/setup.rs` | `DAILY`/`INTERVAL`/`ON_DATE`, `apply` (Kind and Schedule steps), `finish`, `apply_edit` |
| `src-tauri/src/commands.rs` | `run_now`, `update_bot_config` |
| `src-tauri/src/store.rs` | `scheduled_bots`, `set_last_run_at` |
| `src-tauri/src/lib.rs` | `scheduler::start` in `setup` |
| `src/components/SettingsPanel.tsx` | `KINDS`, `kindOf`, `switchTo`, Run now button |
| `src/components/messages/SetupCards.tsx` | `SetupScheduleCard`, `jobKind` |
| `src/components/fields.tsx` | `IntervalPicker`, `DatePicker`, `DayPicker`, `TimeInput`, `describeSchedule`, `validEvery` |
| `src/components/ChatView.tsx` | `isTask` header "Run now" |
| `src/components/Sidebar.tsx` | `BotRow` clock icon with `describeSchedule` tooltip |
| `src/lib/types.ts` | `Schedule`, `DEFAULT_SCHEDULE`, `INTERVAL_SCHEDULE`, `dateSchedule`, `MIN_EVERY`/`MAX_EVERY` |
| `src/lib/mockBackend.ts` | `validateSchedule`, `checkDate`, `runNow` |

## Data
- `bots.config` (migration 0002): `AgentConfig` JSON. `schedule` is `null` for a chat bot, or `{ time, days, everyMinutes, date, monthly, task, notify }`. New fields need no migration.
- `bots.last_run_at` (0002): epoch ms of the last run, scheduled or "Run now". Shown as "Last run" in Settings.
- `bots.setup_state`: `scheduled_bots` skips `'pending'`.
- Messages: `System` lines and `Agent` replies in `messages.body`.
- TS: `Schedule`, `AgentConfig.schedule`, `Bot.lastRunAt`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | Sets up a daily weekday job in onboarding; checks the clock tooltip and the saved `schedule` JSON |
| `onboarding.test.ts` | a bot can run on an interval instead of daily | Interval setup and validation, "Run now" from Settings, switching to 2 hours, and `notify: false` by default |
| `onboarding.test.ts` | a bot can do a task on a date, every month | Monthly date task, past-date rejection, "Run now" in the header, and the scheduler catching up a missed one-time task on relaunch |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="set up in the chat, then replies|run on an interval|task on a date" e2e/onboarding.test.ts
```

## Notes
- Only the late one-time task in the date test shows the scheduler firing by itself. No e2e test checks a daily or interval job firing on its clock. Those rules are covered by the Rust unit tests in `scheduler.rs` (`cargo test` in `src-tauri`).
- "Run now" also counts as the last run. For an interval job the next run is N minutes later. A manual run before a daily slot doesn't cancel that slot (`a_manual_run_before_the_slot_doesnt_cancel_it`).
- If the CLI isn't ready, `bot_binary` fails after the header line is posted. The error is posted as a system message, but the bot is **not** marked unread.
- Changing the schedule starts a new CLI session (`forget_sessions`), because the job is part of the system prompt.
- Interval jobs ask the model to answer in one short line when nothing changed.
- A late one-time task is labelled "running late" only when it starts more than `LATE_AFTER` (5 min) after its time.
- Related: `setup-in-chat.md`, `edit-any-time.md`, `unread-counts-dock-badge.md`, `ai-model-per-bot.md` (which CLI and model a job runs on).
