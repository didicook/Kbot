# Unread counts and Dock badge

> Released in v1.0.0 · When a scheduled job posts a result or question while you aren't looking at that chat, the bot gets an unread dot in the sidebar and the Dock icon shows how many chats are unread.

## What it does
- A scheduled job run marks its bot **unread** when it finishes (with a result or an error) or when it stops to ask a question or approval. This only happens if that chat isn't on screen in the focused window.
- The sidebar shows a blue dot (`bg-unread`, the `--color-unread` token in `index.css`, title "New result") on the bot's row. A collapsed team row shows the dot if the team chat or any member is unread.
- The macOS Dock badge shows the number of unread chats (bots plus teams). The badge clears at zero.
- Opening the chat while the window is focused marks it read. The badge comes back after a restart if results are still unread.
- Normal chat replies never mark a bot unread. A run you stop yourself doesn't either.

## How it works
1. **Job ends.** In `agent::run`, after the CLI exits, `if job && !stopped { mark_unread(app, bot_id) }`. `job` is true only for `Trigger::Job` (scheduler or "Run now", see `scheduled-jobs.md`).
2. **Job asks something.** In `Reply::on_event`, `Event::PermissionRequest` calls `mark_unread` when `self.job` is set, before posting the card (see `questions-and-approvals.md`).
3. **`agent::mark_unread`.** It returns early if `AppState.viewing` equals the bot id. Otherwise it calls `Store::set_unread(bot_id, true)`. That function returns whether the flag changed. If it changed, `events::bots_changed` runs.
4. **`events::bots_changed`.** It counts `bots.unread` plus `teams.unread` and calls `badge()`, which runs `window.set_badge_count(Some(n))` on the `"main"` window, or `None` at zero. Then it emits `kbot://bots`. `events::teams_changed` does the same for teams. Teams set their own flag with `teams::mark_unread` → `Store::set_team_unread` (see `agent-teams.md`).
5. **UI list.** `useBots()` in `hooks.ts` listens with `backend.onBots`. `Sidebar.tsx`'s `BotRow` renders `data-testid="bot-unread"` when `bot.unread`. `TeamGroup` and the member rows show the same dot.
6. **Marking read.** `App.tsx` computes `viewing = focused && chatShown ? selectedId : null`. `focused` comes from `useWindowFocused`. `chatShown` is false while a Connect screen replaces the chat. On change it calls `backend.setViewing` → `set_viewing`. That stores `AppState.viewing`, clears the flag with `set_unread(false)` and `set_team_unread(false)`, and emits `bots_changed` / `teams_changed`, which also updates the badge.
7. **Startup.** `lib.rs` calls `events::bots_changed(app.handle())` right after `AppState` is managed, so the badge shows the unread count saved from last time.
8. **Mock backend.** `mockBackend.ts` keeps a `viewing` variable. `runNow` sets `b.unread = true` after its scripted reply unless the bot is being viewed. `setViewing` clears the bot or team flag. `markUnread(teamId)` handles teams. There is no Dock badge in the browser build.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/agent.rs` | `mark_unread`; the `job && !stopped` check in `run`; `Reply::on_event` for `PermissionRequest` |
| `src-tauri/src/events.rs` | `bots_changed`, `teams_changed`, `badge`: Dock badge count |
| `src-tauri/src/commands.rs` | `set_viewing` |
| `src-tauri/src/store.rs` | `set_unread`, `set_team_unread` (both return "changed"); `bot_from_row` reads `unread` |
| `src-tauri/src/lib.rs` | `AppState.viewing`; startup `events::bots_changed` |
| `src-tauri/src/teams.rs` | `mark_unread` for team chats |
| `src/App.tsx` | `viewing` effect calling `backend.setViewing` |
| `src/lib/hooks.ts` | `useWindowFocused`, `useBots` |
| `src/components/Sidebar.tsx` | `BotRow` (`bot-unread` dot), `TeamGroup` (`unreadMember`), member rows |
| `src/lib/mockBackend.ts` | `setViewing`, `runNow`, `markUnread` |

## Data
- `bots.unread INTEGER NOT NULL DEFAULT 0`, added by migration `0003_unread.sql`.
- `teams.unread`, created in `0006_teams.sql`.
- Rust `Bot::unread`, `Team::unread`; TS `Bot.unread`, `Team.unread` in `types.ts`.
- `AppState.viewing: Mutex<Option<String>>`. This is in memory only.
- Exported files (`sharing.rs`) don't carry the flag. Imported bots start read.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `onboarding.test.ts` | a bot can run on an interval instead of daily | A result seen as it arrives stays read. A `run_now` while another chat is open shows the `bot-unread` dot. Opening the bot clears it, and the DB ends with `unread = 0` |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="run on an interval" e2e/onboarding.test.ts
```

## Notes
- **Not tested:** the Dock badge itself, because WebDriver can't read it. Also untested: the unread mark from a question asked during a job, the window-blur case (`focused` false), team unread dots, and the badge being restored on startup.
- The release notes say "unread count in the sidebar". The code stores a boolean per chat and draws a **dot**, not a number. The Dock badge counts unread **chats**, not results.
- `mark_unread` and `set_viewing` compare raw ids, and a team chat's id is the team id, so the same `viewing` value serves bots and teams.
- An early failure (CLI not ready) returns from `run` before `mark_unread`, so it doesn't mark the bot unread.
- Related: `scheduled-jobs.md`, `questions-and-approvals.md`, `agent-teams.md`.
