# Agent Teams

> Released in v1.0.4 · Send one message to a team: its orchestrator (the lead) plans the work, hands tasks to member bots, checks each result and replies with one answer, either on its own plan or in a custom flow you set up.

## What it does
- **A team** is an orchestrator (a normal bot, shown with a crown) plus member bots. A bot is in at most one team. Members keep their own chats, sessions, provider and model.
- **Create:** "+" › **New team** opens a wizard with Team, Orchestrator and Members steps, plus a Flow step when the run mode is Custom flow. A bot's right-click menu has **Move to team ›** (an existing team, or "New team with this bot…").
- **Sidebar:** a team is one group row (team avatar, preview, lead's tags), with the lead and members listed under it with live status. The chevron collapses it; collapsed, the row shows what the team is doing ("1 working · 1 of 3 done"). Right-click: Open chat, Team settings, Show/Hide members, Export team…, Clear History, Disband team. A member's menu has Edit, Remove from team, Export…, Clear History, Delete Chat.
- **Run modes:** **Let it decide** (the lead plans tasks for each request) or **Custom flow** (members run in the order you set on a steps list or a canvas).
- **Team chat:** you talk to the lead. A **Plan card** shows each task, its member and status, and updates in place. Up to 3 members work at once. The lead reviews each result and can send it back. At the end it writes one reply. The chat box's **AI chip** shows and switches the orchestrator's AI ("AI for {lead} (orchestrator)"); a pick saves to the lead bot and applies from the next team request (TASK-002, see `ai-model-per-bot.md`).
- **Plan card controls:** Pause team / Resume team, Edit plan (auto mode) or View flow (flow mode), and Retry / Skip / Stop team on a failed task. **Open ›** on a started task opens that member's chat.
- **@mention:** type `@` to pick a member. "@Name …" goes to that member only, and its reply is copied into the team chat. If the member is busy with a team task, the text is added to that task instead.
- **Member chat:** shows the lead's briefs and reviews as peach bubbles, a banner with **Back to team chat**, and your messages there marked "You · stepping in".
- **Team settings:** Team Info, Orchestrator, Members, Flow (custom flow only) and Tags tabs.
- **Disband:** members go back to being bots of their own with their chats, and the team chat is moved into the orchestrator's chat.

## How it works

### 1. Creating a team
1. `Sidebar` → `PlusMenu` "New team" → `App` sets `newTeam` and renders `NewTeamWizard`. "New team with this bot…" passes `startWith`, so that bot starts as a member.
2. `NewTeamWizard` steps (`Step` = `team | lead | members | flow`):
   - **Team:** name (max `MAX_TEAM_NAME` = 60), purpose ("What does this team do?"), color (`ColorPicker`, the 11 `TAG_COLORS`).
   - **Orchestrator:** name and instructions, prefilled by `defaultLeadName` ("Sales Team" → "Sales Lead") and `defaultInstructions` until you edit them. `ModePicker` picks "Let it decide" (`auto`) or "Custom flow" (`flow`). The lead's picture is a random `randomImage()`.
   - **Members:** "Create new agent" (`NewMemberDialog`: name, picture, role) or "Add existing bot" (`AddBotsPicker`; other teams' orchestrators aren't listed, bots in another team get moved). Each draft has a role.
   - **Flow:** `FlowStepsList`, or "Open in editor" for `FlowCanvasModal`. It starts with every member in step 1.
3. Create calls `backend.createTeam(NewTeam)` → `create_team` (`commands.rs`). It checks the name (`Team::clean_name`) and color (`Tag::check_color`), refuses to move another team's lead or a member of a working team, then:
   - makes the lead with `team_bot` (skips onboarding as `SetupState::Skipped`, purpose as description, web access on) and `Store::insert_bot`;
   - `Store::insert_team`;
   - for each member, `join_team` an existing bot or creates one with `team_bot` (role as description);
   - remaps flow nodes from wizard keys (`NewMember::key`) to bot ids, then `Store::set_team_flow` with `Flow::normalized`.
4. `team_changed` emits `kbot://bots` and `kbot://teams` and returns the team. `App` selects it.
5. Later changes: `add_team_member` ("Add existing bot", "Move to team ›"), `create_team_member`, `set_member_role`, `remove_team_member` (via `leave_team`), `make_lead`, `disband_team`. `leave_team` refuses the orchestrator and any team that is working (`teams::BUSY`).

### 2. Planning and orchestration (`teams.rs`)
1. `TeamChatView.send` calls `backend.sendTeamMessage(team.id, text, mentionOf(text, members)?.id)` → `send_team_message`.
2. Without a member: `Runs::start(team_id)` claims the team (else `BUSY`, "Wait for the team to finish, or stop it."), the user message is saved in the team chat, and `teams::spawn` starts a `Run`. `spawn` registers a `Live` entry (signal channel + `TeamActivity`) in `Teams.live`.
3. `Run::new` loads the team, lead, members (minus lead), the normalized flow and the last 12 team-chat messages (`history`).
4. `Run::plan` asks the lead with `agent::ask_json_as_bot` (a one-off structured call on the lead's provider and model; with "MCP servers & tools" on, the lead gets its folders and tools, see `mcp-servers-and-tools.md`). System prompt: `lead_prompt` (team, purpose, lead instructions, members with `role_of`, style rules).
   - **Auto:** `plan_schema` → `auto_tasks`. Tasks name members by name (`find_member`, case-insensitive, "@" allowed). Unknown members and empty briefs are dropped, max `MAX_TASKS` = 8, and `after` keeps only earlier tasks. No tasks = the lead answers alone in `reply`.
   - **Flow:** `flow_schema` → `flow_tasks`. One task per flow node, in order. The lead only writes briefs; `skip` counts only when `Flow::skip_unneeded` is on. Waits come from `Flow::waits_for`.
5. `Run::go` posts the lead's `reply` as `MessageBody::Agent`, then the card as `MessageBody::Plan(PlanCard)`, and runs `execute`.
6. `execute` loops over a `JoinSet`:
   - `start_ready` starts waiting tasks whose `after` tasks are finished, up to `MAX_PARALLEL` = 3, one task per member at a time.
   - `start_work` sets the task `Working`, posts a `MessageBody::Brief` to the member's chat (first brief, or `review: true` with the lead's notes), and spawns `run_task`. `run_task` waits until the member is free (`Runs::start` on the member), then runs `agent::run_turn(…, Trigger::Task(prompt))` in the member's own session. `member_prompt` includes the request, the brief, teammates' results (`after`, or everything for `FlowInput::Everything`), the previous result and notes, and any step-ins.
   - `worked`: a stopped, failed or empty turn goes to `fail`. Otherwise the result is kept and `start_review` asks the lead (`review_schema`: `accept`/`revise`, `notes`, `summary`) while the task shows `Review`.
   - `reviewed`: in auto mode, a "revise" sends it back while `attempt <= MAX_REVISIONS` (2). In flow mode, a node with `runs > 1` repeats until its run count, or stops early on accept if `stop_early`. Send-backs post a system note in the team chat. On accept the task is `Done` with the lead's summary, and the member's chat gets "… accepted the result · task N done". If the review call fails, the result is accepted as is.
   - Each loop calls `save_card`: `describe_waiting` fills in "Up next" / "Starts after task 2" / "Paused", `activity` builds per-member statuses and the sidebar summary, `Store::update_message` rewrites the card, and `kbot://message` + `kbot://teams` go out.
7. `conclude` asks the lead for one reply (`reply_schema`) from all results and posts it. The card ends `Done` or `Stopped`, and `mark_unread` marks the team chat unread unless it's on screen (see `unread-counts-dock-badge.md`).
8. **Stop:** the composer's stop button calls `backend.cancelRun(team.id)` → `cancel_run` → `Runs::cancel`. The team ticket's `cancel` fires, `halt` sets the `stop` watch, running member turns are cancelled, and unfinished tasks become `Skipped` ("Stopped").

### 3. Plan card controls
- `PlanCard` is live only for the newest card (`latest`) while the state is running/paused and `team.activity` is set.
- **Pause / Resume:** `backend.pauseTeam` → `pause_team` → `Teams::send(Signal::Pause)`. While paused, `execute` starts no new tasks; running ones finish.
- **Edit plan** (auto): `EditPlanDialog` edits title, brief and member of waiting tasks, or removes them → `backend.editTeamPlan(PlanEdit[])` → `edit_team_plan` → `Signal::Edit` → `Run::edit`. Only tasks that are `Waiting` and never started change. A removed task is also dropped from others' `after`.
- **View flow** (flow mode): opens Team settings on the Flow tab.
- **Retry / Skip / Stop team:** `fail` follows the node's `on_fail` in flow mode (`Stop` halts, `Skip` marks it failed and goes on, `Ask` blocks). Auto-mode tasks always use `Ask`: the task becomes `Blocked` ("Retry, skip or stop?") and the team is marked unread. The buttons call `backend.answerTeamTask` → `answer_team_task` → `Signal::Answer`. Retry resets the attempt count and notes.
- These commands return "The team isn't working on anything right now." when no `Live` entry exists.

### 4. Custom flow
- `Flow { nodes, skip_unneeded }`. Each `FlowNode` has `member_id`, `step` (column, from 0), `after` (empty = every node of the nearest earlier step), `task`, `runs` (1–`MAX_RUNS` 5), `stop_early`, `gets` (`results` | `everything`) and `on_fail` (`stop` | `skip` | `ask`).
- Two editors in `FlowEditor.tsx` share `useFlowEdits`: `FlowStepsList` (the wizard and the Flow tab) and `FlowCanvas` (full window via `FlowCanvasModal` or `CanvasOverlay`). The canvas `Inspector` edits a node's task, "Waits for", Runs, "Stop early", Gets and "If it fails". "Skip members a request doesn't need" sets `skip_unneeded`. `describeRunOrder` writes the plain-language summary.
- Dragging uses pointer events, not HTML5 drag and drop, because Tauri's file-drop handler swallows those.
- `normalize` / `waitsFor` in `FlowEditor.tsx` mirror `Flow::normalized` / `Flow::waits_for`. The backend normalizes again on every save (`create_team`, `update_team`, `leave_team`, `make_lead`) and at run start.

### 5. Member threads and @mentions
- `Composer` gets `mentions` (members with role hints) and `sendWhileRunning`. Typing `@` opens the picker (`mentionQuery`). `mentionOf` finds the member a message starts with (longest name wins).
- `send_team_message` with a `member_id`:
  - member busy on a task (`Teams::working`): the text goes to the team chat and the member's chat, `Signal::StepIn` queues it, and a system note says "<name> will use this in its current task". After its turn, `worked` runs the member again with the step-in before review.
  - otherwise: `Runs::start` on the member (and on the team if it's idle, so the team chat shows typing), then `teams::spawn_direct` runs `agent::run_turn(Trigger::UserMessage)` with `strip_mention` text and copies the reply as `MessageBody::Member`.
- In a member's own chat, `send_message` checks `Teams::working` too and sends `Signal::StepIn` instead of starting a turn.
- `ChatView` with a `team` prop shows the banner ("<lead> gave this task to <bot>…"), `StatusLabel` in the header, `BriefBubble` for `brief` messages, and "You · stepping in" for user messages after the first brief. "Back to team chat" calls `onOpenTeam`.
- `App.select` maps the lead's id to the team id, so the orchestrator is always opened as the team chat.

### 6. Team settings
- `TeamSettingsDialog` (from "Team settings" in the header or sidebar menu; `initialTab` can be `flow`).
  - **Team Info**, **Orchestrator** and **Flow** are drafts saved when the dialog closes: `backend.updateTeam(TeamInfo)` → `update_team`, plus `renameBot` and `updateBotConfig` for the lead's name and instructions. Changing instructions starts a new conversation. Switching to Custom flow seeds every member in step 1.
  - **Members** (`MembersTab`) acts right away: `RoleInput` → `setMemberRole`; `RowMenu` has Open chat, Edit agent (`EditBotDialog`), Make orchestrator (`makeLead`), Remove from team (`removeTeamMember`), Delete agent (`DeleteBotDialog`). It can also create or add members and Disband (`DisbandDialog`).
  - **Tags** reuses `TagsTab` on the lead (see `tags-filters-search.md`).
- `disband_team` refuses a working team, then `Store::delete_team` moves the team chat's messages to the lead, clears `team_id`, deletes the team, posts "<team> was disbanded. Its chat is above." in the lead's chat, and emits `kbot://cleared` for the team.

### 7. Mock backend
`mockBackend.ts` simulates teams without AI: `teamBot`, `cleanTeamName`, `normalizeFlow`, `leaveTeam`, `joinTeam`, `teamChanged`, `markUnread`. `planTasks` makes one task per member (or one per flow node), and `runTeam`, `startTask`, `finishWork`, `review` and `runDirect` play the run on timers. `sendTeamMessage`, `pauseTeam`, `editTeamPlan` and `answerTeamTask` mirror the commands.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/teams.rs` | `Teams`, `Live`, `Signal`, `spawn`, `spawn_direct`, `Run` (`plan`, `execute`, `start_ready`, `start_work`, `member_prompt`, `worked`, `start_review`, `reviewed`, `fail`, `signal`, `edit`, `save_card`, `activity`, `conclude`), `auto_tasks`, `flow_tasks`, `*_schema`, `strip_mention`, `MAX_PARALLEL`, `MAX_REVISIONS`, `MAX_TASKS`; unit tests at the bottom |
| `src-tauri/src/commands.rs` | `team_bot`, `leave_team`, `join_team`, `team_changed`, `NewTeam`/`NewMember`/`TeamInfo`, `create_team`, `update_team`, `set_team_collapsed`, `add_team_member`, `create_team_member`, `set_member_role`, `remove_team_member`, `make_lead`, `disband_team`, `send_team_message`, `pause_team`, `edit_team_plan`, `answer_team_task`; also `send_message` (step-in), `clear_chat` (team chat), `delete_bot` (`leave_team`) |
| `src-tauri/src/models.rs` | `Team`, `TeamMode`, `Flow` (`normalized`, `waits_for`), `FlowNode`, `FlowInput`, `OnFail`, `TeamActivity`, `PlanCard`, `PlanTask`, `TaskStatus`, `PlanState`, `PlanEdit`, `TaskAction`, `MessageBody::{Brief, Member, Plan}`, `Bot::team_id`/`team_role` |
| `src-tauri/src/store.rs` | `TEAMS` query, `team_from_row`, `teams`, `team`, `insert_team`, `set_team_info`, `set_team_flow`, `set_team_collapsed`, `set_team_lead`, `set_team_unread`, `set_bot_team`, `set_team_role`, `team_bots`, `delete_team`, `push_message` (updates team preview) |
| `src-tauri/src/agent.rs` | `Trigger::Task`, `Outcome`, `run_turn`, `ask_json_as_bot`, `post` |
| `src-tauri/src/events.rs` | `TEAMS`, `teams_changed` (and Dock badge), `message_only`, `cleared` |
| `src-tauri/src/lib.rs` | team commands in `invoke_handler` |
| `src/components/teams/NewTeamWizard.tsx` | `NewTeamWizard`, `defaultLeadName`, `defaultInstructions`, `ColorPicker`, `ModePicker` |
| `src/components/teams/TeamChatView.tsx` | `TeamChatView`, `mentionOf`, message rendering, `Composer` with `mentions` and the lead's `AiChip` (`teamLead`, `aiHeading` in `botAi.ts`); "More settings…" opens the lead's `EditBotDialog` on AI Provider |
| `src/components/teams/PlanCard.tsx` | `PlanCard`, `TaskRow`, `EditPlanDialog`, `stepsOf` |
| `src/components/teams/FlowEditor.tsx` | `FlowStepsList`, `FlowCanvas`, `Inspector`, `useFlowEdits`, `normalize`, `waitsFor`, `describeRunOrder` |
| `src/components/teams/TeamSettingsDialog.tsx` | `TeamSettingsDialog`, `MembersTab`, `RoleInput`, `RowMenu`, `CanvasOverlay` |
| `src/components/teams/teamDialogs.tsx` | `NewMemberDialog`, `AddBotsPicker`, `FlowCanvasModal`, `pruneFlow`, `randomImage`, `useEscape` |
| `src/components/teams/parts.tsx` | `TeamAvatar`, `LeadAvatar`, `StatusLabel`/`STATUS_LABEL`, `BriefBubble`, `CheckNote`, `Speaker` |
| `src/components/Sidebar.tsx` | `PlusMenu`, `TeamGroup`, `TeamMemberRow`, `DisbandDialog`, `BotRow` "Move to team" submenu |
| `src/components/ChatView.tsx` | member banner, `StatusLabel`, `steppingIn`, `brief` messages |
| `src/components/Composer.tsx` | `Mention`, `mentionQuery`, `sendWhileRunning` |
| `src/App.tsx` | `select` (lead → team), `NewTeamWizard`, `TeamChatView`, `TeamSettingsDialog` |
| `src/lib/api.ts`, `src/lib/hooks.ts`, `src/lib/types.ts` | team methods and `onTeams`; `useTeams`; `Team`, `Flow`, `FlowNode`, `PlanCard`, `PlanTask`, `NewTeam`, `TeamInfo`, `newFlowNode`, `EMPTY_FLOW`, `MAX_RUNS` |
| `src/lib/mockBackend.ts` | `planTasks`, `runTeam`, `startTask`, `finishWork`, `review`, `runDirect`, team methods |

## Data
- Migration `0006_teams.sql`:
  - `teams (id, name, purpose, color, lead_id, mode CHECK IN ('auto','flow'), flow JSON, collapsed, created_at, updated_at, preview, unread)`.
  - `bots.team_id` (→ `teams` `ON DELETE SET NULL`), `bots.team_role`, `bots.team_order`, index `bots_team`.
  - `messages` rebuilt without the foreign key: `messages.bot_id` is now a chat id (a bot's or a team's). Triggers `bots_delete_messages` and `teams_delete_messages` delete a chat's messages with its owner.
- The team chat is stored in `messages` under the team id. The Plan card is one message (`type: "plan"`) rewritten in place. Briefs (`type: "brief"`) go in the member's chat. @mention replies are `type: "member"`.
- `teams.flow` holds `Flow` as JSON; a flow that no longer parses is dropped (`team_from_row`).
- Not stored: `Team.activity` (`TeamActivity`) comes from the in-memory `Teams.live` and is filled in by `teams::list`. A restart drops a run in progress.
- Members are listed by the `TEAMS` query (`member_ids`, ordered by `team_order`, `created_at`).

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/sharing.test.ts` | "a team is exported with its orchestrator, members, roles and flow, and imported as a new team" | The only e2e that makes a team. It calls `create_team` directly (no wizard) with new members, roles and a 2-step flow, so it covers team creation and flow key remapping. Its main subject is export/import, which is on `dev` and not released |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="a team is exported" e2e/sharing.test.ts
```

## Notes
- **Untested end to end:** the wizard UI, the plan/review loop, the Plan card controls (pause, edit, retry/skip/stop), @mentions, step-ins, member chats, Team settings and disband. `e2e/fake-claude.ts` stands in for the CLI, but no test sends a message to a team.
- Rust unit tests cover parts of it: `auto_plan_maps_members_and_dependencies`, `flow_plan_follows_the_flow`, `strips_a_leading_mention`, `history_skips_the_request_and_cards` (`teams.rs`), `flow_normalizes_steps_members_and_waits`, `team_messages_round_trip` (`models.rs`), `teams_round_trip_with_members_in_order`, `team_chat_updates_the_team_and_moves_on_disband` (`store.rs`). Run them with `cargo test` in `src-tauri/`.
- The 1.0.4 commit message says the lead "can send one back once". The code allows up to `MAX_REVISIONS` = 2 send-backs in auto mode.
- Only one request runs per team. A plain message while the team works is refused with `BUSY`; only @mentions and step-ins go through while it runs.
- An orchestrator can't leave or be deleted until another member is made orchestrator (`leave_team`). `make_lead` keeps the old lead as a member.
- Each member runs on its own provider, model and effort (`ai-model-per-bot.md`). The lead's planning, reviews and final reply use the lead's (`ask_json_as_bot`, read from the store when each team request starts, so a pick in the team chat's AI chip applies from the next request; Rust unit test `as_bot_json_spec_uses_the_bots_own_model_and_effort` in `agent.rs`).
- Team members are saved as `Skipped` with role and instructions, and `/setup` shows their current setup instead of starting onboarding (`setup::has_setup`; see `chat-commands.md`, `edit-any-time.md`).
- The team composer only offers `/clear-history` (see `chat-commands.md`). Clearing a team chat leaves members' chats alone.
- Related: `personal-agents.md`, `unread-counts-dock-badge.md` (team unread counts in the Dock badge), `tags-filters-search.md`, `bot-pictures-resizable-sidebar.md`.
