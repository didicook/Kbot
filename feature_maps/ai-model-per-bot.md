# An AI model for each bot

> Released in v1.0.5 · Any bot can have its own provider, model and reasoning effort (Edit › AI Provider), used by its chats, jobs and teams, and changing them keeps the conversation.

## What it does
- A bot's menu › **Edit** has an **AI Provider** tab. It has the same pickers as Kbot Settings › AI Providers: the AI agent (Claude or Codex), the model, and the reasoning effort.
- A bot follows Kbot Settings until you pick something in this tab. The top card says "Same as Kbot Settings" or "This bot's own choice", with a summary like "Claude · Sonnet 5.5 · Medium effort".
- "Use Kbot Settings" clears the bot's own choice, so it follows the app again.
- The model list marks the row Kbot Settings would use with a "Kbot default" badge. The effort card shows "Kbot default: <effort>".
- Changes are kept until Save. An orange dot on the tab shows unsaved changes.
- Chats, scheduled jobs, onboarding helpers, team member tasks and team planning all use the bot's choice.
- Changing only the provider, model or effort keeps the conversation. Each provider resumes its own session.
- If the bot's provider isn't set up, the chat shows: "This bot runs on <CLI>, which isn't set up yet. Choose <CLI> in Kbot Settings to see the setup steps, or pick another AI provider in the bot's Edit > AI Provider."
- The chat's settings panel also has a free-text model field for the bot's current provider.

## How it works
1. `EditBotDialog` (`src/components/EditBotDialog.tsx`) builds a `Draft` = `Info` + `BotAi` (`draftOf`, `aiOf`). `aiChanged` compares `aiOf(draft)` with `aiOf(bot.config)` to show the unsaved dot. The "ai" tab renders `BotAiFields` with `app` from `useAppSettings`.
2. `BotAiFields` (`src/components/BotAiFields.tsx`) shows `value.x ?? app.x` for each field.
   - Picking a value calls `onChange({ provider | model | codexModel | effort })`. "Use Kbot Settings" calls `onChange(FOLLOW_APP)` (all `null`).
   - `appSummary` writes the summary. `markDefault` adds the "Kbot default" badge. `botCodexOptions` lists the Codex config model by name when the app names its own Codex model.
   - It reuses the pickers from `aiFields.tsx` (`Segmented`, `ModelList`, `StatusLine`, `CLAUDE_MODELS`, `EFFORTS`, `useCodexModels`, `codexOptions`, `withSaved`). `StatusLine` uses `useClaudeStatus` / `useCodexStatus` for the bot's provider.
3. Save: `EditBotDialog.save` calls `backend.updateBotConfig(bot.id, { ...bot.config, ...draft })` → `api.ts` → Tauri command `update_bot_config` (`commands.rs`).
4. `update_bot_config` trims `model` and `codex_model` (empty becomes `None`) and saves with `Store::set_config`. It then compares the old and new config with `provider`, `model`, `codex_model` and `effort` blanked out (the `ai` closure). It calls `Store::forget_sessions` only if something else changed. Then it emits `kbot://bots` (`events::bots_changed`).
5. Run time: `agent::run` and `agent::structured` read `AppSettings` and resolve the bot's choice:
   - `AppSettings::provider_for(config)`: `config.provider`, else the app provider.
   - `AppSettings::model_for(config)`: on Claude, `config.model`, else `default_model`. On Codex, `config.codex_model`, else the app `codex_model`, else `None` (Codex uses its own config).
   - `AppSettings::effort_for(config)`: `config.effort`, else the app effort.
   These go into `RunSpec.model` / `RunSpec.effort` on every run, so a resumed session picks up the new values.
6. `agent::bot_binary` calls `ready_binary` for the bot's provider. If that fails and the provider is not the app's, it returns the "isn't set up yet" message. `agent::spawn` and `agent::run_turn` post it as a system message in the chat.
7. The session is looked up per provider (`Store::session_id(bot_id, provider)`). Switching a bot from Claude to Codex and back resumes each conversation.
8. Callers that inherit the bot's choice: `commands::send_message` and `run_now`, and `scheduler.rs` (all via `agent::spawn`); `setup.rs` (`agent::ask_json`); `teams.rs` (`agent::run_turn` for members, `ask_json_as_bot` for the orchestrator).
9. Chat settings panel: `SettingsPanel` finds the provider with `draft.provider ?? app?.provider`. It shows a "Codex model" or "Claude model" text input bound to `codexModel` / `model`.
10. Mock backend: `mockBackend.ts` `updateBotConfig` stores the config as is, with no session logic. `setupCommand` keeps `provider`, `model`, `codexModel` and `effort` when it restarts onboarding. Mock replies ignore the provider.

