//! UI -> Rust commands, called from `src/lib/api.ts` via `invoke()`.

use std::collections::{BTreeMap, HashMap};

use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::agent::{self, Trigger};
use crate::claude::{self, ClaudeStatus};
use crate::antigravity::{self, AntigravityModels, AntigravityStatus};
use crate::codex::{self, CodexModels, CodexStatus};
use crate::events;
use crate::mcp_server;
use crate::memory;
use crate::models::{
    AgentConfig, AppSettings, Avatar, Bot, BotImage, ConnectResult, Connector, Control, Flow, Memory, MemoryItem, MemoryItemPatch, MemoryKind, Message,
    MessageBody, PermissionAnswer, PermissionOrigin, PermissionStatus, PlanEdit, SetupAnswer, SetupState, Tag, TaskAction, Team, TeamMode,
    ToolPermission,
};
use crate::setup;
use crate::sharing;
use crate::store::Store;
use crate::teams::{self, Signal};
use crate::AppState;

type CmdResult<T> = Result<T, String>;

const BUSY: &str = "Wait for the current reply to finish, or stop it.";

#[tauri::command]
pub fn list_bots(state: State<AppState>) -> Vec<Bot> {
    state.store.lock().unwrap().bots()
}

#[tauri::command]
pub fn get_messages(state: State<AppState>, bot_id: String) -> Vec<Message> {
    state.store.lock().unwrap().messages(&bot_id)
}

#[tauri::command]
pub fn create_bot(
    app: AppHandle,
    state: State<AppState>,
    name: String,
    image: BotImage,
) -> CmdResult<Bot> {
    let bot = new_bot(&name, image)?;
    state.store.lock().unwrap().insert_bot(bot.clone())?;
    events::bots_changed(&app);
    setup::ensure(&app, &bot.id)?;
    Ok(bot)
}

/// A bot made with New bot: it starts onboarding, with web search and the
/// user's own CLI setup on.
fn new_bot(name: &str, image: BotImage) -> CmdResult<Bot> {
    Ok(Bot {
        id: uuid::Uuid::new_v4().to_string(),
        name: Bot::clean_name(name)?,
        avatar: Avatar::Image { image },
        pinned: false,
        updated_at: chrono::Utc::now().timestamp_millis(),
        preview: String::new(),
        setup_state: SetupState::Pending,
        config: AgentConfig::for_new_bot(),
        last_run_at: None,
        editing: false,
        unread: false,
        tags: Vec::new(),
        team_id: None,
        team_role: String::new(),
    })
}

#[tauri::command]
pub fn send_message(
    app: AppHandle,
    state: State<AppState>,
    bot_id: String,
    text: String,
) -> CmdResult<Message> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("Message is empty".into());
    }
    let bot = state.store.lock().unwrap().bot(&bot_id)?;
    let setup_command = text.eq_ignore_ascii_case(setup::COMMAND);
    if setup_command && state.runs.running().contains(&bot_id) {
        return Err(BUSY.into());
    }
    let in_setup = bot.setup_state == SetupState::Pending || bot.editing;
    // A team member working on a task: the text goes into that task.
    if let Some(team_id) = bot.team_id.as_deref().filter(|t| state.teams.working(t, &bot_id))
        && !in_setup
        && !setup_command
    {
        let message = state
            .store
            .lock()
            .unwrap()
            .push_message(&bot_id, Message::new(MessageBody::User { text: text.clone() }))?;
        events::message(&app, &bot_id, message.clone());
        state.teams.send(team_id, Signal::StepIn { member_id: bot_id.clone(), text });
        return Ok(message);
    }
    // Claim the bot before saving the message, so a refused send leaves no trace.
    let ticket = match in_setup || setup_command {
        true => None,
        false => Some(state.runs.start(&app, &bot_id).ok_or(BUSY)?),
    };
    let message = state
        .store
        .lock()
        .unwrap()
        .push_message(&bot_id, Message::new(MessageBody::User { text: text.clone() }))?;
    events::message(&app, &bot_id, message.clone());
    match ticket {
        Some(ticket) => agent::spawn(app, ticket, Trigger::UserMessage(text)),
        None if setup_command => setup::command(&app, &bot_id)?,
        None => setup::answer_text(&app, &bot_id, text)?,
    }
    Ok(message)
}

/// "Take over" / "I'm done" on a Computer card.
#[tauri::command]
pub fn set_computer_control(
    app: AppHandle,
    state: State<AppState>,
    bot_id: String,
    message_id: String,
    control: Control,
) -> CmdResult<Message> {
    let ticket = match control {
        Control::Agent => Some(state.runs.start(&app, &bot_id).ok_or(BUSY)?),
        Control::User => None,
    };
    let message = state.store.lock().unwrap().update_message(&bot_id, &message_id, |m| {
        if let MessageBody::Computer { control: c, .. } = &mut m.body {
            *c = control;
        }
    })?;
    events::message(&app, &bot_id, message.clone());
    if let Some(ticket) = ticket {
        agent::spawn(app, ticket, Trigger::ComputerHandback);
    }
    Ok(message)
}

/// The error for a card that isn't pending any more.
pub(crate) const ALREADY_ANSWERED: &str = "This was already answered.";
/// The error for a card whose run (or wait) is over; the card shows Expired.
const EXPIRED: &str = "This request expired: the run already ended.";

/// Answers a `Permission` card: lets the waiting Claude Code use the tool,
/// refuses it, or gives it the picked options of an `AskUserQuestion`. A
/// card from Kbot's Gmail tools (TASK-024) answers the tool call waiting
/// on it instead.
#[tauri::command]
pub fn answer_permission(
    app: AppHandle,
    state: State<AppState>,
    bot_id: String,
    message_id: String,
    answer: PermissionAnswer,
) -> CmdResult<Message> {
    let mut store = state.store.lock().unwrap();
    let (message, sent) = answer_card(&mut store, &state.runs, &bot_id, &message_id, answer)?;
    drop(store);
    events::message_only(&app, &bot_id, message.clone());
    match sent {
        true => Ok(message),
        false => Err(EXPIRED.into()),
    }
}

/// `answer_permission` without the app: delivers the answer and saves the
/// card's new status (`Expired` when nobody took the answer). The card and
/// whether the answer was delivered; `Err` when nothing changed. Runs under
/// the store lock; `Runs` takes only its own locks (store → runs).
pub(crate) fn answer_card(
    store: &mut Store,
    runs: &crate::runs::Runs,
    bot_id: &str,
    message_id: &str,
    answer: PermissionAnswer,
) -> CmdResult<(Message, bool)> {
    let message = store.messages(bot_id).into_iter().find(|m| m.id == message_id).ok_or("Message not found.")?;
    let MessageBody::Permission { request_id, input, status: PermissionStatus::Pending, origin, .. } = message.body else {
        return Err(ALREADY_ANSWERED.into());
    };
    let (sent, status, picked) = match origin {
        // Kbot's Gmail tools: the waiting call gets Approve or Deny.
        PermissionOrigin::Kbot => {
            let (allow, status) = match answer {
                PermissionAnswer::Allow => (true, PermissionStatus::Approved),
                PermissionAnswer::Deny => (false, PermissionStatus::Denied),
                // The UI never sends it for a card without questions.
                PermissionAnswer::Answers { .. } => return Err(ALREADY_ANSWERED.into()),
            };
            (runs.answer(bot_id, &request_id, allow), status, None)
        }
        PermissionOrigin::Cli => {
            let (decision, status, picked) = match answer {
                PermissionAnswer::Allow => (Ok(input), PermissionStatus::Approved, None),
                PermissionAnswer::Deny => (Err(mcp_server::DENIED.to_string()), PermissionStatus::Denied, None),
                PermissionAnswer::Answers { answers } => {
                    let mut input = input;
                    if let Some(fields) = input.as_object_mut() {
                        fields.insert("answers".into(), serde_json::json!(answers));
                    }
                    (Ok(input), PermissionStatus::Answered, Some(answers))
                }
            };
            // The run that asked is gone (stopped, or the app restarted).
            (runs.send(bot_id, claude::permission_reply(&request_id, decision)), status, picked)
        }
    };
    let message = store.update_message(bot_id, message_id, |m| {
        if let MessageBody::Permission { status: s, answers, .. } = &mut m.body {
            *s = if sent { status } else { PermissionStatus::Expired };
            if let (true, Some(picked)) = (sent, picked) {
                *answers = picked;
            }
        }
    })?;
    Ok((message, sent))
}

/// Whether Claude Code is installed and signed in; `refresh` skips the cache ("Check again").
#[tauri::command]
pub async fn claude_status(app: AppHandle, refresh: bool) -> ClaudeStatus {
    claude::status(&app, refresh).await
}

/// Whether the Codex CLI is installed and signed in (or set up with its own
/// model provider); `refresh` skips the cache.
#[tauri::command]
pub async fn codex_status(app: AppHandle, refresh: bool) -> CodexStatus {
    codex::status(&app, refresh).await
}

/// The Codex models to offer in Kbot > Settings….
#[tauri::command]
pub async fn codex_models() -> CodexModels {
    tauri::async_runtime::spawn_blocking(codex::models).await.unwrap_or(CodexModels { configured: None, models: Vec::new() })
}

/// Whether the Antigravity CLI (`agy`) is installed and signed in; `refresh` skips the cache.
#[tauri::command]
pub async fn antigravity_status(app: AppHandle, refresh: bool) -> AntigravityStatus {
    antigravity::status(&app, refresh).await
}

