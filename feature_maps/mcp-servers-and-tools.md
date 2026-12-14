# MCP servers and tools

> Released in v1.0.4 · A per-bot switch that runs the bot with your own CLI setup (MCP servers like JIRA, plugins, hooks, Claude in Chrome) instead of the default isolated setup.

## What it does
- New bots start with the switch **on**: a bot made with **New bot** (and onboarding), a team's orchestrator, and every member made from a team (with the team or added later). They also start with **Search the web** on. Onboarding doesn't ask about either.
- With the switch off, a bot runs isolated: your CLI settings, CLAUDE.md, hooks, plugins and MCP servers are not loaded. Bots saved before this default (configs without the `extendedTools` key) keep reading *off*, and imported agent files keep the value in the file. There is no migration.
- The **MCP servers & tools** switch is per bot. It is in Edit › Agent Info, and under Access in the chat's settings panel (opened by clicking the chat header).
- With the switch on, a Claude bot loads your user, project and local Claude Code settings and connects Claude in Chrome. A Codex bot keeps your Codex MCP servers, plugins, hooks and features.
- The hint under the switch depends on the bot's provider (`extendedToolsHint`):
  - Claude: "Use your own Claude Code setup: MCP servers like JIRA, Claude in Chrome, skills and plugins"
  - Codex: "Use your own Codex setup: MCP servers like JIRA, plugins and hooks"
- Antigravity: `agy` has no flag to turn off its own MCP servers. The switch only drops `--disable-slash-commands` (on) or adds it (off).
- The onboarding review card and the `/setup` cards show a **Tools** row: "Your MCP servers & tools" with the line "Uses your MCP servers without asking", or "Isolated". `/setup` changes it in words ("Turn off my MCP tools"), shown before/after with a **changed** badge until you Save.
- A failed run of a bot with the switch on ends its error line with "This bot uses your own {CLI} setup. Turn off MCP servers & tools in Edit › Agent Info to run it isolated." Not for "Stopped", usage limits, or bots with the switch off.
- A team orchestrator with the switch on also gets its folders, your MCP servers and its tools while it plans and reviews. It can read a ticket, a document or code before it splits the work.
- "Search the web" is a separate switch.

## How it works
0. Defaults: `AgentConfig::for_new_bot()` (`models.rs`) = `Default` + `web_access: true` + `extended_tools: true`. `commands::new_bot` (called by `create_bot`) and `commands::team_bot` use it. `Default` / `#[serde(default)]` stay isolated, so old configs keep reading `false`. Mock: `newBotConfig()` in `mockBackend.ts` (`createBot`, `teamBot`).
1. UI: `EditBotDialog` (`src/components/EditBotDialog.tsx`) keeps `extendedTools` in its `Draft` (the `Info` part) and renders a `Switch`. `SettingsPanel` (`src/components/SettingsPanel.tsx`) renders a `Toggle` in its "Access" section. Both find the provider with `draft.provider ?? app?.provider` (`useAppSettings`) and show `extendedToolsHint(provider)` from `src/lib/types.ts`.
2. Save: `EditBotDialog.save` / the panel's Save button call `backend.updateBotConfig(botId, config)` → `api.ts` → Tauri command `update_bot_config` (`commands.rs`). It writes `AgentConfig` JSON with `Store::set_config`.
3. Because `extended_tools` is not a provider/model/effort field, changing it calls `Store::forget_sessions`. The next run starts a new session on both providers, so the new setup takes effect. Then `events::bots_changed` emits `kbot://bots`.
4. At run time, `agent::run` copies `bot.config.extended_tools` into `claude::RunSpec.extended_tools`. Chats, jobs and team member tasks all go through `run`.
5. Claude (`claude::RunSpec::args`):
   - off: `--setting-sources "" --strict-mcp-config` (no user or project settings, CLAUDE.md, hooks or MCP servers).
   - on: `--setting-sources user,project,local --chrome`.
6. Codex (`codex::args`):
   - off: `-c mcp_servers={}`, `-c plugins={}`, `-c notify=[]`, plus `--disable` for `plugins`, `apps`, `hooks`, `skill_search`, `tool_suggest`, `browser_use`, `computer_use`.
   - on: none of these, so Codex uses the whole `~/.codex/config.toml`.
7. Structured calls (`agent::structured`):
   - `ask_json`, used by onboarding helpers in `setup.rs`, always runs with no tools and no extended setup.
   - `ask_json_as_bot`, used in `teams.rs` for the orchestrator's plan, review and reply, sets `extended = bot.config.extended_tools`. When it is on, `json_tools(true)` gives every tool but `AskUserQuestion`, and `add_dirs` gets the bot's folders. `Run::lead_prompt` (in `teams.rs`) adds a "# Your tools" section telling the orchestrator to read, not do the members' work.
