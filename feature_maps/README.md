# Feature maps

One file per feature from the Kbot release notes (1.0.0 to 1.0.5). Each one says what the feature does, how it works end to end, which files and symbols to open, and which e2e tests cover it.

Read the feature's file before changing it. Then run only the tests it lists.

## Features

| Feature | Release | e2e tests |
|---|---|---|
| [Personal agents](personal-agents.md) | 1.0.0 | 3 |
| [Setup in the chat](setup-in-chat.md) | 1.0.0 | 5 |
| [Scheduled jobs](scheduled-jobs.md) | 1.0.0 | 3 |
| [Unread counts and Dock badge](unread-counts-dock-badge.md) | 1.0.0 | 1 |
| [Questions and approvals](questions-and-approvals.md) | 1.0.0 | 1 |
| [Your data stays local](local-data.md) | 1.0.0 | 5 |
| [Edit any time](edit-any-time.md) | 1.0.1 | 6 |
| [Bot pictures and a resizable sidebar](bot-pictures-resizable-sidebar.md) | 1.0.1 | 1 |
| [Claude or Codex, plus dark mode](claude-or-codex-dark-mode.md) | 1.0.2 | 3 |
| [Tags, filters and search](tags-filters-search.md) | 1.0.3 | 1 |
| [Chat commands](chat-commands.md) | 1.0.3 | 9 |
| [Agent Teams](agent-teams.md) | 1.0.4 | 1 |
| [MCP servers and tools](mcp-servers-and-tools.md) | 1.0.4 | 1 |
| [An AI model for each bot](ai-model-per-bot.md) | 1.0.5 | 2 |
| [Antigravity as an AI agent](antigravity-provider.md) | unreleased | 3 |
| [Bot memory](memory.md) | unreleased | 52 |

Export and import (`sharing.rs`, `ImportDialog.tsx`, `e2e/sharing.test.ts`) is on `dev` but not in a release yet, so it has no file here.

## Running e2e tests

The tests drive the real app through WebDriver, with `e2e/fake-claude.ts` in place of the `claude` CLI and `e2e/fake-agy.ts` in place of Antigravity's `agy`. There is no fake Codex.

```sh
npm run test:e2e                      # everything
npm run build:e2e                     # build once, then run only some:
node --test --test-concurrency=1 --test-name-pattern="<regex>" e2e/<file>.test.ts [more files]
```

Put `--test-name-pattern` before the file names. Node ignores it after them and runs every test in the file.

Rebuild with `npm run build:e2e` after changing app code (Rust or frontend). Changing only a test file doesn't need a rebuild.

## Which features each test covers

Use this when a test fails, or to see what a test protects.

