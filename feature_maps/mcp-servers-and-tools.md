# MCP servers and tools

> Released in v1.0.4 · A per-bot switch that runs the bot with your own CLI setup (MCP servers like JIRA, plugins, hooks, Claude in Chrome) instead of the default isolated setup.

## What it does
- Bots run isolated by default. Your CLI settings, CLAUDE.md, hooks, plugins and MCP servers are not loaded.
- The **MCP servers & tools** switch turns this off for one bot. It is in Edit › Agent Info, and under Access in the chat's settings panel (opened by clicking the chat header).
- With the switch on, a Claude bot loads your user, project and local Claude Code settings and connects Claude in Chrome. A Codex bot keeps your Codex MCP servers, plugins, hooks and features.
- The hint under the switch depends on the bot's provider (`extendedToolsHint`):
  - Claude: "Use your own Claude Code setup: MCP servers like JIRA, Claude in Chrome, skills and plugins"
  - Codex: "Use your own Codex setup: MCP servers like JIRA, plugins and hooks"
- A team orchestrator with the switch on also gets its folders, your MCP servers and its tools while it plans and reviews. It can read a ticket, a document or code before it splits the work.
- "Search the web" is a separate switch.

## How it works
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
8. Mock backend: `mockBackend.ts` `updateBotConfig` stores the config as is. Nothing in the mock reads `extendedTools`, and replies don't change.

## Core files
| File | What to look at |
|---|---|
| `src/lib/types.ts` | `AgentConfig.extendedTools`, `extendedToolsHint`, `EMPTY_CONFIG` |
| `src/components/EditBotDialog.tsx` | `Info`, `infoOf`, the "MCP servers & tools" `Switch`, `save` |
| `src/components/SettingsPanel.tsx` | "Access" section `Toggle`, `provider` from the bot or app settings |
| `src/components/ImportDialog.tsx` | `AgentCard`: lists "MCP servers & tools" for an imported agent |
| `src-tauri/src/models.rs` | `AgentConfig::extended_tools` (default `false`) |
| `src-tauri/src/commands.rs` | `update_bot_config`: saves and calls `forget_sessions` |
| `src-tauri/src/agent.rs` | `run`, `structured`, `ask_json`, `ask_json_as_bot`, `json_tools` |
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
| `e2e/onboarding.test.ts` | a new bot is set up in the chat, then replies through Claude Code | Checks the default (switch off): every `claude -p` call has `--setting-sources ""` and `--strict-mcp-config`. |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="replies through Claude Code" e2e/onboarding.test.ts
```

No e2e test turns the switch on. Untested end to end: the `--chrome` / `user,project,local` arguments, the provider-specific hint, the Codex arguments, session reset after toggling, and the team orchestrator getting tools. Rust unit tests cover the arguments (`cd src-tauri && cargo test`): `claude.rs` `args_limit_tools_and_folders` and `codex.rs` `args_isolate_codex_and_resume` check both switch states.

## Notes
- Turning the switch on or off starts a new conversation, because a resumed Claude session keeps its first system prompt and settings. Changing only provider, model or effort keeps it. See [ai-model-per-bot.md](ai-model-per-bot.md).
- Every bot already runs with `--permission-mode bypassPermissions` (Claude) or `approval_policy="never"` plus `danger-full-access` (Codex). The switch adds the user's setup. It does not change permissions. See [questions-and-approvals.md](questions-and-approvals.md).
- Web search is still controlled by `webAccess` (`agent::tools`, and Codex `web_search`), not by this switch.
- Onboarding helpers never get the extended setup, even with the switch on. See [setup-in-chat.md](setup-in-chat.md).
- Team behaviour: [agent-teams.md](agent-teams.md). Editing bots: [edit-any-time.md](edit-any-time.md). Provider basics: [claude-or-codex-dark-mode.md](claude-or-codex-dark-mode.md).