8. `/setup`: `setup::describe_edit` sends `extendedTools`, `edit_schema` requires it, `EDIT_PROMPT` explains it, and `apply_edit` applies it (a missing or non-boolean value keeps the draft's). `SetupCards.tsx` `Summary` renders the Tools row and hint; `SetupCurrentCard` lists "Turn off web search or my MCP tools".
9. Failure hint: `agent::failure_text(text, provider, extended)`, used for "{CLI} stopped unexpectedly: …" in `run` and "{name} couldn't finish: …" in `Reply::on_event` (`Reply.extended` from `bot.config.extended_tools`).
10. Mock backend: `mockBackend.ts` `updateBotConfig` stores the config as is. `/setup` in the mock flips `webAccess` / `extendedTools` on "turn off/on … web" and "turn off/on … MCP/tools"; Redo setup keeps both switches. Nothing else in the mock reads `extendedTools`, and replies don't change.

## Core files
| File | What to look at |
|---|---|
| `src/lib/types.ts` | `AgentConfig.extendedTools`, `extendedToolsHint`, `EMPTY_CONFIG` |
| `src/components/EditBotDialog.tsx` | `Info`, `infoOf`, the "MCP servers & tools" `Switch`, `save` |
| `src/components/SettingsPanel.tsx` | "Access" section `Toggle`, `provider` from the bot or app settings |
| `src/components/ImportDialog.tsx` | `AgentCard`: lists "MCP servers & tools" for an imported agent |
| `src-tauri/src/models.rs` | `AgentConfig::extended_tools` (`Default`: `false`), `AgentConfig::for_new_bot` |
| `src-tauri/src/commands.rs` | `new_bot` / `create_bot`, `team_bot`, `update_bot_config`: saves and calls `forget_sessions` |
| `src-tauri/src/setup.rs` | `describe_edit`, `edit_schema`, `apply_edit`, `EDIT_PROMPT` (`extendedTools`) |
| `src-tauri/src/agent.rs` | `run`, `failure_text`, `Reply`, `structured`, `ask_json`, `ask_json_as_bot`, `json_tools` |
| `src/components/messages/SetupCards.tsx` | `Summary` (Tools row + hint), `SetupCurrentCard` examples |
| `src/lib/mockBackend.ts` | `newBotConfig`, `createBot`, `teamBot`, `setupCommand`, `advance` (`/setup` phrases) |
| `src-tauri/src/claude.rs` | `RunSpec.extended_tools`, `RunSpec::args` (`--setting-sources`, `--chrome`, `--strict-mcp-config`) |
| `src-tauri/src/codex.rs` | `args` (`mcp_servers`, `plugins`, `notify`, the `--disable` list) |
| `src-tauri/src/teams.rs` | `Run::lead_prompt` ("# Your tools"), the `ask_json_as_bot` calls |
| `src-tauri/src/store.rs` | `set_config`, `forget_sessions` |

## Data
- `bots.config` JSON (migration `0002_agent_config.sql`) holds `extendedTools: boolean`. Older rows get `false` from `#[serde(default)]`, so there is no migration.
- TS: `AgentConfig.extendedTools` in `src/lib/types.ts`. Rust: `AgentConfig::extended_tools` in `models.rs` and `RunSpec::extended_tools` in `claude.rs`.
- Exported agent files include it (`sharing.rs` exports the whole `AgentConfig`).

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | New bot default (switch on): the chat call has `--setting-sources user,project,local` and `--chrome`, no `--strict-mcp-config`; onboarding helpers still run isolated. Review card shows the Tools row. |
| `e2e/onboarding.test.ts` | a bot saved before MCP servers & tools existed keeps running isolated | A config without `extendedTools` reads off: `--strict-mcp-config`, `--disallowedTools WebSearch WebFetch`; both switches off in Edit › Agent Info. |
| `e2e/setup-command.test.ts` | /setup turns MCP servers & tools off in words | "Turn off my MCP tools" → Tools: Isolated, changed; saved; next chat runs isolated with web still on. |
| `e2e/antigravity.test.ts` | (Antigravity onboarding + chat) | Chat calls have no `--disable-slash-commands`; helper calls still do. |
| `e2e/sharing.test.ts` | (team export/import) | Bots made by `create_team` have `webAccess` and `extendedTools` on. |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 e2e/onboarding.test.ts e2e/setup-command.test.ts e2e/antigravity.test.ts e2e/sharing.test.ts
```

Untested end to end: the provider-specific hint, the Codex arguments, session reset after toggling, the failure hint (Rust unit test `failure_text_points_to_isolated_mode`), and the team orchestrator getting tools. Rust unit tests cover the arguments (`cd src-tauri && cargo test`): `claude.rs` `args_limit_tools_and_folders` and `codex.rs` `args_isolate_codex_and_resume` check both switch states.

## Notes
- New bots act through your MCP servers without asking (see the next notes). This is why the review card says "Uses your MCP servers without asking".
- Turning the switch on or off starts a new conversation, because a resumed Claude session keeps its first system prompt and settings. Changing only provider, model or effort keeps it. See [ai-model-per-bot.md](ai-model-per-bot.md).
- Every bot already runs with `--permission-mode bypassPermissions` (Claude) or `approval_policy="never"` plus `danger-full-access` (Codex). The switch adds the user's setup. It does not change permissions. See [questions-and-approvals.md](questions-and-approvals.md).
- Web search is still controlled by `webAccess` (`agent::tools`, and Codex `web_search`), not by this switch.
- Onboarding helpers never get the extended setup, even with the switch on. See [setup-in-chat.md](setup-in-chat.md).
- Team behaviour: [agent-teams.md](agent-teams.md). Editing bots: [edit-any-time.md](edit-any-time.md). Provider basics: [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md).