| Test file | Test | Features |
|---|---|---|
| `antigravity.test.ts` | Antigravity is picked in Settings, then a new bot is set up and chats through agy | antigravity-provider, setup-in-chat |
| `antigravity.test.ts` | Connect Antigravity is shown until agy is signed in | antigravity-provider |
| `antigravity.test.ts` | a bot runs on its own Antigravity model while Kbot stays on Claude, and a lost conversation starts over | antigravity-provider, ai-model-per-bot |
| `app-settings.test.ts` | runs use Sonnet 5.5 until another default model is saved | claude-or-codex-dark-mode, ai-model-per-bot |
| `chat-menu.test.ts` | clearing a chat deletes its messages and starts a new Claude session | chat-commands, personal-agents, setup-in-chat, local-data |
| `chat-menu.test.ts` | deleting a chat removes the bot, its Claude Code state, and opens another one | chat-commands, local-data |
| `commands.test.ts` | the / menu filters commands, and /clear-history and /delete ask before acting | chat-commands |
| `create-bot.test.ts` | a new bot is saved to SQLite and listed in the sidebar | personal-agents, bot-pictures-resizable-sidebar, local-data |
| `memory.test.ts` | a new bot has memory on and empty; facts and the summary round-trip within the limits | memory, local-data |
| `memory-cases.test.ts` | all 14 `TC-003-…` cases (storage rules: limits, versions, secrets, forget, delete, export) | memory, local-data |
| `memory-inject-cases.test.ts` | all 10 `TC-004-…` cases (memory in new sessions, `<memory_update>`, switch, provider switch, Run now) | memory, antigravity-provider, chat-commands |
| `memory-compact.test.ts` | all 6 tests (background updates, protected facts, failures, the switch, job results) | memory |
| `memory-compact-cases.test.ts` | all 7 `TC-005-…` cases | memory |
| `memory-ui.test.ts` | /remember adds a `you` fact with a note, the live session hears about it, and errors keep the text | memory, chat-commands |
| `memory-ui.test.ts` | Edit › Memory: add, edit, pin, delete, summary, Undo step by step, Forget everything | memory, edit-any-time |
| `memory-ui.test.ts` | Update now: Memory updated / Nothing new; failures show, then the error line; a success clears it | memory |
| `memory-ui.test.ts` | the three Clear History tests (keep memory, failed save → Clear anyway, Also forget) | memory, chat-commands |
| `memory-ui.test.ts` | the switch is saved only with Save; off makes the tab read-only; on again learns the off period | memory, edit-any-time |
| `memory-ui.test.ts` | a background change refreshes the open tab, keeps the edit in progress, then refuses it with Reload | memory |
| `memory-ui.test.ts` | /memory opens Edit on the Memory tab | memory, chat-commands |
| `memory.test.ts` | deleting a bot deletes its memory; an exported file has none and an imported bot starts empty | memory, local-data |
| `memory-inject.test.ts` | Claude: memory starts every new session, survives Clear History, reaches a live session once, and the switch turns it off | memory, chat-commands, edit-any-time |
| `memory-inject.test.ts` | Antigravity: memory in <system_instructions>, an update on resume, and a lost conversation starts over with memory | memory, antigravity-provider |
| `memory-inject.test.ts` | Run now: a scheduled job's run gets the bot's memory | memory, scheduled-jobs |
| `onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | personal-agents, setup-in-chat, scheduled-jobs, claude-or-codex-dark-mode, mcp-servers-and-tools, local-data |
| `onboarding.test.ts` | a bot can run on an interval instead of daily | scheduled-jobs, setup-in-chat, unread-counts-dock-badge |
| `onboarding.test.ts` | a bot can do a task on a date, every month | scheduled-jobs, setup-in-chat |
| `onboarding.test.ts` | Connect Claude is shown until Claude Code is signed in | claude-or-codex-dark-mode |
| `permissions.test.ts` | questions and tool approvals are answered in the chat | questions-and-approvals, local-data |
| `setup-command.test.ts` | /setup shows the current setup and saves a change made in words | edit-any-time, chat-commands |
| `setup-command.test.ts` | /setup renames the bot once the change is saved | edit-any-time |
| `setup-command.test.ts` | /setup on a bot that skipped setup starts onboarding | edit-any-time, setup-in-chat |
| `setup-command.test.ts` | Edit in a bot's menu changes its setup in a dialog, not in the chat | edit-any-time |
| `sharing.test.ts` | an agent is exported to a file and imported as a new bot with its settings and tags | ai-model-per-bot (saved effort survives export) |
| `sharing.test.ts` | a team is exported with its orchestrator, members, roles and flow, and imported as a new team | agent-teams (only e2e that creates a team) |
| `tags.test.ts` | tags are made, changed and put on bots from the Edit dialog, and filter the sidebar | tags-filters-search |

## Gaps in e2e coverage

Each feature file's Notes has the details. The largest gaps:

- **Agent Teams:** no test runs a team. Planning, review, the Plan card controls, @mentions, Team settings and disbanding are covered only by Rust unit tests in `teams.rs`.
- **Codex:** never tested end to end. Dark mode and resizing the sidebar have no e2e tests either.
- **Dock badge:** WebDriver can't read it, so it isn't tested.
- **Scheduler:** daily and interval jobs firing on time are tested only by unit tests in `scheduler.rs`.

Run the Rust unit tests with `cd src-tauri && cargo test`. Run the TS unit tests (`unit/memory.test.ts`, `unit/memoryUi.test.ts`, `unit/botAi.test.ts`) with `npm run test:unit`.