/// The Antigravity models to offer in Kbot > Settings… (asks `agy models`).
#[tauri::command]
pub async fn antigravity_models(app: AppHandle) -> AntigravityModels {
    antigravity::models(&app).await
}

/// Bots with a reply, job or setup step in progress.
#[tauri::command]
pub fn running_bots(state: State<AppState>) -> Vec<String> {
    state.runs.running()
}

#[tauri::command]
pub fn cancel_run(state: State<AppState>, bot_id: String) -> bool {
    state.runs.cancel(&bot_id)
}

/// Called when a bot's chat opens: starts or resumes its onboarding.
#[tauri::command]
pub fn ensure_setup(app: AppHandle, bot_id: String) -> CmdResult<()> {
    setup::ensure(&app, &bot_id)
}

/// An onboarding card was answered.
#[tauri::command]
pub fn answer_setup(app: AppHandle, bot_id: String, message_id: String, answer: SetupAnswer) -> CmdResult<Message> {
    setup::answer_card(&app, &bot_id, &message_id, answer)
}

#[tauri::command]
pub fn skip_setup(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    state.runs.cancel(&bot_id);
    setup::skip(&app, &bot_id)
}

/// "Exit setup" while changing a set-up bot with `/setup`.
#[tauri::command]
pub fn exit_setup(app: AppHandle, bot_id: String) -> CmdResult<()> {
    setup::exit_edit(&app, &bot_id)
}

#[tauri::command]
pub fn redo_setup(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    if state.runs.running().contains(&bot_id) {
        return Err(BUSY.into());
    }
    state.store.lock().unwrap().forget_sessions(&bot_id)?;
    setup::restart(&app, &bot_id)
}

/// "Delete Chat" in the sidebar menu: removes the bot, its history and its
/// working directory.
#[tauri::command]
pub fn delete_bot(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    if state.runs.running().contains(&bot_id) {
        return Err(BUSY.into());
    }
    {
        let mut store = state.store.lock().unwrap();
        leave_team(&store, &state, &bot_id)?;
        store.delete_bot(&bot_id)?;
    }
    // A compaction in flight writes nothing (TASK-005).
    state.memory.cancel(&bot_id);
    let workdir = agent::workdir(&app, &bot_id);
    let _ = std::fs::remove_dir_all(&workdir);
    // Its transcripts in Claude Code's own folder, in the background since
    // starting the CLI takes a moment.
    let purge_app = app.clone();
    tauri::async_runtime::spawn(async move { claude::purge(&purge_app, &workdir).await });
    events::bots_changed(&app);
    events::teams_changed(&app);
    Ok(())
}

/// "Clear History" in the sidebar menu. A bot still being set up starts
/// its setup over, since the setup cards were part of the history; a
/// `/setup` change in progress is dropped.
#[tauri::command]
pub fn clear_chat(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    if state.runs.running().contains(&bot_id) {
        return Err(BUSY.into());
    }
    // A team chat (the id is the team's).
    if state.store.lock().unwrap().team(&bot_id).is_ok() {
        state.store.lock().unwrap().clear_messages(&bot_id)?;
        events::cleared(&app, &bot_id);
        events::teams_changed(&app);
        return Ok(());
    }
    let pending = {
        let mut store = state.store.lock().unwrap();
        store.clear_messages(&bot_id)?;
        let bot = store.bot(&bot_id)?;
        if bot.editing {
            store.set_setup(&bot_id, SetupState::Done, None)?;
        }
        bot.setup_state == SetupState::Pending
    };
    events::cleared(&app, &bot_id);
    if pending {
        setup::restart(&app, &bot_id)?;
    }
    events::bots_changed(&app);
    Ok(())
}

/// Saves the Settings panel.
#[tauri::command]
pub fn update_bot_config(app: AppHandle, state: State<AppState>, bot_id: String, config: AgentConfig) -> CmdResult<Bot> {
    // e2e builds only: a test can make this save fail (TASK-015). First, so a
    // failed call writes nothing and emits no `kbot://bots`.
    if let Some(e) = crate::e2e_faults::config_save_failure() {
        return Err(e);
    }
    let mut config = config;
    config.workspace_folders = setup::dedupe(config.workspace_folders);
    let clean = |model: Option<String>| model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    config.model = clean(config.model);
    config.codex_model = clean(config.codex_model);
    config.antigravity_model = clean(config.antigravity_model);
    if let Some(feed) = config.schedule.as_mut().and_then(|s| s.gmail.as_mut()) {
        feed.query = feed.query.trim().to_string();
    }
    if let Some(schedule) = &config.schedule {
        schedule.validate()?;
    }
    let (bot, switched_on) = {
        let store = state.store.lock().unwrap();
        let old = store.bot(&bot_id)?;
        if let Some(schedule) = &config.schedule {
            crate::scheduler::check_date(schedule, old.config.schedule.as_ref(), chrono::Local::now())?;
        }
        save_config(&store, &bot_id, &old.config, &config)?;
        if old.config.connectors != config.connectors {
            // A Gmail line is shown again after the switch was off (TASK-023 A4).
            state.gmail_notices.forget(&bot_id);
        }
        (store.bot(&bot_id)?, !old.config.memory && config.memory)
    };
    events::bots_changed(&app);
    if switched_on {
        memory::after_switch_on(&app, &bot_id);
    }
    Ok(bot)
}

/// Stores a changed config and forgets the bot's CLI sessions unless
/// `same_session` says they still fit, so the next message starts a new
/// session (no `--resume`). Saving the same config again changes nothing.
/// The memory watermark is left alone, so turning memory back on still
/// learns what was said while it was off (owner decision, TASK-005).
/// Turning a job's emails on clears when it last searched Gmail, so its
/// first run reads the last 24 hours (TASK-021, decision J1).
fn save_config(store: &Store, bot_id: &str, old: &AgentConfig, config: &AgentConfig) -> Result<(), String> {
    if old != config {
        store.set_config(bot_id, config)?;
        if !same_session(old, config) {
            store.forget_sessions(bot_id)?;
        }
        if feed_turned_on(old, config) {
            store.set_gmail_after(bot_id, None)?;
        }
    }
    Ok(())
}

/// Whether a job's emails go from off (or no job) to on (TASK-021).
fn feed_turned_on(old: &AgentConfig, new: &AgentConfig) -> bool {
    let feed = |c: &AgentConfig| c.schedule.as_ref().is_some_and(|s| s.gmail.is_some());
    !feed(old) && feed(new)
}

/// Whether a bot keeps its CLI sessions after its config changed from `old`
/// to `new`. A resumed session keeps its first system prompt, so the new
/// config only takes effect in a new session. The provider, model and effort
/// are passed on every run, so changing only them keeps the conversation
/// (each provider has its own session). `memory` is not one of them: turning
/// it on or off starts a new session with (or without) the memory block.
/// A job's emails go only into its turn prompts, so they keep it too
/// (TASK-021, decision J5).
fn same_session(old: &AgentConfig, new: &AgentConfig) -> bool {
    let ai = |c: &AgentConfig| AgentConfig {
        provider: None,
        model: None,
        codex_model: None,
        antigravity_model: None,
        effort: None,
        schedule: c.schedule.clone().map(|s| crate::models::Schedule { gmail: None, ..s }),
        ..c.clone()
    };
    ai(old) == ai(new)
}

/// "Edit" in a bot's menu.
#[tauri::command]
pub fn rename_bot(app: AppHandle, state: State<AppState>, bot_id: String, name: String) -> CmdResult<Bot> {
    let name = Bot::clean_name(&name)?;
    let bot = {
        let store = state.store.lock().unwrap();
        if store.bot(&bot_id)?.name != name {
            store.set_name(&bot_id, &name)?;
            // The system prompt names the bot; see `update_bot_config`.
            store.forget_sessions(&bot_id)?;
        }
        store.bot(&bot_id)?
    };
    events::bots_changed(&app);
    Ok(bot)
}

#[tauri::command]
pub fn list_tags(state: State<AppState>) -> Vec<Tag> {
    state.store.lock().unwrap().tags()
}

/// "+ New tag", or Enter in a bot's tag field (with `bot_id`, which also gets the tag).
#[tauri::command]
pub fn create_tag(app: AppHandle, state: State<AppState>, name: String, bot_id: Option<String>) -> CmdResult<Tag> {
    let name = Tag::clean_name(&name)?;
    let (tag, tags) = {
        let store = state.store.lock().unwrap();
        let tag = store.insert_tag(&name)?;
        if let Some(bot_id) = &bot_id {
            store.set_bot_tag(bot_id, &tag.id, true)?;
        }
        (tag, store.tags())
    };
    events::tags_changed(&app, tags);
    if bot_id.is_some() {
        events::bots_changed(&app);
    }
    Ok(tag)
}

#[tauri::command]
pub fn rename_tag(app: AppHandle, state: State<AppState>, tag_id: String, name: String) -> CmdResult<()> {
    let name = Tag::clean_name(&name)?;
    let tags = {
        let store = state.store.lock().unwrap();
        store.rename_tag(&tag_id, &name)?;
        store.tags()
    };
    events::tags_changed(&app, tags);
    Ok(())
}

#[tauri::command]
pub fn set_tag_color(app: AppHandle, state: State<AppState>, tag_id: String, color: String) -> CmdResult<()> {
    let tags = {
        let store = state.store.lock().unwrap();
        store.set_tag_color(&tag_id, &color)?;
        store.tags()
    };
    events::tags_changed(&app, tags);
    Ok(())
}

