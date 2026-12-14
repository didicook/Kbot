# Questions and approvals

> Released in v1.0.0 · When Claude Code needs a choice (AskUserQuestion) or an OK before using a tool, the run pauses and a card with buttons shows up in the chat. Your answer goes back to the waiting CLI.

## What it does
- **Question card** (AskUserQuestion): shows the header, the question and one button per option, with descriptions. If there is a single single-choice question, one click answers it. Several questions or a multi-select question need **Submit**. **Skip** declines.
- **Approval card** (any other tool): "May I use **Bash**?" with a summary (the tool's `description`, or a default like "Run a shell command") and the command, file path, URL or JSON input. Buttons: **Approve** / **Deny**.
- While a card waits, the sidebar spinner keeps going, but the typing dots are hidden. The sidebar preview shows the question, or "Wants to use X. Approve?".
- After an answer the card locks and shows "Answered", "Approved", "Denied" or "Skipped". If the run ends first (stopped, finished or app quit), the card shows "Not answered in time: the run ended."
- If a scheduled job asks, the bot is marked unread. With notifications on, you get "<bot> has a question for you." or "<bot> wants to use <tool>."
  - e2e builds never show it; they append `{title, body}` to `<KBOT_DATA_DIR>/notifications.jsonl` (E2E-002).

## How it works
1. **Spawn with a stdio permission channel.** `claude::RunSpec::args` passes `--input-format stream-json --permission-prompt-tool stdio --permission-mode bypassPermissions`. `claude::run` writes the prompt to stdin as a JSON line and keeps stdin open. It forwards lines from the run's `Ticket.input` receiver until a `result` event arrives.
2. **CLI asks.** Claude Code prints `{"type":"control_request","request":{"subtype":"can_use_tool","tool_name":…,"input":…}}`. `claude::parse_line` turns it into `Event::PermissionRequest { request_id, tool, input }`. An `assistant` `tool_use` block named `AskUserQuestion` comes first. `Reply::on_event` only closes the text bubble for it, and doesn't post an activity line.
3. **Card posted.** `Reply::on_event` handles `PermissionRequest`. It calls `mark_unread` and `notify` for jobs, then `post(…, permission_card(request_id, tool, input))`. `permission_card` picks `summary` and `detail` per tool and parses `input.questions` into `Vec<Question>`. The message id goes into `Reply.asked`. `Store::push_message` sets the sidebar preview. `events::message` emits `kbot://message`.
4. **UI shows it.** `MessageItem` (in `ChatView.tsx`) routes `type: "permission"` to `PermissionCard`. `ChatView` computes `waiting` from any pending card and hides `<Typing />`. `PermissionCard` renders the `Questions` component or the Approve/Deny buttons.
5. **Answer.** A click calls `backend.answerPermission(botId, messageId, answer)`. The answer is a `PermissionAnswer`: `{type:"allow"}`, `{type:"deny"}` or `{type:"answers", answers}`. This goes through `invoke("answer_permission")` → `commands::answer_permission`. That command checks that the card is still `Pending`, then builds the decision:
   - Allow → `Ok(input)`
   - Deny/Skip → `Err("The user denied this.")`
   - Answers → `Ok(input + {"answers": …})`
6. **Back to the CLI.** `claude::permission_reply` formats a `control_response` line (`behavior: allow` + `updatedInput`, or `behavior: deny` + `message`). `Runs::send(bot_id, line)` queues it on the active run's channel, and `claude::run` writes it to stdin. If no run is active, `send` returns false: the card becomes `Expired` and the command returns "This request expired: the run already ended."
7. **Card updated.** `Store::update_message` sets `status` (and `answers`). `events::message_only` re-renders the card. The CLI continues and streams the rest of the reply.
8. **Run ends.** After `claude::run` returns, `Reply::expire_unanswered` sets every still-`Pending` card from this run to `Expired`. Stopping uses `cancel_run` → `Runs::cancel` (see `local-data.md` for the run model).
9. **Mock backend.** In `sendMessage`, a message matching `/ask me|approval/` calls `askPermission`. That pushes a "Coffee or tea?" question or a Bash `rm -rf` approval card, and waits in `permissionWaits`. `answerPermission` mirrors the Rust checks and statuses. Stopping expires the card.

## Core files
| File | What to look at |
|---|---|
| `src-tauri/src/claude.rs` | `RunSpec::args` (`--permission-prompt-tool stdio`, `PERMISSION_MODE`), `parse_line` (`control_request`/`can_use_tool`), `Event::PermissionRequest`, `permission_reply`, `run` (stdin forwarding, `next_input`) |
| `src-tauri/src/agent.rs` | `Reply::on_event` (`PermissionRequest`, the AskUserQuestion `ToolUse` arm), `permission_card`, `Reply::expire_unanswered`, `json_tools` (no AskUserQuestion in structured calls) |
| `src-tauri/src/commands.rs` | `answer_permission`, `cancel_run` |
| `src-tauri/src/runs.rs` | `Runs::send`, `Ticket.input`, `Runs::cancel` |
| `src-tauri/src/models.rs` | `MessageBody::Permission`, `Question`, `QuestionOption`, `PermissionStatus`, `PermissionAnswer` |
| `src-tauri/src/store.rs` | `push_message` (permission preview), `update_message` |
| `src/components/messages/PermissionCard.tsx` | `PermissionCard`, `Questions`, `STATUS` labels |
| `src/components/ChatView.tsx` | `waiting`, `MessageItem` `"permission"` case, Stop → `cancelRun` |
| `src/lib/types.ts` | `permission` message variant, `Question`, `PermissionStatus`, `PermissionAnswer` |
| `src/lib/mockBackend.ts` | `askPermission`, `permissionWaits`, `answerPermission` |
| `e2e/fake-claude.ts` | `ask()`: emits `control_request` for "ask me" and "needs approval" prompts and waits on stdin |

## Data
- Cards are rows in `messages` with `body` = `{"type":"permission", requestId, tool, summary, detail, input, questions, status, answers}`. There is no migration: `body` is JSON (see 0001).
- `status` is one of `pending | approved | denied | answered | expired`. `answers` maps question text to picked labels, joined with ", ".
- `bots.preview` is set to the first question or "Wants to use X. Approve?".

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `permissions.test.ts` | questions and tool approvals are answered in the chat | One-click AskUserQuestion, Approve, Deny, and Stop-expires-the-card. Checks the spinner and preview, the saved statuses and answers, and the `--permission-prompt-tool stdio` args |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="questions and tool approvals" e2e/permissions.test.ts
```

## Notes
- **Codex never asks.** `codex.rs` runs with `approval_policy="never"`, and its events map to no `PermissionRequest`. These cards only appear on Claude Code.
- Bots run with `bypassPermissions`, so most tools don't ask. In practice cards come from AskUserQuestion and from whatever Claude Code still routes to the permission tool. The fake CLI asks for Bash only to exercise the path.
- Untested: multi-question or multi-select Submit, "Skip" on a question, a card answered after an app restart (expired path in `answer_permission`), and the unread mark and notification for questions asked during a job.
- Onboarding helpers (`agent::ask_json*`) run with no session and with AskUserQuestion disallowed (`json_tools`), so nobody is left waiting.
- Team member runs go through the same `Reply` path. See `agent-teams.md`.
- Related: `unread-counts-dock-badge.md`, `scheduled-jobs.md`, `mcp-servers-and-tools.md`.
