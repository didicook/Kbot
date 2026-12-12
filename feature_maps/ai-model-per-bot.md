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
- **Chat box AI chip.** The chat box is two rows: the message box on top, then `+` on the left and the AI chip and Send/Stop on the right. The chip reads `<Provider> · <Model> <Effort>` (e.g. `Claude · Sonnet 5.5 Medium`, effort muted, `⌄` caret), the values the next reply runs on (the bot's own, else Kbot Settings). It is cut at 220 px with the whole text in its tooltip, and gets a red dot when that provider's CLI isn't ready.
  - Clicking it opens "AI for {bot}" above it: "Same as Kbot Settings" / "This bot's own choice", the AI agent rows with status dots ("Not set up" when not ready, still pickable), the provider's model rows (as in Edit › AI Provider, with the "Kbot default" badge, "Loading models…", or "Couldn't load models" + "Try again" with the fallback row still listed), a Low / Medium / High effort control, and "Use Kbot Settings" / "More settings…" (Edit on the AI Provider tab).
  - Each pick saves at once and the popover stays open; picking what is already in effect does nothing. A failed save puts the rows back and shows "Couldn't save: {error}". While the bot replies it says "Applies from the next reply".
  - Esc, a click outside or focus moving out closes it; Esc and a click on empty space put the cursor back in the message box.
  - **Team chat (TASK-002):** the team chat's box has the same chip, bound to the team's orchestrator (the lead bot). Its popover reads "AI for {lead} (orchestrator)"; picks save to the lead's own config (the lead's own chat chip shows the same), and apply to team planning, reviews and the final reply from the next team request. "Applies from the next reply" shows while the team is busy or the lead is replying; "More settings…" opens the lead's Edit on AI Provider. No lead bot → no chip. Members keep their own chip in their own chats.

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
10. Chat box AI chip: `ChatView` passes a `toolbar` to `Composer` that renders `AiChip` (`src/components/AiChip.tsx`).
    - The chip label comes from `chipText(aiOf(bot.config), app, codexModels, agyModels)` in `src/lib/botAi.ts`, built on `effectiveAi` (the TS mirror of `provider_for` / `model_for` / `effort_for`). It reads the saved bot, so it changes when `kbot://bots` arrives, and follows `kbot://settings` through `useAppSettings`.
    - `useBotAiPicker` saves each pick: `pickPatch` turns a provider / model / effort pick into a one-field patch (or null when nothing changes), applied on top of what the popover shows (`pending` while a save is in flight). Saves are chained in order; each sends `{ ...bot.config, ...ai }`, so only AI fields change and `update_bot_config` keeps the session. A failed save clears `pending` and drops picks queued behind it.
    - The model lists use `useCodexModelList` / `useAntigravityModelList` (`aiFields.tsx`), which add `failed` (rejected, or an empty `models`) and `retry`. They load while the chip's provider, or the popover's, is Codex / Antigravity.
    - `TeamChatView` passes the same `AiChip` for `teamLead(team, bots)` (`botAi.ts`), keyed by the lead's id (a new orchestrator gets a fresh picker), with `heading={aiHeading(lead.name, true)}` and `running = busy || running.has(lead.id)`. `AiChip`'s optional `heading` defaults to `aiHeading(bot.name)` ("AI for {bot}").
    - `SettingsPanel` keeps the AI fields it didn't touch at their latest saved value on Save, and resyncs an untouched draft against the config it started from, so a chip pick isn't written back.
11. Mock backend: `mockBackend.ts` `updateBotConfig` stores the config as is, with no session logic. `setupCommand` keeps `provider`, `model`, `codexModel` and `effort` when it restarts onboarding. Mock replies ignore the provider.