/// "Delete tag…": takes it off every bot too.
#[tauri::command]
pub fn delete_tag(app: AppHandle, state: State<AppState>, tag_id: String) -> CmdResult<()> {
    let tags = {
        let store = state.store.lock().unwrap();
        store.delete_tag(&tag_id)?;
        store.tags()
    };
    events::tags_changed(&app, tags);
    events::bots_changed(&app);
    Ok(())
}

/// Checks or unchecks a tag for a bot.
#[tauri::command]
pub fn set_bot_tag(app: AppHandle, state: State<AppState>, bot_id: String, tag_id: String, on: bool) -> CmdResult<()> {
    if state.store.lock().unwrap().set_bot_tag(&bot_id, &tag_id, on)? {
        events::bots_changed(&app);
    }
    Ok(())
}

/// "Run now" in Settings.
#[tauri::command]
pub fn run_now(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    let bot = state.store.lock().unwrap().bot(&bot_id)?;
    if bot.config.schedule.is_none() {
        return Err("This bot has no scheduled job.".into());
    }
    let ticket = state.runs.start_job(&app, &bot_id).ok_or(BUSY)?;
    state.store.lock().unwrap().set_last_run_at(&bot_id, chrono::Local::now().timestamp_millis())?;
    // Settings shows the new "Last run" even if the run posts nothing new (review r1 finding 2).
    events::bots_changed(&app);
    agent::spawn(app, ticket, Trigger::Job { manual: true, late: None });
    Ok(())
}

/// Runs a bot's job as the scheduler would (not "Run now"), now. e2e builds
/// only (TASK-021 B7): lets tests check scheduled-run behaviour (the job's
/// time in the header, the silent skip) without waiting for the clock. Same
/// code path as `scheduler::run_due` (`start_job`). Not in `api.ts` /
/// `mockBackend.ts`: test plumbing that never ships.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_run_scheduled(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    let bot = state.store.lock().unwrap().bot(&bot_id)?;
    if bot.config.schedule.is_none() {
        return Err("This bot has no scheduled job.".into());
    }
    match crate::scheduler::start_job(&app, &bot, chrono::Local::now()) {
        true => Ok(()),
        false => Err(BUSY.into()),
    }
}

/// The chat on screen while the window is focused, `None` otherwise. That
/// bot is marked read, and its job results don't mark it unread.
#[tauri::command]
pub fn set_viewing(app: AppHandle, state: State<AppState>, bot_id: Option<String>) -> CmdResult<()> {
    *state.viewing.lock().unwrap() = bot_id.clone();
    if let Some(bot_id) = bot_id {
        let (bot, team) = {
            let store = state.store.lock().unwrap();
            (store.set_unread(&bot_id, false)?, store.set_team_unread(&bot_id, false)?)
        };
        if bot {
            events::bots_changed(&app);
        }
        if team {
            events::teams_changed(&app);
        }
    }
    Ok(())
}

/// Kbot > Settings….
#[tauri::command]
pub fn get_app_settings(state: State<AppState>) -> AppSettings {
    state.store.lock().unwrap().app_settings()
}

/// The tag chip picked under Search, kept across launches; `None` = "All".
#[tauri::command]
pub fn get_sidebar_tag(state: State<AppState>) -> Option<String> {
    state.store.lock().unwrap().sidebar_tag()
}

#[tauri::command]
pub fn set_sidebar_tag(state: State<AppState>, tag_id: Option<String>) -> CmdResult<()> {
    state.store.lock().unwrap().set_sidebar_tag(tag_id.as_deref())?;
    Ok(())
}

/// Saves Kbot > Settings… and tells every window (the provider decides
/// which Connect screen and model field show).
#[tauri::command]
pub fn update_app_settings(app: AppHandle, state: State<AppState>, settings: AppSettings) -> CmdResult<AppSettings> {
    settings.validate()?;
    let default_model = settings.default_model.trim().to_string();
    if default_model.is_empty() {
        return Err("Choose a model".into());
    }
    let clean = |model: Option<String>| model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    let codex_model = clean(settings.codex_model.clone());
    let antigravity_model = clean(settings.antigravity_model.clone());
    let saved = {
        let store = state.store.lock().unwrap();
        store.set_app_settings(&AppSettings { default_model, codex_model, antigravity_model, ..settings })?;
        store.app_settings()
    };
    events::settings_changed(&app, &saved);
    Ok(saved)
}

// Teams

/// A bot made for a team: the orchestrator, or a member added from the
/// team. It skips onboarding; its description is what it does in the team.
/// Like a new bot, it has web search and the user's own CLI setup on.
fn team_bot(name: &str, image: BotImage, description: &str, instructions: &str) -> CmdResult<Bot> {
    Ok(Bot {
        id: uuid::Uuid::new_v4().to_string(),
        name: Bot::clean_name(name)?,
        avatar: Avatar::Image { image },
        pinned: false,
        updated_at: chrono::Utc::now().timestamp_millis(),
        preview: String::new(),
        setup_state: SetupState::Skipped,
        config: AgentConfig {
            description: description.trim().to_string(),
            instructions: instructions.trim().to_string(),
            ..AgentConfig::for_new_bot()
        },
        last_run_at: None,
        editing: false,
        unread: false,
        tags: Vec::new(),
        team_id: None,
        team_role: String::new(),
    })
}

/// Takes `bot_id` out of its team, if any, and out of that team's flow. An
/// orchestrator can't leave, and nobody leaves a team that's working.
fn leave_team(store: &Store, state: &AppState, bot_id: &str) -> CmdResult<()> {
    let Some(team_id) = store.bot(bot_id)?.team_id else { return Ok(()) };
    let team = store.team(&team_id)?;
    if team.lead_id == bot_id {
        return Err(format!("This bot is {}'s orchestrator. Make another member the orchestrator first.", team.name));
    }
    if state.teams.is_live(&team_id) {
        return Err(teams::BUSY.into());
    }
    let members: Vec<String> = team.members.into_iter().filter(|m| m != bot_id).collect();
    store.set_team_flow(&team_id, team.mode, &team.flow.normalized(&members))?;
    store.set_bot_team(bot_id, None)
}

/// Puts `bot_id` in `team_id` (moving it from another team).
fn join_team(store: &Store, state: &AppState, team_id: &str, bot_id: &str, role: Option<&str>) -> CmdResult<()> {
    if store.bot(bot_id)?.team_id.as_deref() != Some(team_id) {
        leave_team(store, state, bot_id)?;
        store.set_bot_team(bot_id, Some(team_id))?;
    }
    if let Some(role) = role {
        store.set_team_role(bot_id, role.trim())?;
    }
    Ok(())
}

fn team_of(store: &Store, team_id: &str) -> CmdResult<Team> {
    store.team(team_id)
}

/// Emits bots and teams and returns the team as the UI shows it.
fn team_changed(app: &AppHandle, team_id: &str) -> CmdResult<Team> {
    events::bots_changed(app);
    events::teams_changed(app);
    teams::list(app).into_iter().find(|t| t.id == team_id).ok_or_else(|| format!("unknown team {team_id}"))
}

#[tauri::command]
pub fn list_teams(app: AppHandle) -> Vec<Team> {
    teams::list(&app)
}

/// A member in the "Create team" wizard: an existing bot, or a new agent.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewMember {
    /// What the wizard's flow nodes call it (`FlowNode::member_id`).
    pub key: String,
    #[serde(default)]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub image: Option<BotImage>,
    #[serde(default)]
    pub role: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTeam {
    pub name: String,
    pub purpose: String,
    pub color: String,
    pub lead_name: String,
    pub lead_image: BotImage,
    pub instructions: String,
    pub mode: TeamMode,
    pub members: Vec<NewMember>,
    /// Members are named by `NewMember::key` here.
    #[serde(default)]
    pub flow: Flow,
}

/// "Create team" at the end of the wizard.
#[tauri::command]
pub fn create_team(app: AppHandle, state: State<AppState>, team: NewTeam) -> CmdResult<Team> {
    let name = Team::clean_name(&team.name)?;
    Tag::check_color(&team.color)?;
    let lead = team_bot(&team.lead_name, team.lead_image, &team.purpose, &team.instructions)?;
    let team_id = uuid::Uuid::new_v4().to_string();
    {
        let mut store = state.store.lock().unwrap();
        // Check the existing bots before changing anything.
        for member in &team.members {
            if let Some(bot_id) = &member.bot_id {
                let bot = store.bot(bot_id)?;
                if let Some(other) = bot.team_id.as_deref().map(|t| store.team(t)).transpose()? {
                    if other.lead_id == bot.id {
                        return Err(format!("{} is {}'s orchestrator and can't move.", bot.name, other.name));
                    }
                    if state.teams.is_live(&other.id) {
                        return Err(format!("{} is working in {}. Wait for it to finish.", bot.name, other.name));
                    }
                }
            } else {
                Bot::clean_name(&member.name)?;
            }
        }
        store.insert_bot(lead.clone())?;
        store.insert_team(&Team {
            id: team_id.clone(),
            name,
            purpose: team.purpose.trim().to_string(),
            color: team.color.clone(),
            lead_id: lead.id.clone(),
            mode: team.mode,
            flow: Flow::default(),
            collapsed: false,
            updated_at: chrono::Utc::now().timestamp_millis(),
            preview: String::new(),
            unread: false,
            members: Vec::new(),
            activity: None,
        })?;
        let mut ids: HashMap<String, String> = HashMap::new();
        for member in &team.members {
            let bot_id = match &member.bot_id {
                Some(bot_id) => {
                    let role = Some(member.role.as_str()).filter(|r| !r.trim().is_empty());
                    join_team(&store, &state, &team_id, bot_id, role)?;
                    bot_id.clone()
                }
                None => {
                    let image = member.image.unwrap_or(BotImage::Bot01);
                    let bot = team_bot(&member.name, image, &member.role, "")?;
                    store.insert_bot(bot.clone())?;
                    join_team(&store, &state, &team_id, &bot.id, Some(&member.role))?;
                    bot.id
                }
            };
            ids.insert(member.key.clone(), bot_id);
        }
        let mut flow = team.flow;
        for node in &mut flow.nodes {
            node.member_id = ids.get(&node.member_id).cloned().unwrap_or_default();
        }
        let members: Vec<String> = ids.into_values().collect();
        store.set_team_flow(&team_id, team.mode, &flow.normalized(&members))?;
    }
    team_changed(&app, &team_id)
}

