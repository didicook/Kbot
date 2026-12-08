# Claude or Codex, plus dark mode

> Released in v1.0.2 · Bots run on Claude Code or the OpenAI Codex CLI (a local model works through Codex), with the model and effort set in Settings › AI Providers, and the whole app has a dark theme.

## What it does
- Kbot › Settings… (⌘, or Ctrl+,) opens a dialog with two tabs: **General** and **AI Providers**. Changes save as soon as you make them. There is no Save button.
- **AI Providers** picks the AI agent (Claude is the default, or Codex). It shows whether that CLI is installed and signed in, with a "Check again" link.
- Claude shows a fixed list of models (Opus 5.5, Sonnet 5.5, Haiku 5.5). Sonnet 5.5 is the default. Codex shows the model from `~/.codex/config.toml` (or "Codex default"), then the models in Codex's `models_cache.json`.
- Reasoning effort is Low, Medium or High. Medium is the default.
- If the chosen CLI isn't ready, a **Connect Claude** or **Connect Codex** screen replaces the chat. It shows the install and sign-in steps and a link to switch to the other provider.
- Codex counts as ready without `codex login` when `config.toml` sets a `model_provider` other than `openai` (for example a local model).
- Each bot keeps a separate Claude session and Codex session. Switching provider and back resumes the old conversation on each one.
- **General** has a Light/Dark theme switch. Dark mode covers every screen.

## How it works
1. `App` (`src/App.tsx`) loads settings with `useAppSettings` (`src/lib/hooks.ts`), which calls `backend.getAppSettings()` and listens to `kbot://settings`.
2. `AppSettingsDialog` (`src/components/AppSettingsDialog.tsx`) opens from ⌘, or from the macOS menu item (`lib.rs` emits `kbot://open-settings` via `events::open_settings`). Its `save(patch)` updates the screen first, then calls `backend.updateAppSettings`. It rolls back if saving fails.
3. `api.ts` `updateAppSettings` → Tauri command `update_app_settings` (`commands.rs`). It trims `default_model` (refuses an empty one with "Choose a model") and turns an empty `codex_model` into `None`. Then `Store::set_app_settings` writes rows in `app_settings`, and `events::settings_changed` emits `kbot://settings`.
4. CLI ready check: `useClaudeStatus` / `useCodexStatus` (both built on `useCliStatus`) call `claude_status` / `codex_status`. They check again when the window gets focus.
   - `claude::status` finds the binary (`find_binary`: `KBOT_CLAUDE_BIN`, the `claude_path` setting, usual paths, then the login shell). It runs `claude auth status --json` and reads it with `parse_status`. Only a claude.ai subscription counts as `Ready`.
   - `codex::status` finds `codex` the same way (`KBOT_CODEX_BIN`, `codex_path`). It runs `codex login status` and reads it with `parse_login`. If that fails, `Config::custom_provider` still makes it `Ready`. `missing_env` copies the provider's API key variable from the login shell.
   - Both cache the result for 10 minutes (`STATUS_TTL`) and emit `kbot://claude` / `kbot://codex` when it changes.
5. `App` builds `connect`. If the status for the app's provider isn't `ready`, it renders `ConnectClaude` or `ConnectCodex` in place of the chat. "Use Codex/Claude instead" (`Actions`) opens Settings.
6. Codex models: `useCodexModels` → `codex_models` → `codex::models`, which reads `config().model` and `parse_models_cache`.
7. Running a bot: `agent::run` reads `AppSettings`, picks the provider with `provider_for`, and gets the binary from `ready_binary`. It loads the session for that provider with `Store::session_id(bot_id, provider)` and builds one `claude::RunSpec` (model from `model_for`, effort from `effort_for`).
   - Claude: `claude::run` starts `claude -p` with the arguments from `RunSpec::args` (`--model`, `--effort`, `--session-id` or `--resume`). It removes API-key variables (`API_ENV`).
   - Codex: `codex::run` starts `codex exec --json` with the arguments from `codex::args`: `-c approval_policy="never"`, `-c model_reasoning_effort=…`, `-m <model>`, `-s danger-full-access` (read-only for JSON helpers), and `resume <id>`. `codex::parse_line` turns Codex JSONL into `claude::Event`, so `agent.rs` handles both CLIs the same way.