## Core files
| File | What to look at |
|---|---|
| `src/lib/botAi.ts` | `BotAi`, `FOLLOW_APP`, `aiOf`, `isOwn`, `sameAi`, `appSummary`, `markDefault`, `botClaudeOptions`, `botCodexOptions`, `botAntigravityOptions`, `effectiveAi`, `chipText`, `pickPatch`, `teamLead`, `aiHeading` (no JSX; unit-tested) |
| `src/lib/aiModels.ts` | `PROVIDERS`, `CLAUDE_MODELS`, `EFFORTS`, `claudeModelName`, `codexOptions`, `antigravityOptions`, `withSaved` (no JSX; re-exported by `aiFields.tsx`) |
| `src/components/BotAiFields.tsx` | `BotAiFields` (Edit › AI Provider), on the helpers in `botAi.ts` |
| `src/components/aiFields.tsx` | Shared pickers: `ModelList` (`compact`), `Segmented`, `StatusLine`, `StatusDot`, `SettingCard`, `ModelsLoading`, `ModelsFailed`, `useCodexModelList` / `useAntigravityModelList` (`failed`, `retry`), `useCodexModels` |
| `src/components/AiChip.tsx` | `AiChip`, `AiPopover`, `useBotAiPicker` |
| `src/components/Composer.tsx` | Two-row layout, `toolbar` render prop |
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
| `src/lib/mockBackend.ts` | `updateBotConfig`, `setupCommand`; `?saveConfig=fail` (AI-only saves fail), `?models=fail` (first Codex / Antigravity model load fails) |
| `unit/botAi.test.ts` | `npm run test:unit`: `effectiveAi`, `chipText`, `pickPatch`, `teamLead`, `aiHeading` and the moved helpers |

## Data
- `bots.config` JSON (migration `0002_agent_config.sql`). It holds `provider` (`"claude"`/`"codex"`/null), `model` (Claude `--model`), `codexModel` (Codex `-m`) and `effort` (`"low"`/`"medium"`/`"high"`/null). `null` means "follow Kbot Settings". `provider` and `effort` were added with `#[serde(default)]`, so there is no migration.
- `bots.claude_session_id`, `bots.codex_session_id` (migrations `0002_agent_config.sql`, `0004_codex_session.sql`): one session per provider.
- The app defaults come from the `app_settings` table (see [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md)).
- TS: `AgentConfig`, `BotAi`, `Provider`, `Effort`. Rust: `AgentConfig`, `Provider`, `Effort`, `AppSettings`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/app-settings.test.ts` | runs use Sonnet 5.5 until another default model is saved | A bot with no own model follows the app's default model (`model_for` with `model: null`), checked through `--model`. |
| `e2e/chat-ai-chip.test.ts` | the chat box switches the bot's model and effort and keeps the conversation | Chip label, Opus 5.5 + High from the popover, Esc, "Use Kbot Settings": `--model` / `--effort` per run, the same `--resume` session, and only AI fields changed. |
| `e2e/chat-ai-chip.test.ts` | a bot switched in the chat box to an AI agent that isn't set up says so | Picks a signed-out Antigravity in the popover: "Not set up", red chip dot, then the "isn't set up yet" message. |
| `e2e/sharing.test.ts` | an agent is exported to a file and imported as a new bot with its settings and tags | Saves `effort: "high"` through `update_bot_config` and checks it survives export and import. It does not run the bot. |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="runs use Sonnet 5.5|exported to a file and imported as a new bot" e2e/app-settings.test.ts e2e/sharing.test.ts
node --test --test-concurrency=1 e2e/chat-ai-chip.test.ts
npm run test:unit
```

`e2e/antigravity.test.ts` uses the Edit › AI Provider tab to run a bot on Antigravity and back on Kbot Settings (see [antigravity-provider.md](antigravity-provider.md)). `e2e/chat-ai-chip.test.ts` runs a bot on its own Claude model and effort, "Use Kbot Settings", keeping the session after an AI-only change, and the "isn't set up yet" message. No e2e test runs a bot on its own Codex model. The resolution rules have a Rust unit test (`cd src-tauri && cargo test a_bot_overrides`), and per-provider sessions have `store.rs` `sessions_are_kept_per_provider`.

## Notes
- The Connect Claude / Connect Codex screen follows only the app-wide provider. A bot on another provider that isn't ready fails in its chat with the message above. It is not blocked up front.
- A bot keeps both `model` and `codexModel`. Switching its provider keeps the other one for when you switch back.
- In `BotAiFields`, `own` is true when any of the four fields is non-null. Picking the same value as the app still counts as the bot's own choice.
- Changing instructions, folders, web access or the MCP switch does start a new conversation. See [edit-any-time.md](edit-any-time.md) and [mcp-servers-and-tools.md](mcp-servers-and-tools.md).
- Related: [scheduled-jobs.md](scheduled-jobs.md), [agent-teams.md](agent-teams.md), [setup-in-chat.md](setup-in-chat.md).