/// "Team settings": the Team Info and Flow tabs. The orchestrator's name
/// and instructions are its own bot's (`rename_bot`, `update_bot_config`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamInfo {
    pub name: String,
    pub purpose: String,
    pub color: String,
    pub mode: TeamMode,
    pub flow: Flow,
}

#[tauri::command]
pub fn update_team(app: AppHandle, state: State<AppState>, team_id: String, info: TeamInfo) -> CmdResult<Team> {
    let name = Team::clean_name(&info.name)?;
    Tag::check_color(&info.color)?;
    {
        let store = state.store.lock().unwrap();
        let team = team_of(&store, &team_id)?;
        let flow = info.flow.normalized(&team.members);
        store.set_team_info(&Team { name, purpose: info.purpose.trim().to_string(), color: info.color, mode: info.mode, flow, ..team })?;
    }
    team_changed(&app, &team_id)
}

/// The team row's chevron in the sidebar.
#[tauri::command]
pub fn set_team_collapsed(app: AppHandle, state: State<AppState>, team_id: String, collapsed: bool) -> CmdResult<()> {
    state.store.lock().unwrap().set_team_collapsed(&team_id, collapsed)?;
    events::teams_changed(&app);
    Ok(())
}

/// "Add existing bot" and "Move to team ›".
#[tauri::command]
pub fn add_team_member(
    app: AppHandle,
    state: State<AppState>,
    team_id: String,
    bot_id: String,
    role: Option<String>,
) -> CmdResult<Team> {
    {
        let store = state.store.lock().unwrap();
        team_of(&store, &team_id)?;
        join_team(&store, &state, &team_id, &bot_id, role.as_deref())?;
    }
    team_changed(&app, &team_id)
}

/// "Create new agent" in a team: a new bot that joins it as a member.
#[tauri::command]
pub fn create_team_member(
    app: AppHandle,
    state: State<AppState>,
    team_id: String,
    name: String,
    image: BotImage,
    role: String,
) -> CmdResult<Bot> {
    let bot = team_bot(&name, image, &role, "")?;
    let bot = {
        let mut store = state.store.lock().unwrap();
        team_of(&store, &team_id)?;
        store.insert_bot(bot.clone())?;
        join_team(&store, &state, &team_id, &bot.id, Some(&role))?;
        store.bot(&bot.id)?
    };
    team_changed(&app, &team_id)?;
    Ok(bot)
}

/// "Role in the team".
#[tauri::command]
pub fn set_member_role(app: AppHandle, state: State<AppState>, bot_id: String, role: String) -> CmdResult<()> {
    state.store.lock().unwrap().set_team_role(&bot_id, role.trim())?;
    events::bots_changed(&app);
    Ok(())
}

/// "Remove from team": the bot stays, as a bot of its own.
#[tauri::command]
pub fn remove_team_member(app: AppHandle, state: State<AppState>, team_id: String, bot_id: String) -> CmdResult<Team> {
    {
        let store = state.store.lock().unwrap();
        if store.bot(&bot_id)?.team_id.as_deref() != Some(team_id.as_str()) {
            return Err("This bot isn't in the team.".into());
        }
        leave_team(&store, &state, &bot_id)?;
    }
    team_changed(&app, &team_id)
}

/// "Make orchestrator": the member leads the team; the old orchestrator
/// stays on as a member.
#[tauri::command]
pub fn make_lead(app: AppHandle, state: State<AppState>, team_id: String, bot_id: String) -> CmdResult<Team> {
    if state.teams.is_live(&team_id) {
        return Err(teams::BUSY.into());
    }
    {
        let store = state.store.lock().unwrap();
        let team = team_of(&store, &team_id)?;
        if !team.members.contains(&bot_id) {
            return Err("Only a member of the team can be its orchestrator.".into());
        }
        let members: Vec<String> =
            team.members.iter().filter(|m| **m != bot_id).cloned().chain([team.lead_id.clone()]).collect();
        store.set_team_lead(&team_id, &bot_id)?;
        store.set_team_flow(&team_id, team.mode, &team.flow.normalized(&members))?;
    }
    team_changed(&app, &team_id)
}

/// "Disband team": every bot becomes a bot of its own again, and the team
/// chat moves to the orchestrator's chat.
#[tauri::command]
pub fn disband_team(app: AppHandle, state: State<AppState>, team_id: String) -> CmdResult<()> {
    if state.teams.is_live(&team_id) || state.runs.running().contains(&team_id) {
        return Err(teams::BUSY.into());
    }
    let team = {
        let mut store = state.store.lock().unwrap();
        let team = team_of(&store, &team_id)?;
        store.delete_team(&team_id, &team.lead_id)?;
        team
    };
    agent::post(&app, &team.lead_id, MessageBody::System { text: format!("{} was disbanded. Its chat is above.", team.name) });
    events::cleared(&app, &team_id);
    events::bots_changed(&app);
    events::teams_changed(&app);
    Ok(())
}

/// A message in a team chat: a request for the orchestrator, or with
/// `member_id` (an @mention) a question for one member.
#[tauri::command]
pub fn send_team_message(
    app: AppHandle,
    state: State<AppState>,
    team_id: String,
    text: String,
    member_id: Option<String>,
) -> CmdResult<Message> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("Message is empty".into());
    }
    let team = state.store.lock().unwrap().team(&team_id)?;
    let push = |chat: &str, text: String| -> CmdResult<Message> {
        let message = state.store.lock().unwrap().push_message(chat, Message::new(MessageBody::User { text }))?;
        events::message_only(&app, chat, message.clone());
        Ok(message)
    };
    let Some(member_id) = member_id else {
        // Claim the team before saving the message, so a refused send leaves no trace.
        let ticket = state.runs.start(&app, &team_id).ok_or(teams::BUSY)?;
        let message = push(&team_id, text.clone())?;
        events::teams_changed(&app);
        teams::spawn(app.clone(), ticket, text);
        return Ok(message);
    };
    if !team.members.contains(&member_id) {
        return Err("That bot isn't a member of this team.".into());
    }
    let member = state.store.lock().unwrap().bot(&member_id)?;
    let ask = teams::strip_mention(&text, &member.name);
    if state.teams.working(&team_id, &member_id) {
        let message = push(&team_id, text)?;
        push(&member_id, ask.clone())?;
        events::bots_changed(&app);
        state.teams.send(&team_id, Signal::StepIn { member_id, text: ask });
        teams::post(&app, &team_id, MessageBody::System { text: format!("{} will use this in its current task", member.name) });
        return Ok(message);
    }
    let member_ticket = state
        .runs
        .start(&app, &member_id)
        .ok_or_else(|| format!("{} is busy. Wait for it to finish, or stop it.", member.name))?;
    let team_ticket = state.runs.start(&app, &team_id);
    let message = push(&team_id, text)?;
    push(&member_id, ask.clone())?;
    events::bots_changed(&app);
    events::teams_changed(&app);
    teams::spawn_direct(app.clone(), team_id, member_ticket, team_ticket, ask);
    Ok(message)
}

const NOT_RUNNING: &str = "The team isn't working on anything right now.";

/// "Pause team" / "Resume" on the Plan card.
#[tauri::command]
pub fn pause_team(state: State<AppState>, team_id: String, paused: bool) -> CmdResult<()> {
    state.teams.send(&team_id, Signal::Pause(paused)).then_some(()).ok_or(NOT_RUNNING.into())
}

/// "Edit plan" on the Plan card.
#[tauri::command]
pub fn edit_team_plan(state: State<AppState>, team_id: String, edits: Vec<PlanEdit>) -> CmdResult<()> {
    state.teams.send(&team_id, Signal::Edit(edits)).then_some(()).ok_or(NOT_RUNNING.into())
}

/// Retry, Skip or Stop on a task that failed.
#[tauri::command]
pub fn answer_team_task(state: State<AppState>, team_id: String, task_id: String, action: TaskAction) -> CmdResult<()> {
    state.teams.send(&team_id, Signal::Answer { task_id, action }).then_some(()).ok_or(NOT_RUNNING.into())
}


// Sharing (see `sharing`)

fn app_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn write_export(path: &str, file: &sharing::KbotFile) -> CmdResult<()> {
    std::fs::write(path, file.to_json()).map_err(|e| format!("Couldn't save {path}: {e}"))
}

