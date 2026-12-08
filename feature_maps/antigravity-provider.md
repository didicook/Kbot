# Antigravity as an AI agent

> Released in v1.0.6 · Bots can run on Google's Antigravity CLI (`agy`) as a third AI agent next to Claude and Codex, picked in Settings › AI Providers or per bot in Edit › AI Provider. Claude stays the default.

## What it does
- Settings › AI Providers › AI agent has three choices: **Claude** (default), **Codex** and **Antigravity**.
- With Antigravity picked, the status line says "Antigravity CLI is installed and signed in", or that it isn't installed or signed in, with "Check again".
- The **Antigravity model** list shows Antigravity's own pick first (the `model` from `~/.gemini/antigravity-cli/settings.json`, or "Antigravity default"), then one row per model from `agy models`. The effort variants of a model (`gemini-4-neon-low/-medium/-high`) become one row ("Gemini 4 Neon"). Kbot's **Reasoning effort** is sent as `--effort`. The list says "Loading models…" while `agy models` runs, which takes a few seconds.
- If `agy` isn't installed or signed in, a **Connect Antigravity** screen replaces the chat. Signing in is running `agy` in Terminal. "Use another AI agent" opens Settings. The Claude and Codex screens use the same link text now.
- A bot can pick Antigravity and its own Antigravity model in Edit › AI Provider, like Claude and Codex. The chat's settings panel has a free-text "Antigravity model" field.
- Each bot keeps a separate Antigravity conversation next to its Claude and Codex sessions. Switching provider and back resumes each one.
- Tool use shows in the chat like on Claude: "Running echo hi…", "Reading notes.md…", "Writing notes.md…".

## How it works
1. `antigravity::status` (`src-tauri/src/antigravity.rs`) finds `agy` (`KBOT_AGY_BIN`, the `agy_path` setting, `~/.local/bin`, Homebrew paths, `PATH`, then the login shell). It runs `agy usage` and reads it with `parse_usage`: exit 0 with quotas is `Ready`, "Please sign in" is `LoggedOut`. The result is cached for 10 minutes, and `kbot://antigravity` is emitted when it changes.
2. `antigravity::models` runs `agy models` and folds effort variants with `parse_models` (`base_id`, `base_name`). `configured_model` reads Antigravity's settings file.
3. A run: `agent::run` / `agent::structured` call `antigravity::run` / `antigravity::ask_json` for `Provider::Antigravity`. `args` builds:
   `--output-format stream-json --input-format stream-json --dangerously-skip-permissions [--disable-slash-commands] [--conversation <id>] [--add-dir …] [--model <id>] [--effort <e>] [--json-schema <schema>] -p=`
   - The prompt goes to stdin as one `{"event":"user","message":{"role":"user","content":…}}` line (`input_line`). Stdin then closes, so the run ends after one turn.
   - `-p=` must come last. A bare `-p` takes the next flag as the prompt.
   - `agy` has no system prompt flag. `prompt_text` puts the system prompt in `<system_instructions>` in front of the first message of a conversation (new or ephemeral). A resumed conversation gets the message alone. A config change starts a new conversation anyway (`commands::update_bot_config`).
   - A model id with its effort built in (`…-high`) gets no `--effort`. If `agy` says a model has no adjustable effort ("--effort is not supported" or "conflicts with --effort"), `run` tries again without it. It remembers that model in `Antigravity::no_effort` until the app quits.
4. `Parser::line` turns the stream into `claude::Event`s:
   - `init` → `Event::Init` (the `conversation_id` is saved as the bot's Antigravity session).
   - `step_update` `agent_response` with `text_delta` → `TextStart` / `TextDelta`. When that step is done (or a tool or the result starts) → `Text`.
   - `step_update` `tool` → `ToolUse` (once per step). `tool_event` maps `run_command` → Bash, `read_file`/`view_file` → Read, `write_file` → Write, `edit_file` → Edit, `search_web` → WebSearch, `read_url_content` → WebFetch, and so on.
   - `result` → `Result` (`structured_output` for `--json-schema`). `conversation "<id>" not found` becomes a `SESSION_MISSING` error, so `agent::run` clears the session and starts a new one.
5. Frontend: `useAntigravityStatus` / `useProviderStatus` (`src/lib/hooks.ts`), `PROVIDERS`, `useAntigravityModels`, `antigravityOptions`, `ModelsLoading` (`src/components/aiFields.tsx`), the "Antigravity model" lists in `AppSettingsDialog` and `BotAiFields`, and `ConnectAntigravity` from `App`'s `connect`.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/antigravity.rs` | `status`, `parse_usage`, `models`, `parse_models`, `args`, `prompt_text`, `input_line`, `Parser`, `tool_event`, `run`, `effort_refused`, `ask_json` |
| `src-tauri/src/agent.rs` | `ready_binary`, `structured`, `run`: the `Provider::Antigravity` branches |
| `src-tauri/src/models.rs` | `Provider::Antigravity`, `AgentConfig::antigravity_model`, `AppSettings::antigravity_model`, `model_for` |
| `src-tauri/src/store.rs` | `session_column`, `forget_sessions`, `clear_messages`, the `antigravity_model` setting |
| `src-tauri/src/commands.rs` | `antigravity_status`, `antigravity_models`, model trimming in `update_bot_config` / `update_app_settings` |
| `src/components/ConnectAntigravity.tsx` | the setup screen |
| `src/components/aiFields.tsx`, `AppSettingsDialog.tsx`, `BotAiFields.tsx`, `SettingsPanel.tsx`, `ImportDialog.tsx` | pickers and labels |
| `src/lib/mockBackend.ts` | `?antigravity=loggedOut` / `notInstalled`, `ANTIGRAVITY_MODELS` |
| `e2e/fake-agy.ts` | the fake CLI used by every e2e test (`KBOT_AGY_BIN` is set in `e2e/app.ts`) |

## Data
- `bots.antigravity_session_id` (migration `0007_antigravity_session.sql`).
- `bots.config` JSON: `provider: "antigravity"`, `antigravityModel` (null = Kbot Settings).
- `app_settings` keys: `provider` can be `antigravity`, `antigravity_model` (empty = Antigravity's own pick). Also read: `agy_path`.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/antigravity.test.ts` | Antigravity is picked in Settings, then a new bot is set up and chats through agy | Settings picker, status line, folded model list, onboarding helpers on `--json-schema`, the system prompt on the first message only, `--conversation` on the next. |
| `e2e/antigravity.test.ts` | Connect Antigravity is shown until agy is signed in | `agy usage` signed out shows the Connect screen. "Check again" brings the chat back. |
| `e2e/antigravity.test.ts` | a bot runs on its own Antigravity model while Kbot stays on Claude, and a lost conversation starts over | Edit › AI Provider, the `--effort` retry and memory, "conversation not found" recovery, and "Use Kbot Settings" resuming the Claude session. |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 e2e/antigravity.test.ts
```

## Notes
- Tested against agy 1.5.25 (macOS).
- "Search the web" off is only asked for in the system prompt. `agy` has no tool deny list that applies under `--dangerously-skip-permissions`.
- Antigravity never asks in the chat. In-chat questions and tool approvals only happen on Claude (see [questions-and-approvals.md](questions-and-approvals.md)).
- MCP servers & tools off only adds `--disable-slash-commands`. Kbot doesn't turn off Antigravity's own MCP servers or plugins: `agy` has no flag for that.
- Onboarding helpers (`ask_json`) create a saved conversation in Antigravity's history each time. `agy` has no "don't save" flag.
- Deleting a bot doesn't remove its Antigravity conversations (`agy conversations clean` can).