8. The session id arrives as `Event::Init`. `Reply::on_event` saves it with `set_session_id(bot_id, provider, …)`. For Codex, this is the `thread_id` from `thread.started`. If a resumed session is gone, `run` clears it and tries once with a new session.
9. Mock backend: `mockBackend.ts` keeps `appSettings` in memory. `updateAppSettings` follows the same trim rules. `claudeStatus` / `codexStatus` follow `?claude=` / `?codex=` URL parameters, and "Check again" makes them ready. `CODEX_MODELS` is a fixed list. Replies are scripted and don't depend on the provider.

### Dark mode
1. `General` in `AppSettingsDialog` saves `{ theme }`. `save` calls `applyTheme` at once.
2. `applyTheme` (`src/lib/theme.ts`) sets `document.documentElement.dataset.theme`. It also copies the theme to `localStorage` (`kbot.theme`).
3. `main.tsx` calls `applyTheme(cachedTheme())` before the first render, so the app doesn't flash light. `App` applies `settings.theme` again once settings load. The database is the source of truth.
4. `index.css` defines every color as a token in `@theme` (`--color-surface`, `--color-ink`, `--color-sidebar`, …). `:root[data-theme="dark"]` overrides them and sets `color-scheme: dark`. It also sets the tag-chip mix variables (`--tag-fill`, `--tag-text`) used by the `tag-tint` utility.
5. Components use token classes (`bg-surface`, `text-ink`, `bg-main`), not raw colors. A new color needs a light value in `@theme` and a dark value in the dark block.

## Core files
| File | What to look at |
|---|---|
| `src/components/AppSettingsDialog.tsx` | `AppSettingsDialog`, `save`, `General`, `Providers`: the Settings dialog |
| `src/components/aiFields.tsx` | `CLAUDE_MODELS`, `EFFORTS`, `useCodexModels`, `codexOptions`, `withSaved`, `StatusLine`, `Segmented`, `ModelList`: shared pickers |
| `src/components/ConnectClaude.tsx` | `ConnectClaude`, `Steps`, `Actions`, `Command`: setup screen |
| `src/components/ConnectCodex.tsx` | `ConnectCodex`: setup screen for Codex |
| `src/App.tsx` | `connect` (which screen replaces the chat), the `applyTheme` effect, ⌘, handling |
| `src/lib/hooks.ts` | `useCliStatus`, `useClaudeStatus`, `useCodexStatus`, `useAppSettings` |
| `src/lib/theme.ts`, `src/main.tsx` | `applyTheme`, `cachedTheme`: theme switching and first paint |
| `src/index.css` | `@theme` tokens, `:root[data-theme="dark"]`, `tag-tint` |
| `src/lib/api.ts` | `getAppSettings`, `updateAppSettings`, `claudeStatus`, `codexStatus`, `codexModels`, `onAppSettings`, `onClaudeStatus`, `onCodexStatus` |
| `src-tauri/src/commands.rs` | `get_app_settings`, `update_app_settings`, `claude_status`, `codex_status`, `codex_models` |
| `src-tauri/src/claude.rs` | `status`, `parse_status`, `find_binary`, `RunSpec::args`, `run`, `ask_json`, `API_ENV` |
| `src-tauri/src/codex.rs` | `status`, `parse_login`, `Config::parse`, `custom_provider`, `missing_env`, `models`, `args`, `parse_line`, `run`, `ask_json`, `SESSION_MISSING` |
| `src-tauri/src/agent.rs` | `ready_binary`, `run` (picks session per provider, calls `claude::run` or `codex::run`), `Reply::on_event` |
| `src-tauri/src/models.rs` | `Provider`, `Effort`, `Theme`, `AppSettings`, `provider_for`, `model_for`, `effort_for`, `DEFAULT_MODEL` |
| `src-tauri/src/store.rs` | `app_settings`, `set_app_settings`, `session_column`, `session_id`, `set_session_id`, `forget_sessions` |
| `src-tauri/src/events.rs` | `settings_changed`, `claude_status`, `codex_status`, `open_settings` |
| `src/lib/mockBackend.ts` | `appSettings`, `claudeStatus`, `codexStatus`, `CODEX_MODELS`, `updateAppSettings` |