/// "Export…" in a bot's menu: writes the bot to `path` (from the save dialog).
#[tauri::command]
pub fn export_bot(app: AppHandle, state: State<AppState>, bot_id: String, path: String) -> CmdResult<()> {
    let file = {
        let store = state.store.lock().unwrap();
        sharing::export_bot(&store.bot(&bot_id)?, &store.tags(), &app_version(&app))
    };
    write_export(&path, &file)
}

/// "Export team…" in a team's menu: the orchestrator, members, roles and flow.
#[tauri::command]
pub fn export_team(app: AppHandle, state: State<AppState>, team_id: String, path: String) -> CmdResult<()> {
    let file = {
        let store = state.store.lock().unwrap();
        let team = store.team(&team_id)?;
        sharing::export_team(&team, &store.team_bots(&team_id), &store.tags(), &app_version(&app))?
    };
    write_export(&path, &file)
}

/// Biggest file "Import…" reads; real ones are a few KB.
const MAX_IMPORT_BYTES: u64 = 5 * 1024 * 1024;

/// "Import…": reads the picked file for the dialog that shows what's in it.
#[tauri::command]
pub fn read_import(path: String) -> CmdResult<sharing::ImportPreview> {
    let size = std::fs::metadata(&path).map_err(|e| format!("Couldn't open {path}: {e}"))?.len();
    if size > MAX_IMPORT_BYTES {
        return Err("This file is too big to be a Kbot agent or team.".into());
    }
    let text = std::fs::read_to_string(&path).map_err(|_| "This isn't a Kbot agent or team file.".to_string())?;
    Ok(sharing::KbotFile::parse(&text)?.preview(sharing::is_dir))
}

/// "Import" in that dialog: makes the file's bots and team.
#[tauri::command]
pub fn import_kbot(app: AppHandle, state: State<AppState>, file: sharing::KbotFile) -> CmdResult<sharing::Imported> {
    let (imported, tags, pending) = {
        let mut store = state.store.lock().unwrap();
        let imported = sharing::import(&mut store, &file, sharing::is_dir)?;
        let pending = imported.team_id.is_none() && store.bot(&imported.id)?.setup_state == SetupState::Pending;
        (imported, store.tags(), pending)
    };
    events::tags_changed(&app, tags);
    events::bots_changed(&app);
    if imported.team_id.is_some() {
        events::teams_changed(&app);
    }
    // Exported before its setup was done: it starts onboarding, like a new bot.
    if pending {
        setup::ensure(&app, &imported.id)?;
    }
    Ok(imported)
}

// Memory (TASK-003). Editing memory never waits for a reply (it doesn't take
// the bot's `Runs` ticket). `kbot://memory` is emitted only when the memory
// version changed, so reads, refused calls and no-ops emit nothing.

/// A bot's memory: summary and active facts, plus `error` while automatic
/// updates are stopped after 3 failures (TASK-005).
#[tauri::command]
pub fn bot_memory(state: State<AppState>, bot_id: String) -> CmdResult<Memory> {
    let memory = state.store.lock().unwrap().memory(&bot_id)?;
    Ok(Memory { error: state.memory.stopped(&bot_id), ..memory })
}

/// Folds every pending message into memory now and waits (at most 60 s):
/// "Update now" and before Clear History (TASK-006). `Ok` without a call
/// when memory is off, the bot is being set up or nothing is pending.
#[tauri::command]
pub async fn flush_memory(app: AppHandle, bot_id: String) -> CmdResult<()> {
    memory::flush(&app, &bot_id, memory::FLUSH_TIMEOUT, memory::Why::Flush).await
}

/// Adds a fact the user typed.
#[tauri::command]
pub fn add_memory_item(
    app: AppHandle,
    state: State<AppState>,
    bot_id: String,
    kind: MemoryKind,
    text: String,
    pinned: Option<bool>,
) -> CmdResult<MemoryItem> {
    let item = state.store.lock().unwrap().add_memory_item(&bot_id, kind, &text, pinned.unwrap_or(false))?;
    events::memory_changed(&app, &bot_id);
    Ok(item)
}

/// Changes a fact's text, kind and/or pin; returns memory after the change
/// (TASK-011), so the tab knows the new version without waiting for the
/// `kbot://memory` reload.
#[tauri::command]
pub fn update_memory_item(
    app: AppHandle,
    state: State<AppState>,
    bot_id: String,
    item_id: String,
    patch: MemoryItemPatch,
    expected_version: Option<i64>,
) -> CmdResult<Memory> {
    let (memory, changed) = update_item_read(&mut state.store.lock().unwrap(), &bot_id, &item_id, &patch, expected_version)?;
    if changed {
        events::memory_changed(&app, &bot_id);
    }
    Ok(Memory { error: state.memory.stopped(&bot_id), ..memory })
}

/// `update_memory_item`'s write and read under one lock: memory after it,
/// and whether the version moved (a no-op patch doesn't move it).
fn update_item_read(
    store: &mut Store,
    bot_id: &str,
    item_id: &str,
    patch: &MemoryItemPatch,
    expected: Option<i64>,
) -> Result<(Memory, bool), String> {
    let before = store.memory(bot_id)?.version;
    store.update_memory_item(bot_id, item_id, patch, expected)?;
    let after = store.memory(bot_id)?;
    let changed = after.version != before;
    Ok((after, changed))
}

/// Removes a fact from memory (archived for undo); returns memory after it
/// (TASK-011).
#[tauri::command]
pub fn delete_memory_item(app: AppHandle, state: State<AppState>, bot_id: String, item_id: String) -> CmdResult<Memory> {
    let memory = delete_item_read(&mut state.store.lock().unwrap(), &bot_id, &item_id)?;
    events::memory_changed(&app, &bot_id);
    Ok(Memory { error: state.memory.stopped(&bot_id), ..memory })
}

/// `delete_memory_item`'s write and read under one lock.
fn delete_item_read(store: &mut Store, bot_id: &str, item_id: &str) -> Result<Memory, String> {
    store.delete_memory_item(bot_id, item_id)?;
    store.memory(bot_id)
}

/// Replaces the summary (`""` clears it).
#[tauri::command]
pub fn set_memory_summary(
    app: AppHandle,
    state: State<AppState>,
    bot_id: String,
    summary: String,
    expected_version: Option<i64>,
) -> CmdResult<Memory> {
    let (memory, before) = {
        let mut store = state.store.lock().unwrap();
        let before = store.memory(&bot_id)?.version;
        (store.set_memory_summary(&bot_id, &summary, expected_version)?, before)
    };
    if memory.version != before {
        events::memory_changed(&app, &bot_id);
    }
    // TASK-011: `error` as `bot_memory` has it, so the tab's paused line
    // doesn't blink off when it applies this result.
    Ok(Memory { error: state.memory.stopped(&bot_id), ..memory })
}

/// Undo (TASK-006): memory as it was before the latest change, one step
/// further back on each call.
#[tauri::command]
pub fn undo_memory(app: AppHandle, state: State<AppState>, bot_id: String, expected_version: Option<i64>) -> CmdResult<Memory> {
    let memory = state.store.lock().unwrap().undo_memory(&bot_id, expected_version)?;
    events::memory_changed(&app, &bot_id);
    Ok(Memory { error: state.memory.stopped(&bot_id), ..memory })
}

/// `/remember <text>` (TASK-006): adds a `user` fact and posts the system
/// note "Remembered: {text}" (the stored text). Never waits for a reply.
#[tauri::command]
pub fn remember(app: AppHandle, state: State<AppState>, bot_id: String, text: String) -> CmdResult<MemoryItem> {
    let item = memory::remember_with(&mut state.store.lock().unwrap(), &bot_id, &text)?;
    events::memory_changed(&app, &bot_id);
    agent::post(&app, &bot_id, MessageBody::System { text: memory::remembered(&item.text) });
    Ok(item)
}