## Core files
| File | What to look at |
|---|---|
| `src/components/BotAiFields.tsx` | `BotAi`, `FOLLOW_APP`, `aiOf`, `BotAiFields`, `appSummary`, `markDefault`, `botCodexOptions` |
| `src/components/aiFields.tsx` | Shared pickers: `ModelList`, `Segmented`, `StatusLine`, `SettingCard`, `CLAUDE_MODELS`, `EFFORTS`, `claudeModelName`, `codexOptions`, `withSaved`, `useCodexModels` |
| `src/components/EditBotDialog.tsx` | `Draft`, `draftOf`, `aiChanged`, the "AI Provider" tab, `save` |
| `src/components/SettingsPanel.tsx` | `provider` resolution, Claude/Codex model text field |
| `src/components/AppSettingsDialog.tsx` | `Providers`: the app defaults a bot falls back to |
| `src/lib/types.ts` | `AgentConfig.provider/model/codexModel/effort`, `EMPTY_CONFIG` |
| `src-tauri/src/models.rs` | `AgentConfig`, `AppSettings::provider_for`, `model_for`, `effort_for`, test `a_bot_overrides_the_app_provider_model_and_effort` |
| `src-tauri/src/commands.rs` | `update_bot_config`: trims models, keeps sessions for AI-only changes |
| `src-tauri/src/agent.rs` | `bot_binary` (the "isn't set up yet" message), `run`, `structured` |
| `src-tauri/src/store.rs` | `set_config`, `session_id`, `forget_sessions` |
| `src-tauri/src/sharing.rs` | Exports and imports the whole `AgentConfig`, including these fields |
| `src/components/ImportDialog.tsx` | `AgentCard`: shows provider, model and effort of an imported agent |
| `src/lib/mockBackend.ts` | `updateBotConfig`, `setupCommand` |

## Data
- `bots.config` JSON (migration `0002_agent_config.sql`). It holds `provider` (`"claude"`/`"codex"`/null), `model` (Claude `--model`), `codexModel` (Codex `-m`) and `effort` (`"low"`/`"medium"`/`"high"`/null). `null` means "follow Kbot Settings". `provider` and `effort` were added with `#[serde(default)]`, so there is no migration.
- `bots.claude_session_id`, `bots.codex_session_id` (migrations `0002_agent_config.sql`, `0004_codex_session.sql`): one session per provider.
- The app defaults come from the `app_settings` table (see [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md)).
- TS: `AgentConfig`, `BotAi`, `Provider`, `Effort`. Rust: `AgentConfig`, `Provider`, `Effort`, `AppSettings`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/app-settings.test.ts` | runs use Sonnet 5.5 until another default model is saved | A bot with no own model follows the app's default model (`model_for` with `model: null`), checked through `--model`. |
| `e2e/sharing.test.ts` | an agent is exported to a file and imported as a new bot with its settings and tags | Saves `effort: "high"` through `update_bot_config` and checks it survives export and import. It does not run the bot. |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="runs use Sonnet 5.5|exported to a file and imported as a new bot" e2e/app-settings.test.ts e2e/sharing.test.ts
```

`e2e/antigravity.test.ts` uses the Edit › AI Provider tab to run a bot on Antigravity and back on Kbot Settings (see [antigravity-provider.md](antigravity-provider.md)). No e2e test runs a bot on its own Claude or Codex model or effort. Also untested end to end: "Use Kbot Settings", keeping the session after an AI-only change, and the "isn't set up yet" message. The resolution rules have a Rust unit test (`cd src-tauri && cargo test a_bot_overrides`), and per-provider sessions have `store.rs` `sessions_are_kept_per_provider`.

## Notes
- The Connect Claude / Connect Codex screen follows only the app-wide provider. A bot on another provider that isn't ready fails in its chat with the message above. It is not blocked up front.
- A bot keeps both `model` and `codexModel`. Switching its provider keeps the other one for when you switch back.
- In `BotAiFields`, `own` is true when any of the four fields is non-null. Picking the same value as the app still counts as the bot's own choice.
- Changing instructions, folders, web access or the MCP switch does start a new conversation. See [edit-any-time.md](edit-any-time.md) and [mcp-servers-and-tools.md](mcp-servers-and-tools.md).
- Related: [scheduled-jobs.md](scheduled-jobs.md), [agent-teams.md](agent-teams.md), [setup-in-chat.md](setup-in-chat.md).