## Data
- `app_settings` table (key/value, migration `0002_agent_config.sql`). Keys: `provider`, `default_model`, `codex_model` (empty = `None`), `effort`, `theme`. Also read: `claude_path`, `codex_path`.
- `bots.claude_session_id` (migration `0002_agent_config.sql`) and `bots.codex_session_id` (migration `0004_codex_session.sql`).
- Rust: `AppSettings`, `Provider`, `Effort`, `Theme` (`models.rs`), `ClaudeStatus` (`claude.rs`), `CodexStatus`, `CodexModels`, `Config` (`codex.rs`).
- TS: `AppSettings`, `DEFAULT_APP_SETTINGS`, `Provider`, `Effort`, `Theme`, `ClaudeStatus`, `CodexStatus`, `CodexModels` (`src/lib/types.ts`).
- `localStorage["kbot.theme"]`: a copy of the theme, used only for the first paint.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/app-settings.test.ts` | runs use Sonnet 5.5 until another default model is saved | Uses Settings › AI Providers. Checks that the chosen Claude model is saved on click and passed as `--model`. |
| `e2e/onboarding.test.ts` | Connect Claude is shown until Claude Code is signed in | Signed-out `claude auth status` shows the Connect Claude screen with its steps. |
| `e2e/onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | Checks the `claude -p` arguments from `RunSpec::args` (`--permission-mode`, `--session-id`, `--tools`) and that `claude_session_id` is saved. |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="runs use Sonnet 5.5|Connect Claude is shown|replies through Claude Code" e2e/app-settings.test.ts e2e/onboarding.test.ts
```

Not covered by e2e: everything on Codex (there is no fake Codex), switching provider, Connect Codex, the effort setting, and the dark theme. Rust unit tests cover parts of this (`cd src-tauri && cargo test`): `codex.rs` `reads_model_and_provider_from_config`, `login_states`, `lists_cached_models_in_order`, `args_isolate_codex_and_resume`, `parses_real_stream`; `claude.rs` `auth_status_states`, `args_limit_tools_and_folders`; `store.rs` `app_settings_default_to_claude_sonnet_and_save`, `sessions_are_kept_per_provider`.

## Notes
- Antigravity was added later as a third AI agent. See [antigravity-provider.md](antigravity-provider.md).
- The Connect screens look only at the app-wide provider. A bot that picks its own provider gets an error message in the chat instead. See [ai-model-per-bot.md](ai-model-per-bot.md).
- Codex has no permission prompt (`approval_policy="never"`), and `codex::run` takes no stdin input. So the in-chat questions and tool approvals only happen on Claude. See [questions-and-approvals.md](questions-and-approvals.md).
- By default, Codex runs with its MCP servers, plugins, hooks and `notify` turned off, and some features disabled with `--disable`. The "MCP servers & tools" switch changes this. See [mcp-servers-and-tools.md](mcp-servers-and-tools.md).
- After a failed run, `agent::run` clears the cached status (`invalidate`) and checks again. A sign-out then shows the Connect screen.
- Claude Code must use a subscription: `parse_status` rejects API keys, Bedrock, Vertex and similar sign-ins. Codex accepts ChatGPT, an API key, or a custom provider.
- Clearing a chat (`Store::clear_messages`) clears both session columns. Deleting a bot removes its row. See [chat-commands.md](chat-commands.md) and [local-data.md](local-data.md).