/// Empties the memory (summary and all facts).
#[tauri::command]
pub fn forget_memory(app: AppHandle, state: State<AppState>, bot_id: String) -> CmdResult<()> {
    state.store.lock().unwrap().forget_memory(&bot_id)?;
    events::memory_changed(&app, &bot_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_bots_get_web_and_tools() {
        let bot = new_bot(" Brief Bot ", BotImage::Bot01).unwrap();
        assert_eq!(bot.config, AgentConfig::for_new_bot());
        assert_eq!(bot.setup_state, SetupState::Pending);
        assert_eq!(bot.name, "Brief Bot");
    }

    #[test]
    fn team_bots_get_web_and_tools() {
        let bot = team_bot("Lead", BotImage::Bot01, " Plans ", " Be brief ").unwrap();
        assert_eq!(
            bot.config,
            AgentConfig { description: "Plans".into(), instructions: "Be brief".into(), ..AgentConfig::for_new_bot() }
        );
        assert_eq!(bot.setup_state, SetupState::Skipped);
    }

    #[test]
    fn memory_switch_is_not_an_ai_field() {
        let old = AgentConfig::for_new_bot();
        assert!(same_session(&old, &old.clone()));
        assert!(!same_session(&old, &AgentConfig { memory: false, ..old.clone() }));
        // TC-003-30 row 2: false → true too.
        let off = AgentConfig { memory: false, ..old.clone() };
        assert!(!same_session(&off, &AgentConfig { memory: true, ..off.clone() }));
        assert!(same_session(&off, &off.clone()));
        assert!(same_session(&old, &AgentConfig { model: Some("claude-opus-5-5".into()), ..old.clone() }));
        assert!(same_session(&old, &AgentConfig { effort: Some(crate::models::Effort::High), ..old.clone() }));
        assert!(same_session(&old, &AgentConfig { provider: Some(crate::models::Provider::Codex), ..old.clone() }));
        assert!(!same_session(&old, &AgentConfig { instructions: "New".into(), ..old.clone() }));
    }

    /// TC-003-30: the memory switch alone (either way) drops the CLI
    /// sessions, so the next message runs without `--resume` (`agent.rs`
    /// resumes only a stored session id); saving the same config keeps them.
    /// Other config fields and the chat stay as they were.
    #[test]
    fn tc_003_30_memory_switch_drops_sessions_either_way() {
        use crate::models::{Message, MessageBody, Provider};
        let mut store = Store::open_in_memory().unwrap();
        let bot = Bot { config: AgentConfig { instructions: "Be brief".into(), ..AgentConfig::for_new_bot() }, ..new_bot("Mem", BotImage::Bot01).unwrap() };
        store.insert_bot(bot.clone()).unwrap();
        let id = bot.id.as_str();
        store.push_message(id, Message::new(MessageBody::User { text: "hello".into() })).unwrap();
        store.push_message(id, Message::new(MessageBody::agent("hi"))).unwrap();
        let session = |store: &Store| store.session_id(id, Provider::Claude).unwrap();
        let start = |store: &Store, sid: &str| {
            store.set_session_id(id, Provider::Claude, Some(sid)).unwrap();
            store.set_session_id(id, Provider::Codex, Some(sid)).unwrap();
        };
        let save = |store: &Store, config: &AgentConfig| {
            let old = store.bot(id).unwrap().config;
            save_config(store, id, &old, config).unwrap();
        };
        let on = store.bot(id).unwrap().config;
        assert!(on.memory);
        let off = AgentConfig { memory: false, ..on.clone() };

        for (from, to, kept) in [(&on, &off, false), (&off, &off, true), (&off, &on, false), (&on, &on, true)] {
            assert_eq!(&store.bot(id).unwrap().config, from);
            start(&store, "s1");
            save(&store, to);
            let want = kept.then(|| "s1".to_string());
            assert_eq!(session(&store), want, "memory {} -> {}", from.memory, to.memory);
            assert_eq!(store.session_id(id, Provider::Codex).unwrap(), want);
            // Only the switch differs; the chat is untouched.
            assert_eq!(store.bot(id).unwrap().config, *to);
            assert_eq!(store.bot(id).unwrap().config.instructions, "Be brief");
            assert_eq!(store.messages(id).len(), 2);
        }
    }

    /// TASK-023 U11 (AC-6): changing the Gmail switch (either way) starts a
    /// new CLI conversation; saving it unchanged keeps it.
    #[test]
    fn gmail_switch_drops_sessions_either_way() {
        use crate::models::{BotConnectors, Provider};
        let off = AgentConfig::for_new_bot();
        let on = AgentConfig { connectors: BotConnectors { gmail: true }, ..off.clone() };
        assert!(!same_session(&off, &on));
        assert!(!same_session(&on, &off));
        assert!(same_session(&on, &on.clone()));
        assert!(same_session(&off, &off.clone()));

        let mut store = Store::open_in_memory().unwrap();
        let bot = new_bot("Mail", BotImage::Bot01).unwrap();
        store.insert_bot(bot.clone()).unwrap();
        let id = bot.id.as_str();
        for (from, to, kept) in [(&off, &on, false), (&on, &on, true), (&on, &off, false), (&off, &off, true)] {
            store.set_session_id(id, Provider::Claude, Some("s1")).unwrap();
            store.set_session_id(id, Provider::Codex, Some("t1")).unwrap();
            let old = store.bot(id).unwrap().config;
            assert_eq!(&old, from);
            save_config(&store, id, &old, to).unwrap();
            assert_eq!(store.session_id(id, Provider::Claude).unwrap(), kept.then(|| "s1".to_string()), "{from:?} -> {to:?}");
            assert_eq!(store.session_id(id, Provider::Codex).unwrap(), kept.then(|| "t1".to_string()));
            assert_eq!(store.bot(id).unwrap().config.connectors.gmail, to.connectors.gmail);
        }
    }

    /// Owner decision (plan Q1, TASK-005): turning memory back on doesn't skip
    /// what was said while it was off; those messages stay pending.
    #[test]
    fn memory_off_to_on_keeps_the_off_period_pending() {
        use crate::models::{Message, MessageBody};
        let mut store = Store::open_in_memory().unwrap();
        let bot = new_bot("Mem", BotImage::Bot01).unwrap();
        store.insert_bot(bot.clone()).unwrap();
        let id = bot.id.as_str();
        store.set_setup(id, SetupState::Done, None).unwrap();
        let say = |store: &mut Store, at: i64, text: &str| {
            store.push_message(id, Message { created_at: at, ..Message::new(MessageBody::User { text: text.into() }) }).unwrap();
            store.push_message(id, Message { created_at: at + 1, ..Message::new(MessageBody::agent("ok")) }).unwrap();
        };
        say(&mut store, 100, "before");
        let v = store.memory(id).unwrap().version;
        let ops = crate::models::MemoryOps { watermark_at: Some(101), ..Default::default() };
        store.apply_memory_ops(id, v, &ops, crate::models::RevisionReason::Auto).unwrap();
        let on = store.bot(id).unwrap().config;
        let off = AgentConfig { memory: false, ..on.clone() };
        save_config(&store, id, &on, &off).unwrap();
        say(&mut store, 200, "while off");
        save_config(&store, id, &off, &on).unwrap();
        let m = store.memory(id).unwrap();
        assert_eq!((m.watermark_at, m.version), (Some(101), v), "the watermark didn't move");
        let pending: Vec<_> = store.pending_messages(id).unwrap().into_iter().map(|m| m.created_at).collect();
        assert_eq!(pending, [200, 201], "the off period is still to learn");
    }

    /// TASK-021 U12: changing only a job's emails keeps the CLI sessions.
    #[test]
    fn same_session_ignores_feed() {
        use crate::models::{GmailFeed, Schedule};
        let old = AgentConfig { schedule: Some(Schedule { task: "Brief me".into(), ..Schedule::default() }), ..AgentConfig::for_new_bot() };
        let with =
            |gmail: Option<GmailFeed>| AgentConfig { schedule: Some(Schedule { gmail, ..old.schedule.clone().unwrap() }), ..old.clone() };
        let unread = GmailFeed::default();
        let custom = GmailFeed { query: "from:a".into(), since_last_run: false, max: 10 };
        assert!(same_session(&old, &with(Some(unread.clone()))), "off -> on");
        assert!(same_session(&with(Some(unread.clone())), &with(Some(custom.clone()))), "changed");
        assert!(same_session(&with(Some(custom)), &old), "on -> off");
        // Other schedule fields and the instructions still start a new session.
        let feed = with(Some(unread));
        let later = AgentConfig { schedule: Some(Schedule { time: "09:00".into(), ..feed.schedule.clone().unwrap() }), ..feed.clone() };
        assert!(!same_session(&feed, &later));
        assert!(!same_session(&feed, &AgentConfig { instructions: "New".into(), ..feed.clone() }));
        assert!(!same_session(&old, &AgentConfig { schedule: None, ..old.clone() }));

        // Through `save_config`: the session survives a feed-only change.
        let mut store = Store::open_in_memory().unwrap();
        let bot = Bot { config: old.clone(), ..new_bot("Feed", BotImage::Bot01).unwrap() };
        store.insert_bot(bot.clone()).unwrap();
        store.set_session_id(&bot.id, crate::models::Provider::Claude, Some("s1")).unwrap();
        save_config(&store, &bot.id, &old, &feed).unwrap();
        assert_eq!(store.session_id(&bot.id, crate::models::Provider::Claude).unwrap().as_deref(), Some("s1"));
        assert_eq!(store.bot(&bot.id).unwrap().config, feed);
    }

    /// TASK-021 U13: turning emails on clears when the job last searched,
    /// so its first run reads the last 24 hours; other changes keep it.
    #[test]
    fn feed_turned_on_clears_watermark() {
        use crate::models::{GmailFeed, Schedule};
        let off = AgentConfig { schedule: Some(Schedule::default()), ..AgentConfig::for_new_bot() };
        let on = |query: &str| AgentConfig {
            schedule: Some(Schedule { gmail: Some(GmailFeed { query: query.into(), ..GmailFeed::default() }), ..Schedule::default() }),
            ..off.clone()
        };
        assert!(feed_turned_on(&off, &on("is:unread")));
        assert!(feed_turned_on(&AgentConfig::for_new_bot(), &on("is:unread")), "no job -> a job with emails");
        assert!(!feed_turned_on(&on("is:unread"), &on("from:a")), "on -> on");
        assert!(!feed_turned_on(&on("is:unread"), &off), "on -> off");
        assert!(!feed_turned_on(&off, &off));

        let mut store = Store::open_in_memory().unwrap();
        let bot = Bot { config: off.clone(), ..new_bot("Feed", BotImage::Bot01).unwrap() };
        store.insert_bot(bot.clone()).unwrap();
        let id = bot.id.as_str();
        store.set_gmail_after(id, Some(42)).unwrap();
        save_config(&store, id, &off, &on("is:unread")).unwrap();
        assert_eq!(store.gmail_after(id), Ok(None), "off -> on clears");
        store.set_gmail_after(id, Some(42)).unwrap();
        save_config(&store, id, &on("is:unread"), &on("from:a")).unwrap();
        assert_eq!(store.gmail_after(id), Ok(Some(42)), "on -> on keeps");
        save_config(&store, id, &on("from:a"), &off).unwrap();
        assert_eq!(store.gmail_after(id), Ok(Some(42)), "on -> off keeps (harmless)");
    }

    #[test]
    fn new_bots_have_memory_on() {
        assert!(new_bot("A", BotImage::Bot01).unwrap().config.memory);
        assert!(team_bot("Lead", BotImage::Bot01, "", "").unwrap().config.memory);
    }

    /// TASK-011: a store with one bot holding two facts; returns the bot id and fact ids.
    fn memory_store() -> (Store, String, String, String) {
        let mut store = Store::open_in_memory().unwrap();
        let bot = new_bot("Mem", BotImage::Bot01).unwrap();
        store.insert_bot(bot.clone()).unwrap();
        let a = store.add_memory_item(&bot.id, MemoryKind::Fact, "Team lead is An.", false).unwrap();
        let b = store.add_memory_item(&bot.id, MemoryKind::Fact, "Use Postgres.", false).unwrap();
        (store, bot.id, a.id, b.id)
    }

    fn text(text: &str) -> MemoryItemPatch {
        MemoryItemPatch { text: Some(text.into()), ..Default::default() }
    }

    fn fact<'a>(m: &'a Memory, id: &str) -> &'a MemoryItem {
        m.items.iter().find(|i| i.id == id).expect("fact listed")
    }

    /// TASK-011 B.5: an update returns memory after it, one version on.
    #[test]
    fn update_returns_memory_after_the_change() {
        let (mut store, bot, a, _) = memory_store();
        let v = store.memory(&bot).unwrap().version;
        let (m, changed) = update_item_read(&mut store, &bot, &a, &text("Team lead is Binh."), Some(v)).unwrap();
        assert!(changed);
        assert_eq!(m.version, v + 1);
        assert_eq!(fact(&m, &a).text, "Team lead is Binh.");
        assert_eq!(fact(&m, &a).source, crate::models::MemorySource::User);
        assert_eq!(m.version, store.memory(&bot).unwrap().version, "what the store has now");
    }

    /// A patch equal to the fact changes nothing: same version, no event.
    #[test]
    fn noop_update_keeps_the_version() {
        let (mut store, bot, a, _) = memory_store();
        let v = store.memory(&bot).unwrap().version;
        let (m, changed) = update_item_read(&mut store, &bot, &a, &text("Team lead is An."), Some(v)).unwrap();
        assert!(!changed);
        assert_eq!(m.version, v);
    }

    /// A stale version is still refused (AC-2 at the backend level).
    #[test]
    fn stale_update_is_refused() {
        let (mut store, bot, a, _) = memory_store();
        let v = store.memory(&bot).unwrap().version;
        store.set_memory_summary(&bot, "Changed in the background", None).unwrap();
        let err = update_item_read(&mut store, &bot, &a, &text("Team lead is Binh."), Some(v)).unwrap_err();
        assert_eq!(err, memory::MEMORY_CHANGED);
        let m = store.memory(&bot).unwrap();
        assert_eq!(m.version, v + 1, "only the background change");
        assert_eq!(fact(&m, &a).text, "Team lead is An.");
    }

    /// AC-1 at the backend level: two edits in a row, each passing the
    /// version the previous one returned, both save.
    #[test]
    fn two_edits_in_a_row_with_returned_versions() {
        let (mut store, bot, a, b) = memory_store();
        let v = store.memory(&bot).unwrap().version;
        let (m1, _) = update_item_read(&mut store, &bot, &a, &text("Team lead is Binh."), Some(v)).unwrap();
        let (m2, _) = update_item_read(&mut store, &bot, &b, &text("Use MySQL."), Some(m1.version)).unwrap();
        assert_eq!(m2.version, v + 2);
        assert_eq!(fact(&m2, &a).text, "Team lead is Binh.");
        assert_eq!(fact(&m2, &b).text, "Use MySQL.");
    }

    /// Delete returns memory without the fact, one version on.
    #[test]
    fn delete_returns_memory_after_it() {
        let (mut store, bot, a, b) = memory_store();
        let v = store.memory(&bot).unwrap().version;
        let m = delete_item_read(&mut store, &bot, &a).unwrap();
        assert_eq!(m.version, v + 1);
        assert!(m.items.iter().all(|i| i.id != a));
        assert!(m.items.iter().any(|i| i.id == b));
        assert!(m.can_undo);
        let (m2, _) = update_item_read(&mut store, &bot, &b, &text("Use MySQL."), Some(m.version)).unwrap();
        assert_eq!(m2.version, v + 2, "an edit right after the delete saves");
    }

    /// AC-3 at the backend level: Undo with the version the edit returned.
    #[test]
    fn undo_right_after_an_edit() {
        let (mut store, bot, a, _) = memory_store();
        let v = store.memory(&bot).unwrap().version;
        let (m, _) = update_item_read(&mut store, &bot, &a, &text("Team lead is Binh."), Some(v)).unwrap();
        let undone = store.undo_memory(&bot, Some(m.version)).unwrap();
        assert_eq!(fact(&undone, &a).text, "Team lead is An.");
        assert!(store.undo_memory(&bot, Some(v)).is_err(), "the pre-edit version is stale");
    }

    /// TASK-024 U7: Kbot's Gmail cards go to the waiting tool call; Claude
    /// Code's still go to its stdin.
    #[tokio::test]
    async fn answer_kbot_card() {
        use crate::runs::{RunKind, Runs};
        let mut store = Store::open_in_memory().unwrap();
        let bot = new_bot("Mail", BotImage::Bot01).unwrap();
        let bot_id = bot.id.clone();
        store.insert_bot(bot).unwrap();
        let card = |request_id: &str, origin: PermissionOrigin| MessageBody::Permission {
            request_id: request_id.into(),
            tool: "Read Gmail thread".into(),
            summary: "Q4 numbers".into(),
            detail: String::new(),
            input: serde_json::json!({"thread_id": "t1"}),
            questions: Vec::new(),
            status: PermissionStatus::Pending,
            answers: Default::default(),
            origin,
        };
        let status = |m: &Message| match &m.body {
            MessageBody::Permission { status, .. } => *status,
            _ => panic!(),
        };
        let runs = Runs::default();
        let (secret, _) = runs.register(&bot_id, RunKind::Chat);
        let grant = runs.grant(&secret).unwrap();
        let push =
            |store: &mut Store, request_id: &str, origin| store.push_message(&bot_id, Message::new(card(request_id, origin))).unwrap();

        // Allow: the waiter gets true, the card shows Approved.
        let m = push(&mut store, "kbot-1", PermissionOrigin::Kbot);
        let waiter = grant.wait_for("kbot-1").unwrap();
        let (saved, sent) = answer_card(&mut store, &runs, &bot_id, &m.id, PermissionAnswer::Allow).unwrap();
        assert!(sent);
        assert_eq!(status(&saved), PermissionStatus::Approved);
        assert_eq!(waiter.await, Ok(true));
        // Answered: a second click changes nothing.
        assert_eq!(answer_card(&mut store, &runs, &bot_id, &m.id, PermissionAnswer::Deny).unwrap_err(), ALREADY_ANSWERED);
        assert_eq!(answer_card(&mut store, &runs, &bot_id, "no-such", PermissionAnswer::Deny).unwrap_err(), "Message not found.");
        // Deny: false, Denied.
        let m = push(&mut store, "kbot-2", PermissionOrigin::Kbot);
        let waiter = grant.wait_for("kbot-2").unwrap();
        let (saved, sent) = answer_card(&mut store, &runs, &bot_id, &m.id, PermissionAnswer::Deny).unwrap();
        assert!(sent);
        assert_eq!(status(&saved), PermissionStatus::Denied);
        assert_eq!(waiter.await, Ok(false));
        // `Answers` on a Kbot card: refused, still pending, the waiter untouched.
        let m = push(&mut store, "kbot-3", PermissionOrigin::Kbot);
        let _waiter = grant.wait_for("kbot-3").unwrap();
        let answers = PermissionAnswer::Answers { answers: Default::default() };
        assert_eq!(answer_card(&mut store, &runs, &bot_id, &m.id, answers).unwrap_err(), ALREADY_ANSWERED);
        assert_eq!(status(store.messages(&bot_id).iter().find(|x| x.id == m.id).unwrap()), PermissionStatus::Pending);
        // Nobody waits (the run ended, or the wait timed out): Expired.
        grant.close();
        let (saved, sent) = answer_card(&mut store, &runs, &bot_id, &m.id, PermissionAnswer::Allow).unwrap();
        assert!(!sent);
        assert_eq!(status(&saved), PermissionStatus::Expired);
        let m = push(&mut store, "kbot-never", PermissionOrigin::Kbot);
        let (saved, sent) = answer_card(&mut store, &runs, &bot_id, &m.id, PermissionAnswer::Deny).unwrap();
        assert!(!sent);
        assert_eq!(status(&saved), PermissionStatus::Expired);
        // A Claude Code card still goes to `runs.send` (Expired while the bot
        // isn't running, as today), never to a Kbot waiter with the same id.
        let (secret2, _) = runs.register(&bot_id, RunKind::Chat);
        let mut kbot_waiter = runs.grant(&secret2).unwrap().wait_for("toolu_1").unwrap();
        let m = push(&mut store, "toolu_1", PermissionOrigin::Cli);
        let (saved, sent) = answer_card(&mut store, &runs, &bot_id, &m.id, PermissionAnswer::Allow).unwrap();
        assert!(!sent);
        assert_eq!(status(&saved), PermissionStatus::Expired);
        assert!(kbot_waiter.try_recv().is_err(), "the Kbot waiter got nothing");
        assert!(runs.answer(&bot_id, "toolu_1", true), "it still waits");
        assert_eq!(mcp_server::DENIED, "The user denied this.");
        assert_eq!(EXPIRED, "This request expired: the run already ended.");
    }

}

// TASK-018: the Gmail connector. Errors are the exact texts of plan A5.

fn connectors_changed(app: &AppHandle) -> impl Fn() + Send + Sync + use<> {
    let app = app.clone();
    move || events::connectors_changed(&app)
}

/// 0 or 1 connector; `[]` when no Google client is imported.
#[tauri::command]
pub fn connectors(state: State<AppState>) -> CmdResult<Vec<Connector>> {
    Ok(crate::connectors::list(&state.store)?)
}

/// Checks and saves a Google client file's text; the connector, `client_only`.
#[tauri::command]
pub async fn import_google_client(app: AppHandle, state: State<'_, AppState>, json: String) -> CmdResult<Connector> {
    Ok(crate::connectors::import(&state.store, &state.google, &json, &connectors_changed(&app)).await?)
}

/// "Import client JSON…" / "Change…" (TASK-019, decision U1): picks a file
/// in the native dialog and imports it, so the client secret never passes
/// through the webview. `None` when the dialog was closed without a file.
#[tauri::command]
pub async fn import_google_client_file(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<Option<Connector>> {
    let Some(path) = pick_client_file(&window).await? else {
        return Ok(None);
    };
    Ok(Some(crate::connectors::import_file(&state.store, &state.google, &path, &connectors_changed(&app)).await?))
}

/// The native file dialog, limited to `.json`. Callback based: never blocks
/// the main thread.
#[cfg(not(feature = "e2e"))]
async fn pick_client_file(window: &tauri::WebviewWindow) -> CmdResult<Option<std::path::PathBuf>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    window.dialog().file().set_title("Import Google client").add_filter("Google client JSON", &["json"]).set_parent(window).pick_file(
        move |file| {
            let _ = tx.send(file);
        },
    );
    match rx.await {
        Ok(Some(file)) => file.into_path().map(Some).map_err(|_| crate::google::NOT_A_CLIENT.to_string()),
        _ => Ok(None),
    }
}

/// e2e builds never open a dialog: `KBOT_E2E_PICK_FILE` is the pick.
#[cfg(feature = "e2e")]
async fn pick_client_file(_window: &tauri::WebviewWindow) -> CmdResult<Option<std::path::PathBuf>> {
    Ok(crate::e2e_faults::picked_client_file())
}

/// "How to set it up" / "See the README." / "Gmail search help": opens one
/// of three fixed addresses in the system browser (`setup`, `publish`, `search`).
#[tauri::command]
pub fn open_connector_help(state: State<AppState>, topic: String) -> CmdResult<()> {
    crate::connectors::open_help(&state.google, &topic)
}

/// Signs in to Gmail in the system browser; resolves when it ends.
#[tauri::command]
pub async fn connect_gmail(app: AppHandle, state: State<'_, AppState>) -> CmdResult<ConnectResult> {
    Ok(crate::connectors::connect(&state.store, &state.google, &connectors_changed(&app)).await?)
}

/// Cancels a waiting `connect_gmail`; whether one was waiting.
#[tauri::command]
pub fn cancel_connect(state: State<AppState>) -> bool {
    crate::connectors::cancel(&state.google)
}

/// Forgets the Gmail sign-in, keeps the client.
#[tauri::command]
pub async fn disconnect_gmail(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Connector> {
    Ok(crate::connectors::disconnect(&state.store, &state.google, &connectors_changed(&app)).await?)
}

/// Disconnects if needed, then deletes the client.
#[tauri::command]
pub async fn remove_google_client(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    Ok(crate::connectors::remove(&state.store, &state.google, &connectors_changed(&app)).await?)
}

/// TASK-024: what bots may do with each Gmail tool (`Allow` when not saved).
#[tauri::command]
pub fn gmail_permissions(state: State<AppState>) -> CmdResult<BTreeMap<String, ToolPermission>> {
    Ok(crate::connectors::permissions(&state.store)?)
}

/// TASK-024: saves one Gmail tool's permission; the whole map.
#[tauri::command]
pub fn set_gmail_permission(
    state: State<AppState>,
    tool: String,
    permission: ToolPermission,
) -> CmdResult<BTreeMap<String, ToolPermission>> {
    crate::connectors::set_permission(&state.store, &tool, permission)
}

/// e2e builds only (E2E-003, decision T3): asks for an access token exactly
/// as a Gmail call will (cache, then refresh, then reconnect on
/// `invalid_grant`), so tests can drive a refresh before TASK-020. Fires
/// `kbot://connectors` on a status change. Not in `api.ts` / `mockBackend.ts`:
/// it is test plumbing and never ships.
#[cfg(feature = "e2e")]
#[tauri::command]
pub async fn e2e_gmail_access_token(app: AppHandle, state: State<'_, AppState>) -> CmdResult<String> {
    Ok(crate::connectors::access_token(&state.store, &state.google, &connectors_changed(&app)).await?)
}

// TASK-020: the Gmail reader, e2e builds only (decision R2, like
// `e2e_gmail_access_token`): each returns the reader's result and the
// rendered `<emails>` block; errors are the reader's exact texts. Not in
// `api.ts` / `mockBackend.ts`: test plumbing that never ships.

#[cfg(feature = "e2e")]
fn gmail_access<'a>(state: &'a AppState, on_change: &'a (dyn Fn() + Send + Sync)) -> crate::gmail::Access<'a> {
    crate::gmail::Access { store: &state.store, google: &state.google, on_change }
}

/// `{ page: SearchPage, text }`.
#[cfg(feature = "e2e")]
#[tauri::command]
pub async fn e2e_gmail_search(
    app: AppHandle,
    state: State<'_, AppState>,
    query: String,
    max: u32,
    page_token: Option<String>,
) -> CmdResult<serde_json::Value> {
    let on_change = connectors_changed(&app);
    let page = state.gmail.search(&gmail_access(&state, &on_change), &query, max, page_token.as_deref()).await?;
    Ok(serde_json::json!({ "text": crate::gmail::render_search(&page), "page": page }))
}

/// `{ page: ThreadPage, text }`.
#[cfg(feature = "e2e")]
#[tauri::command]
pub async fn e2e_gmail_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    offset: Option<usize>,
) -> CmdResult<serde_json::Value> {
    let on_change = connectors_changed(&app);
    let page = state.gmail.thread(&gmail_access(&state, &on_change), &thread_id, offset.unwrap_or(0)).await?;
    Ok(serde_json::json!({ "text": crate::gmail::render_thread(&page), "page": page }))
}

/// `{ email: Email, text }`.
#[cfg(feature = "e2e")]
#[tauri::command]
pub async fn e2e_gmail_message(app: AppHandle, state: State<'_, AppState>, message_id: String) -> CmdResult<serde_json::Value> {
    let on_change = connectors_changed(&app);
    let email = state.gmail.message(&gmail_access(&state, &on_change), &message_id).await?;
    Ok(serde_json::json!({ "text": crate::gmail::render_emails(std::slice::from_ref(&email)), "email": email }))
}

// TASK-022: lets an e2e test act as the CLI of a running bot against Kbot's
// MCP server (decision G3, like TASK-020's R2). Not in `api.ts` /
// `mockBackend.ts`: test plumbing that never ships.

/// Runs started by `e2e_mcp_start_run`, by secret; dropping one ends it.
#[cfg(feature = "e2e")]
static E2E_RUNS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, crate::runs::Ticket>>> = std::sync::LazyLock::new(Default::default);

/// The MCP server's URL, e.g. `http://127.0.0.1:51234/mcp`.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_mcp_url(state: State<AppState>) -> CmdResult<String> {
    state.mcp.url().ok_or_else(|| crate::mcp_server::UNAVAILABLE.to_string())
}

/// Starts a real run of `bot_id` (`kind`: `chat` or `job`); the bot shows as
/// busy until `e2e_mcp_end_run`. `{ secret }`.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_mcp_start_run(app: AppHandle, state: State<AppState>, bot_id: String, kind: String) -> CmdResult<serde_json::Value> {
    let ticket = match kind.as_str() {
        "chat" => state.runs.start(&app, &bot_id),
        "job" => state.runs.start_job(&app, &bot_id),
        _ => return Err("kind must be chat or job".into()),
    }
    .ok_or(BUSY)?;
    let secret = ticket.mcp_secret.clone();
    E2E_RUNS.lock().unwrap_or_else(|e| e.into_inner()).insert(secret.clone(), ticket);
    Ok(serde_json::json!({ "secret": secret }))
}

/// Ends a run started by `e2e_mcp_start_run`; its secret stops working.
/// `false` if no such run.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_mcp_end_run(secret: String) -> CmdResult<bool> {
    let ticket = E2E_RUNS.lock().unwrap_or_else(|e| e.into_inner()).remove(&secret);
    Ok(ticket.is_some())
}
