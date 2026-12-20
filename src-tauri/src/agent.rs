//! Agent runtime. Each run is a `claude -p`, `codex exec` or `agy -p` process
//! (see `claude.rs`, `codex.rs`, `antigravity.rs`, picked in Kbot > Settings…) driven from its own async task; its output is streamed into the chat through
//! `kbot://message` upserts, so the window never blocks on the model.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, TimeZone};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::antigravity::{self, AntigravityStatus};
use crate::claude::{self, ClaudeStatus, Event, Exit, McpServer, RunSpec, Session, Tools};
use crate::codex::{self, CodexStatus};
use crate::e2e_window;
use crate::events;
use crate::gmail::Access;
use crate::job_emails::{self, JobEmails};
use crate::memory::Rotation;
use crate::models::{
    AgentConfig, AppSettings, Bot, Effort, GmailFeed, Message, MessageBody, PermissionOrigin, PermissionStatus, Provider, Question,
    Schedule, Weekday,
};
use crate::runs::Ticket;
use crate::store::TurnMemory;
use crate::AppState;

pub enum Trigger {
    UserMessage(String),
    ComputerHandback,
    /// The bot's scheduled job; `manual` = "Run now" rather than the scheduler,
    /// `late` = when a missed one-time task was due ("today at 09:30").
    Job { manual: bool, late: Option<String> },
    /// A task from the bot's team orchestrator (see `teams.rs`), sent as is.
    Task(String),
}

/// How a run went, for a team task waiting on it.
#[derive(Debug, Default)]
pub struct Outcome {
    /// The last complete reply.
    pub text: String,
    pub stopped: bool,
    /// The CLI reported an error or quit unexpectedly.
    pub failed: bool,
    /// The CLI never ran: a job whose emails matched nothing or couldn't be
    /// read (TASK-021).
    pub skipped: bool,
}

/// Appends a message to a bot's chat and tells the UI.
pub fn post(app: &AppHandle, bot_id: &str, body: MessageBody) -> Option<Message> {
    let result = app.state::<AppState>().store.lock().unwrap().push_message(bot_id, Message::new(body));
    match result {
        Ok(message) => {
            events::message(app, bot_id, message.clone());
            Some(message)
        }
        Err(err) => {
            eprintln!("posting to {bot_id} failed: {err}");
            None
        }
    }
}

/// Empty working directory of a bot's agent process.
pub fn workdir(app: &AppHandle, bot_id: &str) -> PathBuf {
    app.state::<AppState>().data_dir.join("agents").join(bot_id)
}

pub fn app_settings(app: &AppHandle) -> AppSettings {
    app.state::<AppState>().store.lock().unwrap().app_settings()
}

/// The binary of `provider`'s CLI, once it is installed and signed in
/// (with a subscription, for Claude Code).
pub async fn ready_binary(app: &AppHandle, provider: Provider) -> Result<PathBuf, String> {
    let state = app.state::<AppState>();
    match provider {
        Provider::Claude => match claude::status(app, false).await {
            ClaudeStatus::Ready { .. } => state.claude.binary().ok_or_else(|| "Claude Code could not be found.".into()),
            ClaudeStatus::NotInstalled => Err("Claude Code isn't installed. Follow the Connect Claude steps.".into()),
            ClaudeStatus::LoggedOut => Err("Claude Code isn't signed in. Follow the Connect Claude steps.".into()),
            ClaudeStatus::NotSubscription { auth_method } => Err(format!(
                "Claude Code is signed in with {auth_method}, not a Claude subscription. Follow the Connect Claude steps."
            )),
        },
        Provider::Codex => match codex::status(app, false).await {
            CodexStatus::Ready { .. } => state.codex.binary().ok_or_else(|| "Codex could not be found.".into()),
            CodexStatus::NotInstalled => Err("Codex isn't installed. Follow the Connect Codex steps.".into()),
            CodexStatus::LoggedOut => Err("Codex isn't signed in. Follow the Connect Codex steps.".into()),
        },
        Provider::Antigravity => match antigravity::status(app, false).await {
            AntigravityStatus::Ready => {
                state.antigravity.binary().ok_or_else(|| "Antigravity could not be found.".into())
            }
            AntigravityStatus::NotInstalled => {
                Err("Antigravity isn't installed. Follow the Connect Antigravity steps.".into())
            }
            AntigravityStatus::LoggedOut => {
                Err("Antigravity isn't signed in. Follow the Connect Antigravity steps.".into())
            }
        },
    }
}

/// `ready_binary` for the provider a bot runs on. When the bot picked a
/// provider other than the app's, the Connect steps aren't on screen, so the
/// error says where to change it.
async fn bot_binary(app: &AppHandle, settings: &AppSettings, config: &AgentConfig) -> Result<PathBuf, String> {
    let provider = settings.provider_for(config);
    ready_binary(app, provider).await.map_err(|err| {
        if provider == settings.provider {
            return err;
        }
        let name = provider.cli();
        format!(
            "This bot runs on {name}, which isn't set up yet. Choose {name} in Kbot Settings to see the setup steps, \
             or pick another AI provider in the bot's Edit > AI Provider."
        )
    })
}

/// Overrides for a structured call. `None` = the bot's own model / effort.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct JsonOptions {
    pub model: Option<String>,
    pub effort: Option<Effort>,
}

/// One-off structured call with no tools on the bot's provider and model,
/// for onboarding helpers.
pub async fn ask_json(
    app: &AppHandle,
    bot: &Bot,
    system_prompt: String,
    prompt: String,
    schema: Value,
    cancel: std::sync::Arc<tokio::sync::Notify>,
) -> Result<Value, String> {
    structured(app, bot, system_prompt, prompt, schema, cancel, false, JsonOptions::default()).await
}

/// `ask_json` with another model and/or effort (the memory summarizer,
/// TASK-005). Still ephemeral, with no tools and no memory.
pub async fn ask_json_with(
    app: &AppHandle,
    bot: &Bot,
    system_prompt: String,
    prompt: String,
    schema: Value,
    cancel: std::sync::Arc<tokio::sync::Notify>,
    opts: JsonOptions,
) -> Result<Value, String> {
    structured(app, bot, system_prompt, prompt, schema, cancel, false, opts).await
}

/// `ask_json` for a bot answering in its own role (a team lead planning or
/// reviewing): with MCP servers & tools on, it gets its folders, the user's
/// MCP servers and every tool, so it can look things up before answering.
pub async fn ask_json_as_bot(
    app: &AppHandle,
    bot: &Bot,
    system_prompt: String,
    prompt: String,
    schema: Value,
    cancel: std::sync::Arc<tokio::sync::Notify>,
) -> Result<Value, String> {
    structured(app, bot, system_prompt, prompt, schema, cancel, true, JsonOptions::default()).await
}

#[allow(clippy::too_many_arguments)]
async fn structured(
    app: &AppHandle,
    bot: &Bot,
    system_prompt: String,
    prompt: String,
    schema: Value,
    cancel: std::sync::Arc<tokio::sync::Notify>,
    as_bot: bool,
    opts: JsonOptions,
) -> Result<Value, String> {
    let settings = app_settings(app);
    let provider = settings.provider_for(&bot.config);
    let bin = bot_binary(app, &settings, &bot.config).await?;
    let spec = json_spec(bot, &settings, system_prompt, prompt, schema, as_bot, workdir(app, &bot.id), opts);
    // Only the CLI's own failure: "isn't set up" errors (`bot_binary`) never get the hint.
    let extended = spec.extended_tools;
    let result = match provider {
        Provider::Claude => claude::ask_json(&bin, spec, cancel).await,
        Provider::Codex => codex::ask_json(app, &bin, spec, cancel).await,
        Provider::Antigravity => antigravity::ask_json(app, &bin, spec, cancel).await,
    };
    result.map_err(|err| as_bot_error(err, provider, extended))
}

/// The error of a structured call made as the bot (a team lead's plan, review
/// or reply, TASK-016): on the user's own CLI setup (`extended`, which is only
/// ever on for `ask_json_as_bot`) it says how to run isolated, like the bot's
/// chat (`failure_text`). A stop stays "stopped" (teams.rs matches on it) and
/// an API-key refusal gets no hint, as in chat.
pub(crate) fn as_bot_error(err: String, provider: Provider, extended: bool) -> String {
    if !extended || err == "stopped" || claude::is_not_subscription_error(&err) {
        return err;
    }
    failure_text(err, provider, extended)
}

/// The run of a structured call. The caller's system prompt and prompt go
/// through as they are: these calls never get the bot's `# Memory` or a
/// `<memory_update>` (TASK-004, TC-004-18). `opts` replaces the bot's model
/// and/or effort.
#[allow(clippy::too_many_arguments)]
fn json_spec(
    bot: &Bot,
    settings: &AppSettings,
    system_prompt: String,
    prompt: String,
    schema: Value,
    as_bot: bool,
    cwd: PathBuf,
    opts: JsonOptions,
) -> RunSpec {
    let extended = as_bot && bot.config.extended_tools;
    RunSpec {
        prompt,
        system_prompt,
        session: Session::Ephemeral,
        tools: json_tools(extended),
        add_dirs: if extended { bot.config.workspace_folders.clone() } else { Vec::new() },
        model: opts.model.or_else(|| settings.model_for(&bot.config)),
        effort: Some(opts.effort.unwrap_or_else(|| settings.effort_for(&bot.config))),
        json_schema: Some(schema),
        cwd,
        extended_tools: extended,
        // Never Kbot's Gmail server (TASK-023 D7).
        mcp: None,
    }
}

/// Whether a turn's result starts an after-turn compaction (TASK-005 T1):
/// only a finished turn, not a stopped, failed or skipped one.
pub fn compacts_after(result: &Result<Outcome, String>) -> bool {
    matches!(result, Ok(outcome) if !outcome.stopped && !outcome.failed && !outcome.skipped)
}

/// Starts a run for `ticket.bot_id` in the background. A turn that finished
/// (not stopped, not failed) may then fold the chat into memory, in the
/// background and after the bot is free again (TASK-005 T1).
pub fn spawn(app: AppHandle, ticket: Ticket, trigger: Trigger) {
    // A long session is refreshed before a user message or a job, never
    // mid-task (Computer handback) (TASK-007, plan A.4 R1).
    let may_rotate = matches!(trigger, Trigger::UserMessage(_) | Trigger::Job { .. });
    tauri::async_runtime::spawn(async move {
        let result = run(&app, &ticket, trigger, may_rotate).await;
        let finished = compacts_after(&result);
        if let Err(err) = result {
            post(&app, &ticket.bot_id, MessageBody::System { text: err });
        }
        let bot_id = ticket.bot_id.clone();
        drop(ticket);
        if finished {
            crate::memory::after_turn(&app, &bot_id);
        }
    });
}

/// Runs one turn of `ticket.bot_id` and waits for it; errors are posted to
/// the bot's chat like any reply. Team turns never rotate the bot's session
/// (TASK-007), though they still measure it. While a rotation is pending (a
/// rotated turn failed before its new session started, TASK-012), a team
/// turn resumes the old session, as if the rotation had never been tried.
pub async fn run_turn(app: &AppHandle, ticket: &Ticket, trigger: Trigger) -> Outcome {
    match run(app, ticket, trigger, false).await {
        Ok(outcome) => outcome,
        Err(err) => {
            post(app, &ticket.bot_id, MessageBody::System { text: err });
            Outcome { failed: true, ..Outcome::default() }
        }
    }
}

/// `may_rotate`: the turn may replace a long session by a fresh one first
/// (TASK-007; `spawn` decides which turns may).
async fn run(app: &AppHandle, ticket: &Ticket, trigger: Trigger, may_rotate: bool) -> Result<Outcome, String> {
    let bot_id = ticket.bot_id.as_str();
    let state = app.state::<AppState>();
    let bot = state.store.lock().unwrap().bot(bot_id)?;
    // A job with a Gmail feed reads its emails first (TASK-021, decision J14):
    // a skipped or failed read posts no header, rotates nothing, runs no CLI.
    let mut emails: Option<(String, usize, i64)> = None;
    if let (Trigger::Job { manual, .. }, Some(feed)) = (&trigger, bot.config.schedule.as_ref().and_then(|s| s.gmail.as_ref())) {
        let read = read_job_emails(app, bot_id, feed);
        let read = tokio::select! {
            read = read => read,
            () = ticket.cancel.notified() => {
                post(app, bot_id, MessageBody::System { text: "Stopped".into() });
                return Ok(Outcome { stopped: true, ..Outcome::default() });
            }
        };
        match read {
            JobEmails::Failed(line) => {
                post_gmail_error(app, &bot, line);
                return Ok(Outcome { skipped: true, failed: true, ..Outcome::default() });
            }
            JobEmails::Empty { searched_at } => {
                set_gmail_after(app, bot_id, searched_at);
                if *manual {
                    post(app, bot_id, MessageBody::System { text: job_emails::NO_EMAILS.into() });
                }
                return Ok(Outcome { skipped: true, ..Outcome::default() });
            }
            JobEmails::Ready { part, count, searched_at } => emails = Some((part, count, searched_at)),
        }
    }
    if let (Trigger::Job { manual, late }, Some(schedule)) = (&trigger, &bot.config.schedule) {
        let now = Local::now().format("%H:%M").to_string();
        let header = job_header(schedule, *manual, late.as_deref(), &now, emails.as_ref().map(|e| e.1));
        post(app, bot_id, MessageBody::System { text: header });
    }
    let settings = app_settings(app);
    let provider = settings.provider_for(&bot.config);
    let bin = bot_binary(app, &settings, &bot.config).await?;

    // After a job's header line, before the session is read (plan B.3).
    let rotation = match may_rotate {
        true => rotate_if_due(app, ticket, &bot, &settings, provider).await,
        false => Rotation::Kept,
    };
    let (rotating, recent) = match rotation {
        Rotation::Stopped => {
            post(app, bot_id, MessageBody::System { text: "Stopped".into() });
            return Ok(Outcome { stopped: true, ..Outcome::default() });
        }
        Rotation::Rotated(recent) => (true, recent),
        Rotation::Kept => (false, None),
    };

    // A rotating turn starts a new session while the old one is still
    // stored: it is forgotten only when the new one starts (TASK-012).
    let new_session = || Session::New(uuid::Uuid::new_v4().to_string());
    let session = match (rotating, state.store.lock().unwrap().session_id(bot_id, provider)?) {
        (true, _) | (false, None) => new_session(),
        (false, Some(id)) => Session::Resume(id),
    };
    let resume = matches!(session, Session::Resume(_));
    // Kbot's Gmail server for this run, decided once (TASK-023 B5.3). Not
    // under the store lock: `gmail_connected` takes it.
    let connected = crate::connectors::gmail_connected(&state.store);
    let gmail = gmail_for_run(&bot.config, provider, connected, state.mcp.url(), &ticket.mcp_secret);
    if let Some(text) = state.gmail_notices.line(bot_id, &gmail) {
        post(app, bot_id, MessageBody::System { text: text.into() });
    }
    let mcp = match gmail {
        GmailRun::Server(server) => Some(server),
        _ => None,
    };
    let memory = turn_memory(app, &bot, provider, resume);
    let part = emails.as_ref().map(|e| e.0.as_str());
    let base_prompt = crate::memory::with_recent(recent.as_deref(), prompt(&trigger, &bot.config, Local::now(), part));
    // Recorded as seen once the CLI takes the turn (`Event::Init`).
    let seen = memory.as_ref().map(|m| m.version);
    let mut spec = RunSpec {
        prompt: with_memory_update(memory.as_ref().and_then(|m| m.update.as_deref()), base_prompt.clone()),
        system_prompt: system_prompt(&bot, memory.as_ref().map_or("", |m| m.block.as_str())),
        session,
        tools: tools(&bot.config),
        add_dirs: bot.config.workspace_folders.clone(),
        model: settings.model_for(&bot.config),
        effort: Some(settings.effort_for(&bot.config)),
        json_schema: None,
        cwd: workdir(app, bot_id),
        extended_tools: bot.config.extended_tools,
        mcp,
    };
    let mut input = ticket.input.lock().await;
    let job = matches!(trigger, Trigger::Job { .. });
    // The session's measured size before this turn (TASK-007, plan A.3).
    let mut base = match resume {
        true => context_base(state.store.lock().unwrap().context(bot_id), provider),
        false => 0,
    };
    loop {
        let mut reply = Reply::new(app, &bot, provider, job, seen, rotating);
        let cancel = ticket.cancel.clone();
        let exit = match provider {
            Provider::Claude => claude::run(&bin, &spec, cancel, Some(&mut *input), |e| reply.on_event(e)).await,
            Provider::Codex => codex::run(app, &bin, &spec, cancel, |e| reply.on_event(e)).await,
            Provider::Antigravity => antigravity::run(app, &bin, &spec, cancel, |e| reply.on_event(e)).await,
        };
        reply.close();
        reply.expire_unanswered();
        let exit = exit?;
        // The saved session is gone (e.g. the CLI's history was cleared): start
        // over once, with `# Memory` in the system prompt and no `<memory_update>`.
        if reply.session_missing && matches!(spec.session, Session::Resume(_)) {
            state.store.lock().unwrap().set_session_id(bot_id, provider, None)?;
            spec.session = new_session();
            spec.prompt = base_prompt.clone();
            base = 0;
            continue;
        }
        // Also for a stopped or failed turn, once the CLI took it (`Event::Init`).
        if reply.started {
            let new = matches!(spec.session, Session::New(_));
            let chars = spec.prompt.chars().count() + if new { spec.system_prompt.chars().count() } else { 0 } + reply.chars;
            let tokens = crate::memory::context_after_turn(provider, base, reply.usage, chars);
            if let Err(e) = state.store.lock().unwrap().set_context(bot_id, provider, tokens) {
                eprintln!("memory {bot_id}: saving the session size failed: {e}");
            }
        }
        let stopped = matches!(exit, Exit::Stopped);
        if let Some(text) = exit_text(&exit, provider, bot.config.extended_tools, reply.got_result, reply.failed) {
            post(app, bot_id, MessageBody::System { text });
        }
        if matches!(exit, Exit::Finished { success: false, .. }) && !reply.got_result {
            reply.failed = true;
        }
        // A job with emails whose CLI exited without finishing its turn (empty
        // or cut-off output) didn't answer: say so, and keep its emails for
        // the next run (review r1 finding 3).
        if emails.is_some()
            && let Some(text) = no_answer_text(&exit, provider, bot.config.extended_tools, reply.got_result)
        {
            post(app, bot_id, MessageBody::System { text });
            reply.failed = true;
        }
        if reply.failed {
            // Maybe signed out or switched to an API key: re-check so the UI can react.
            match provider {
                Provider::Claude => {
                    state.claude.invalidate();
                    claude::status(app, true).await;
                }
                Provider::Codex => {
                    state.codex.invalidate();
                    codex::status(app, true).await;
                }
                Provider::Antigravity => {
                    state.antigravity.invalidate();
                    antigravity::status(app, true).await;
                }
            }
        }
        if reply.notify && !reply.text.is_empty() {
            notify(app, &bot.name, reply.text.chars().take(180).collect());
        }
        // A result or an error; the user knows about a run they stopped.
        if job && !stopped {
            mark_unread(app, bot_id);
        }
        // "Since the last run" moves on only once a run got its emails and answered (J1, A3 rule 4).
        if let Some(searched_at) = emails.as_ref().map(|e| e.2)
            && answered(&exit, reply.got_result, reply.failed)
        {
            set_gmail_after(app, bot_id, searched_at);
        }
        return Ok(Outcome { text: reply.text, stopped, failed: reply.failed, skipped: false });
    }
}

/// A job's first system line (A4): "Daily job · 08:00", "Every 30 min ·
/// 10:30", "Scheduled task · Due today at 09:30, running late", "… · Run
/// now", with " · 12 emails" when the run got emails. `now` is "HH:MM".
fn job_header(schedule: &Schedule, manual: bool, late: Option<&str>, now: &str, emails: Option<usize>) -> String {
    let (job, at) = match (schedule.every_minutes, schedule.date.is_some()) {
        (Some(n), _) => (format!("Every {}", describe_every(n)), now.to_string()),
        (None, true) => ("Scheduled task".to_string(), schedule.time.clone()),
        (None, false) => ("Daily job".to_string(), schedule.time.clone()),
    };
    let when = match (manual, late) {
        (true, _) => "Run now".to_string(),
        (false, Some(due)) => format!("Due {due}, running late"),
        (false, None) => at,
    };
    match emails {
        Some(n) if n > 0 => format!("{job} \u{b7} {when} \u{b7} {}", job_emails::count_text(n)),
        _ => format!("{job} \u{b7} {when}"),
    }
}

/// Reads a job's emails with the app's Gmail reader (TASK-020), from where
/// "since the last run" starts (`job_emails::window_start`: a first
/// attempt's window is saved before it searches, review r1 finding 1).
async fn read_job_emails(app: &AppHandle, bot_id: &str, feed: &GmailFeed) -> JobEmails {
    let state = app.state::<AppState>();
    let now_ms = Local::now().timestamp_millis();
    let after = job_emails::window_start(&state.store.lock().unwrap(), bot_id, feed, now_ms);
    let on_change = {
        let app = app.clone();
        move || events::connectors_changed(&app)
    };
    let access = Access { store: &state.store, google: &state.google, on_change: &on_change };
    let (access, gmail) = (&access, &state.gmail);
    job_emails::fetch(feed, after, now_ms, |q: String, max| async move { gmail.recent(access, &q, max).await }).await
}

/// Posts a Gmail error line (A5), with a notification if the job notifies
/// and the unread mark, unless the chat's latest message is the same line
/// (decision J2).
fn post_gmail_error(app: &AppHandle, bot: &Bot, line: String) {
    let last = app.state::<AppState>().store.lock().unwrap().last_message(&bot.id);
    let last = last.inspect_err(|e| eprintln!("gmail {}: couldn't read the last message: {e}", bot.id)).ok().flatten();
    if job_emails::is_repeat(last.as_ref(), &line) {
        return;
    }
    post(app, &bot.id, MessageBody::System { text: line.clone() });
    if bot.config.schedule.as_ref().is_some_and(|s| s.notify) {
        notify(app, &bot.name, line);
    }
    mark_unread(app, &bot.id);
}

fn set_gmail_after(app: &AppHandle, bot_id: &str, searched_at: i64) {
    if let Err(e) = app.state::<AppState>().store.lock().unwrap().set_gmail_after(bot_id, Some(searched_at)) {
        eprintln!("gmail {bot_id}: saving when the job searched failed: {e}");
    }
}

/// The line when a bot has Gmail on but Gmail isn't connected (TASK-023 A4).
pub const GMAIL_DISCONNECTED_LINE: &str = "Gmail is off: connect it again in Kbot Settings \u{203a} Connectors.";
/// The line when Gmail is connected but Kbot's Gmail tools server didn't start (TASK-023 D6).
pub const GMAIL_UNAVAILABLE_LINE: &str = "Gmail tools aren't available: restart Kbot to use Gmail.";

/// What a run gets for Gmail (TASK-023 A3.1 / A4).
#[derive(Debug, Clone, PartialEq)]
pub enum GmailRun {
    /// Switch off, or a provider without MCP (Antigravity): nothing, no line.
    Off,
    /// Kbot's Gmail server for this run.
    Server(McpServer),
    /// On, but Gmail isn't connected: no server, `GMAIL_DISCONNECTED_LINE`.
    Disconnected,
    /// On and connected, but the server didn't start: no server, `GMAIL_UNAVAILABLE_LINE`.
    Unavailable,
}

/// Whether a run of a bot with `config` on `provider` gets Kbot's Gmail
/// server: the switch is on, the CLI can take an MCP server (Claude Code,
/// Codex), Gmail is `connected` and the server has a `url`. `secret` is the
/// run's `Ticket.mcp_secret`.
pub fn gmail_for_run(config: &AgentConfig, provider: Provider, connected: bool, url: Option<String>, secret: &str) -> GmailRun {
    if !config.connectors.gmail || provider == Provider::Antigravity {
        return GmailRun::Off;
    }
    if !connected {
        return GmailRun::Disconnected;
    }
    match url {
        Some(url) => GmailRun::Server(McpServer { url, secret: secret.to_string() }),
        None => GmailRun::Unavailable,
    }
}

/// The Gmail line last shown per bot since launch (TASK-023 A4, D4). In
/// memory only, so a restart shows it again. Ids aren't reused, so a deleted
/// bot's entry is harmless.
#[derive(Default)]
pub struct GmailNotices(Mutex<HashMap<String, &'static str>>);

impl GmailNotices {
    /// The line to post before this run's reply, if any. `Off` and `Server`
    /// forget the bot, so the next problem is shown again; the same problem
    /// twice in a row is shown once; a different one is shown.
    pub fn line(&self, bot_id: &str, run: &GmailRun) -> Option<&'static str> {
        let mut shown = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let text = match run {
            GmailRun::Off | GmailRun::Server(_) => {
                shown.remove(bot_id);
                return None;
            }
            GmailRun::Disconnected => GMAIL_DISCONNECTED_LINE,
            GmailRun::Unavailable => GMAIL_UNAVAILABLE_LINE,
        };
        match shown.insert(bot_id.to_string(), text) {
            Some(previous) if previous == text => None,
            _ => Some(text),
        }
    }

    /// The bot's Gmail switch changed: its next problem is shown again.
    pub fn forget(&self, bot_id: &str) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).remove(bot_id);
    }
}

/// The size a resumed session on `provider` had before this turn: the stored
/// one if it is that provider's, else 0 (plan A.3 rule 2). A read error
/// counts as 0.
fn context_base(stored: Result<(i64, Option<Provider>), String>, provider: Provider) -> i64 {
    match stored {
        Ok((tokens, Some(p))) if p == provider => tokens,
        _ => 0,
    }
}

/// Session rotation (TASK-007, plan B.3): when the bot's session on
/// `provider` is at or over "Refresh long conversations" and its memory is
/// on, saves memory (Stop cancels it) and reads the recent conversation. The
/// old session is forgotten and the note posted only when the new session
/// starts (`Reply::on_event`, `Event::Init`, TASK-012). A failed flush keeps
/// the session without a word in the chat.
async fn rotate_if_due(app: &AppHandle, ticket: &Ticket, bot: &Bot, settings: &AppSettings, provider: Provider) -> Rotation {
    let state = app.state::<AppState>();
    let bot_id = bot.id.as_str();
    let tokens = match crate::memory::rotation_check(&state.store, &state.memory, bot, provider, settings.memory_rotate_tokens) {
        Ok(Some(tokens)) => tokens,
        Ok(None) => return Rotation::Kept,
        Err(e) => {
            eprintln!("memory {bot_id}: couldn't check the session size, not rotating: {e}");
            return Rotation::Kept;
        }
    };
    let flush = crate::memory::flush(app, bot_id, crate::memory::FLUSH_TIMEOUT, crate::memory::Why::Rotate);
    let cutoff = state.runs.started_at(bot_id);
    let rotation = crate::memory::rotate_with(&state.store, bot_id, provider, cutoff, flush, &ticket.cancel).await;
    if matches!(rotation, Rotation::Rotated(_)) {
        crate::store::log_memory(format!(
            "memory {bot_id}: rotation due at {tokens} tokens, memory saved; starting a fresh {} session",
            provider.name()
        ));
    }
    rotation
}

/// What this turn sends of the bot's memory (TASK-004): `None` when the
/// memory switch is off, or when memory can't be read (logged; the turn runs
/// without memory and nothing is recorded, so the next turn tries again).
fn turn_memory(app: &AppHandle, bot: &Bot, provider: Provider, resume: bool) -> Option<TurnMemory> {
    let state = app.state::<AppState>();
    memory_or_none(bot.config.memory, || state.store.lock().unwrap().memory_for_turn(&bot.id, provider, resume), &bot.id)
}

/// `turn_memory`'s decision: `read` runs only when memory is on, and an error
/// counts as no memory.
fn memory_or_none(
    enabled: bool,
    read: impl FnOnce() -> Result<TurnMemory, String>,
    bot_id: &str,
) -> Option<TurnMemory> {
    if !enabled {
        return None;
    }
    read().inspect_err(|e| eprintln!("memory {bot_id}: couldn't read it, running without memory: {e}")).ok()
}

/// A turn's prompt with the `<memory_update>` (if any) in front of it,
/// followed by one blank line.
pub fn with_memory_update(update: Option<&str>, prompt: String) -> String {
    match update {
        Some(update) => format!("{update}\n\n{prompt}"),
        None => prompt,
    }
}

/// The system line for how a run ended, if any: "Stopped" (unless an error
/// was already shown), or the CLI's error when it exited without a result.
/// Only the error gets the isolation hint (`failure_text`).
fn exit_text(exit: &Exit, provider: Provider, extended: bool, got_result: bool, failed: bool) -> Option<String> {
    match exit {
        Exit::Stopped if !failed => Some("Stopped".into()),
        Exit::Finished { success: false, stderr } if !got_result => {
            let detail = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no output");
            let text = format!("{} stopped unexpectedly: {detail}", provider.cli());
            Some(failure_text(text, provider, extended))
        }
        _ => None,
    }
}

/// Whether a turn answered (TASK-021 A3 rule 4, review r1 finding 3): the
/// CLI reported a finished turn (`Event::Result`: Claude Code's and
/// Antigravity's `result` line, Codex's `turn.completed`), not an error, and
/// it wasn't stopped. A process that exits 0 after empty, unrecognized or
/// cut-off output never answered.
fn answered(exit: &Exit, got_result: bool, failed: bool) -> bool {
    !matches!(exit, Exit::Stopped) && got_result && !failed
}

/// The system line for a CLI that exited 0 without finishing its turn, if
/// that's what happened (a non-zero exit gets `exit_text`'s line).
fn no_answer_text(exit: &Exit, provider: Provider, extended: bool, got_result: bool) -> Option<String> {
    match exit {
        Exit::Finished { success: true, .. } if !got_result => {
            Some(failure_text(format!("{} stopped without an answer.", provider.cli()), provider, extended))
        }
        _ => None,
    }
}

/// The system line for a usage limit; never gets the isolation hint.
fn usage_limit_text(resets_at: Option<i64>) -> String {
    let when = resets_at
        .and_then(|s| Local.timestamp_opt(s, 0).single())
        .map(|t| format!(" It resets at {}.", t.format("%H:%M")))
        .unwrap_or_default();
    format!("Claude usage limit reached.{when}")
}

/// The system line for a run whose result is an error, if any. A usage limit
/// was already announced (`usage_limit_text`), and a lost session starts over,
/// so neither posts one. Others get the isolation hint (`failure_text`).
fn result_error_text(provider: Provider, extended: bool, rate_limited: bool, session_missing: bool, detail: &str) -> Option<String> {
    if rate_limited || session_missing {
        return None;
    }
    Some(failure_text(format!("{} couldn't finish: {detail}", provider.name()), provider, extended))
}

/// The error line of a failed run; a bot on the user's own setup says how to run isolated.
fn failure_text(text: String, provider: Provider, extended: bool) -> String {
    if !extended {
        return text;
    }
    let text = text.trim_end();
    let text = text.strip_suffix('.').unwrap_or(text);
    format!(
        "{text}. This bot uses your own {} setup. Turn off MCP servers & tools in Edit \u{203a} Agent Info to run it isolated.",
        provider.cli()
    )
}

pub(crate) fn notify(app: &AppHandle, title: &str, body: String) {
    // E2E-002: an e2e build never shows a banner; it records it for the tests.
    if !e2e_window::SHOWS_NOTIFICATIONS {
        eprintln!("e2e: notification not shown: {title}");
        let dir = &app.state::<AppState>().data_dir;
        if let Err(e) = e2e_window::record_notification(dir, title, &body) {
            eprintln!("e2e: recording notification failed: {e}");
        }
        return;
    }
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("notification failed: {e}");
    }
}

/// Marks `bot_id` unread (sidebar dot, Dock badge) unless its chat is on screen.
pub(crate) fn mark_unread(app: &AppHandle, bot_id: &str) {
    let state = app.state::<AppState>();
    if state.viewing.lock().unwrap().as_deref() == Some(bot_id) {
        return;
    }
    let changed = state.store.lock().unwrap().set_unread(bot_id, true);
    match changed {
        Ok(true) => events::bots_changed(app),
        Ok(false) => {}
        Err(e) => eprintln!("marking {bot_id} unread failed: {e}"),
    }
}

/// Turns stream events into chat messages for one run.
struct Reply<'a> {
    app: &'a AppHandle,
    bot_id: &'a str,
    bot_name: &'a str,
    provider: Provider,
    /// A scheduled job, which marks the bot unread when it needs the user.
    job: bool,
    /// A scheduled job that should notify the user (result, or waiting for an answer).
    notify: bool,
    /// Permission cards posted during this run.
    asked: Vec<String>,
    /// The agent bubble text is streaming into.
    current: Option<Message>,
    /// `current` has deltas that aren't saved to the database yet.
    dirty: bool,
    last_emit: Instant,
    /// Last complete agent text, for notifications.
    text: String,
    got_result: bool,
    session_missing: bool,
    rate_limited: bool,
    failed: bool,
    /// The bot uses the user's own CLI setup: errors say how to run isolated.
    extended: bool,
    /// The memory version this turn was built from, recorded as seen by
    /// `provider`'s session once the CLI starts it; `None` = memory off/unread.
    seen: Option<i64>,
    /// The CLI took the turn (`Event::Init`), so its size is measured (TASK-007).
    started: bool,
    /// This turn rotates: the old session is forgotten and the note posted
    /// on `Event::Init`, once (TASK-012).
    rotation_pending: bool,
    /// The context size of the turn's last model call, when the CLI reports it.
    usage: Option<u64>,
    /// Chars the turn added to the session besides its prompt: reply texts,
    /// tool inputs and outputs (the estimate, plan A.3).
    chars: usize,
}

impl<'a> Reply<'a> {
    fn new(app: &'a AppHandle, bot: &'a Bot, provider: Provider, job: bool, seen: Option<i64>, rotating: bool) -> Self {
        Self {
            app,
            bot_id: &bot.id,
            bot_name: &bot.name,
            provider,
            job,
            notify: job && bot.config.schedule.as_ref().is_some_and(|s| s.notify),
            asked: Vec::new(),
            current: None,
            dirty: false,
            last_emit: Instant::now(),
            text: String::new(),
            got_result: false,
            session_missing: false,
            rate_limited: false,
            failed: false,
            extended: bot.config.extended_tools,
            seen,
            started: false,
            rotation_pending: rotating,
            usage: None,
            chars: 0,
        }
    }

    fn system(&self, text: String) {
        post(self.app, self.bot_id, MessageBody::System { text });
    }

    /// Returns `false` to stop the run.
    fn on_event(&mut self, event: Event) -> bool {
        match event {
            Event::Init { session_id, api_key_source } => {
                if api_key_source != "none" {
                    self.failed = true;
                    self.system(claude::not_subscription_error(&api_key_source));
                    return false;
                }
                self.started = true;
                let rotating = std::mem::take(&mut self.rotation_pending);
                let committed = {
                    let state = self.app.state::<AppState>();
                    let store = state.store.lock().unwrap();
                    // A rotating turn's new session started: forget the old
                    // one now, before recording what this one saw (TASK-012).
                    let committed = rotating
                        && match crate::memory::commit_rotation(&store, self.bot_id, self.provider, &session_id) {
                            Ok(()) => true,
                            Err(e) => {
                                eprintln!("memory {}: committing the rotation failed: {e}", self.bot_id);
                                false
                            }
                        };
                    if !committed && let Err(e) = store.set_session_id(self.bot_id, self.provider, Some(&session_id)) {
                        eprintln!("saving session failed: {e}");
                    }
                    // The CLI took this turn: its session has now seen this memory.
                    if let Some(version) = self.seen
                        && let Err(e) = store.set_memory_injected(self.bot_id, self.provider, version)
                    {
                        eprintln!("memory {}: recording what the session saw failed: {e}", self.bot_id);
                    }
                    committed
                };
                // `post` locks the store itself: the guard above is dropped.
                if committed {
                    self.system(crate::memory::rotated(self.bot_name));
                    crate::store::log_memory(format!("memory {}: rotated the {} session", self.bot_id, self.provider.name()));
                }
            }
            Event::TextStart => self.close(),
            Event::TextDelta(delta) => match &mut self.current {
                Some(message) => {
                    if let MessageBody::Agent { text, .. } = &mut message.body {
                        text.push_str(&delta);
                    }
                    self.dirty = true;
                    if self.last_emit.elapsed() > Duration::from_millis(50) {
                        events::message_only(self.app, self.bot_id, message.clone());
                        self.last_emit = Instant::now();
                    }
                }
                None => self.current = post(self.app, self.bot_id, agent_body(delta, self.job)),
            },
            Event::Text(text) => {
                // Each block's final text (its deltas aren't counted).
                self.chars += text.chars().count();
                self.set_current_text(text.clone());
                self.text = text;
                self.current = None;
            }
            // Tool calls aren't shown: the chat's spinner says the bot is
            // working. AskUserQuestion's card follows as a permission request.
            Event::ToolUse { input, .. } => {
                self.chars += input.to_string().chars().count();
                self.close();
            }
            // The last one of the turn wins (TASK-007).
            Event::Usage { context_tokens } => self.usage = Some(context_tokens),
            Event::Output { chars } => self.chars += chars,
            Event::PermissionRequest { request_id, tool, input } => {
                self.close();
                if self.job {
                    mark_unread(self.app, self.bot_id);
                }
                if self.notify {
                    let body = match tool.as_str() {
                        "AskUserQuestion" => "has a question for you.".to_string(),
                        _ => format!("wants to use {tool}."),
                    };
                    notify(self.app, self.bot_name, format!("{} {body}", self.bot_name));
                }
                if let Some(message) = post(self.app, self.bot_id, permission_card(request_id, tool, input)) {
                    self.asked.push(message.id);
                }
            }
            Event::RateLimited { resets_at } => {
                self.rate_limited = true;
                self.system(usage_limit_text(resets_at));
            }
            Event::Result { is_error, text, errors, .. } => {
                self.got_result = true;
                if is_error {
                    self.failed = true;
                    if errors.iter().any(|e| e.starts_with(codex::SESSION_MISSING)) {
                        self.session_missing = true;
                    }
                    let detail = text.filter(|t| !t.is_empty()).unwrap_or_else(|| errors.join("; "));
                    let line = result_error_text(self.provider, self.extended, self.rate_limited, self.session_missing, &detail);
                    if let Some(line) = line {
                        self.system(line);
                    }
                }
            }
        }
        true
    }

    /// Saves `text` into the streaming bubble, or posts it if there is none.
    fn set_current_text(&mut self, text: String) {
        let job = self.job;
        match self.current.take() {
            Some(message) => {
                let result = self.app.state::<AppState>().store.lock().unwrap().update_message(
                    self.bot_id,
                    &message.id,
                    |m| m.body = agent_body(text, job),
                );
                match result {
                    Ok(message) => events::message(self.app, self.bot_id, message),
                    Err(e) => eprintln!("saving reply failed: {e}"),
                }
            }
            None => {
                post(self.app, self.bot_id, agent_body(text, self.job));
            }
        }
        self.dirty = false;
    }

    /// Marks permission cards of this run that were never answered as expired.
    fn expire_unanswered(&mut self) {
        for id in self.asked.drain(..) {
            let result = self.app.state::<AppState>().store.lock().unwrap().update_message(self.bot_id, &id, |m| {
                if let MessageBody::Permission { status, .. } = &mut m.body
                    && *status == PermissionStatus::Pending
                {
                    *status = PermissionStatus::Expired;
                }
            });
            match result {
                Ok(message) => events::message_only(self.app, self.bot_id, message),
                Err(e) => eprintln!("expiring permission failed: {e}"),
            }
        }
    }

    /// Ends the current bubble, saving any streamed text that wasn't saved yet.
    fn close(&mut self) {
        if self.dirty
            && let Some(MessageBody::Agent { text, .. }) = self.current.as_ref().map(|m| m.body.clone())
        {
            self.set_current_text(text);
        }
        self.current = None;
        self.dirty = false;
    }
}

/// A reply bubble; a scheduled job's (or Run now's) is marked `job` (TASK-005).
fn agent_body(text: String, job: bool) -> MessageBody {
    MessageBody::Agent { text, job }
}

/// The chat card for a tool Claude Code asks about (see `MessageBody::Permission`).
fn permission_card(request_id: String, tool: String, input: Value) -> MessageBody {
    let arg = |key: &str| input.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    let detail = match tool.as_str() {
        "Bash" => arg("command"),
        "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => arg("file_path"),
        "WebFetch" => arg("url"),
        "WebSearch" => arg("query"),
        "AskUserQuestion" => String::new(),
        _ => serde_json::to_string_pretty(&input).unwrap_or_default(),
    };
    let summary = match arg("description") {
        d if !d.is_empty() => d,
        _ => match tool.as_str() {
            "Bash" => "Run a shell command".into(),
            "Read" => "Read a file".into(),
            "Write" => "Create or replace a file".into(),
            "Edit" | "MultiEdit" | "NotebookEdit" => "Change a file".into(),
            "WebFetch" => "Open a web page".into(),
            "WebSearch" => "Search the web".into(),
            _ => String::new(),
        },
    };
    let questions = input
        .get("questions")
        .and_then(|q| serde_json::from_value::<Vec<Question>>(q.clone()).ok())
        .unwrap_or_default();
    MessageBody::Permission {
        request_id,
        tool,
        summary,
        detail,
        input,
        questions,
        status: PermissionStatus::Pending,
        answers: Default::default(),
        origin: PermissionOrigin::Cli,
    }
}

/// Tools the bot may use: all of Claude Code's, run without asking (see
/// `claude::PERMISSION_MODE`). Only web access can be turned off.
pub fn tools(config: &AgentConfig) -> Tools {
    match config.web_access {
        true => Tools::AllExcept(Vec::new()),
        false => Tools::AllExcept(vec!["WebSearch", "WebFetch"]),
    }
}

/// Tools for a structured call: none, or with MCP servers & tools on, all
/// but `AskUserQuestion`, since nobody is there to answer it.
fn json_tools(extended: bool) -> Tools {
    match extended {
        true => Tools::AllExcept(vec!["AskUserQuestion"]),
        false => Tools::None,
    }
}

/// The bot's system prompt. Claude Code keeps a session's first system
/// prompt on `--resume`, so changing the config must start a new session
/// (see `commands::update_bot_config`), and anything that changes per turn,
/// like the time, goes into the prompt instead. `memory_block` is the bot's
/// `# Memory` section (`Store::memory_for_turn`, or `""`); it goes before
/// `# Access` when the memory switch is on and the block isn't empty. Memory
/// changed later reaches a live session as a `<memory_update>` in the prompt
/// (`with_memory_update`).
pub fn system_prompt(bot: &Bot, memory_block: &str) -> String {
    let config = &bot.config;
    let mut s = format!(
        "You are {name}, a personal agent the user built in Kbot, a desktop app. You talk with the user in a chat window.\n\n",
        name = bot.name
    );
    s += "# Instructions\n\n";
    match (config.instructions.trim(), config.description.trim()) {
        ("", "") => s += "No specific instructions yet. Be a helpful assistant.\n",
        ("", description) => s += &format!("{description}\n"),
        (instructions, _) => s += &format!("{instructions}\n"),
    }
    if let Some(schedule) = &config.schedule {
        let task = schedule.task.trim();
        let days = describe_days(&schedule.days);
        s += &match schedule.every_minutes {
            None if schedule.date.is_some() => format!(
                "\n# Scheduled task\n\n{when} at {time} local time you run this task by yourself and post the result in this chat:\n\n{task}\n\nThe user may ask follow-up questions about a result.\n",
                when = capitalize(&describe_date(schedule).unwrap_or_default()),
                time = schedule.time,
            ),
            None => format!(
                "\n# Daily job\n\nEvery day ({days}) at {time} local time you run this task by yourself and post the result in this chat:\n\n{task}\n\nThe user may ask follow-up questions about a result.\n",
                time = schedule.time,
            ),
            Some(n) => format!(
                "\n# Scheduled job\n\nEvery {every} ({days}) you run this task by yourself and post the result in this chat:\n\n{task}\n\n\
                 Runs come often: if nothing changed or needs the user's attention since the last run, say so in one short line. \
                 The user may ask follow-up questions about a result.\n",
                every = describe_every(n),
            ),
        };
    }
    if config.memory && !memory_block.trim().is_empty() {
        s += "\n";
        s += memory_block;
    }
    s += "\n# Access\n\n";
    s += "You can use all of your tools without asking: run shell commands, and read, create and change files anywhere on this computer. \
          Your working directory is your own; save things you make there unless the user says where. \
          Don't delete or overwrite the user's files unless they ask you to.\n";
    if !config.workspace_folders.is_empty() {
        s += "The user gave you these folders to work with:\n";
        for folder in &config.workspace_folders {
            s += &format!("- {folder}\n");
        }
    }
    if config.web_access {
        s += "You can search the web (WebSearch) and read pages (WebFetch). Cite the pages you used.\n";
    } else {
        s += "You cannot access the web. Don't try to reach it another way, such as with shell commands.\n";
    }
    s += "\n# Style\n\n\
          - Reply in the language the user writes in.\n\
          - Replies appear in a plain-text chat bubble: write short paragraphs and simple lists, no Markdown headings or tables.\n\
          - Each message starts with the current local time in brackets. Use it for anything date-related; don't repeat it.\n";
    s
}

/// The text sent to Claude for one turn. A job's `emails` (its prompt part,
/// TASK-021) follow its task after one blank line; never in the system prompt.
pub fn prompt<Tz: TimeZone>(trigger: &Trigger, config: &AgentConfig, now: DateTime<Tz>, emails: Option<&str>) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let time = format!("[{}]", now.format("%A, %B %-d, %Y, %H:%M (UTC%:z)"));
    let body = match trigger {
        Trigger::UserMessage(text) => text.clone(),
        Trigger::ComputerHandback => "I'm done. You have control again.".into(),
        Trigger::Task(text) => text.clone(),
        Trigger::Job { late, .. } => {
            let task = config.schedule.as_ref().map(|s| s.task.trim()).unwrap_or_default();
            let task = if task.is_empty() { config.description.trim() } else { task };
            let job = match config.schedule.as_ref().map(|s| (s.every_minutes, s.date.is_some())) {
                Some((None, true)) => "scheduled task",
                Some((Some(_), _)) => "scheduled job",
                _ => "daily job",
            };
            match late {
                Some(due) => format!("Your {job} was due {due} and is running late. Do it now and post the result.\n\n{task}"),
                None => format!("It's time for your {job}. Do it now and post the result.\n\n{task}"),
            }
        }
    };
    match emails {
        Some(part) => format!("{time}\n\n{body}\n\n{part}"),
        None => format!("{time}\n\n{body}"),
    }
}

/// "15 min", "1 hour", "2 hours" or "90 min".
pub fn describe_every(minutes: u32) -> String {
    match minutes / 60 {
        1 if minutes == 60 => "1 hour".into(),
        h if minutes % 60 == 0 => format!("{h} hours"),
        _ => format!("{minutes} min"),
    }
}

/// "once on Fri, Oct 30, 2026" or "monthly on the 30th"; `None` unless it's a task on a date.
pub fn describe_date(schedule: &Schedule) -> Option<String> {
    let date = schedule.parsed_date()?;
    Some(match schedule.monthly {
        true => format!("monthly on the {}", ordinal(chrono::Datelike::day(&date))),
        false => format!("once on {}", date.format("%a, %b %-d, %Y")),
    })
}

/// "1st", "2nd", "11th", "23rd".
pub fn ordinal(n: u32) -> String {
    let suffix = match (n % 10, n % 100) {
        (_, 11..=13) => "th",
        (1, _) => "st",
        (2, _) => "nd",
        (3, _) => "rd",
        _ => "th",
    };
    format!("{n}{suffix}")
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

/// "every day", "weekdays" or "Mon, Wed, Fri".
pub fn describe_days(days: &[Weekday]) -> String {
    let has = |d: &Weekday| days.contains(d);
    if Weekday::ALL.iter().all(has) {
        return "every day".into();
    }
    if Weekday::ALL[..5].iter().all(has) && !Weekday::ALL[5..].iter().any(has) {
        return "weekdays".into();
    }
    Weekday::ALL
        .iter()
        .filter(|d| has(d))
        .map(|d| {
            let s = serde_json::to_value(d).unwrap();
            let s = s.as_str().unwrap_or_default();
            s[..1].to_uppercase() + &s[1..]
        })
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Avatar, BotIcon, Schedule, SetupState};
    use chrono::FixedOffset;

    #[test]
    fn failure_text_points_to_isolated_mode() {
        let hint = "Turn off MCP servers & tools in Edit \u{203a} Agent Info to run it isolated.";
        let text = "Claude Code stopped unexpectedly: bad MCP config".to_string();
        assert_eq!(failure_text(text.clone(), Provider::Claude, false), text, "isolated bots keep the line as is");
        assert_eq!(
            failure_text(text, Provider::Claude, true),
            format!("Claude Code stopped unexpectedly: bad MCP config. This bot uses your own Claude Code setup. {hint}")
        );
        let codex = failure_text("Codex couldn't finish: hook failed.".into(), Provider::Codex, true);
        assert_eq!(codex, format!("Codex couldn't finish: hook failed. This bot uses your own Codex setup. {hint}"));
        assert!(!codex.contains(".."));
        let agy = failure_text("Antigravity couldn't finish: x".into(), Provider::Antigravity, true);
        assert!(agy.contains("This bot uses your own Antigravity setup."));
        assert!(!agy.contains('\n'), "system messages are one line");
    }

    /// TASK-016 AC-7: a team lead's failed structured call gets the same hint
    /// as the bot's chat, only on its own setup and only for a CLI failure.
    #[test]
    fn as_bot_error_hints_only_cli_failures_on_own_setup() {
        let hint = "Turn off MCP servers & tools in Edit \u{203a} Agent Info to run it isolated.";
        let providers = [Provider::Claude, Provider::Codex, Provider::Antigravity];
        let err = "Claude Code returned no answer. bad MCP config".to_string();

        // Tools off: the error as it is, for every provider.
        for p in providers {
            assert_eq!(as_bot_error(err.clone(), p, false), err, "{p:?}");
        }

        // Tools on: the chat's hint, once, naming the lead's own CLI.
        let claude = as_bot_error(err.clone(), Provider::Claude, true);
        assert_eq!(claude, failure_text(err.clone(), Provider::Claude, true));
        assert_eq!(claude, format!("{err}. This bot uses your own Claude Code setup. {hint}"));
        assert_eq!(claude.matches("This bot uses your own Claude Code setup.").count(), 1);
        assert!(claude.ends_with("to run it isolated."));
        let codex = as_bot_error("Codex returned no answer. x".into(), Provider::Codex, true);
        assert!(codex.contains("This bot uses your own Codex setup."), "{codex}");
        let agy = as_bot_error("Antigravity returned no answer. x".into(), Provider::Antigravity, true);
        assert!(agy.contains("This bot uses your own Antigravity setup."), "{agy}");

        // A stop is never a failure (teams.rs compares to "stopped").
        for p in providers {
            assert_eq!(as_bot_error("stopped".into(), p, true), "stopped", "{p:?}");
        }

        // Kbot's own API-key refusal is not a setup failure.
        let key = claude::not_subscription_error("ANTHROPIC_API_KEY");
        assert_eq!(as_bot_error(key.clone(), Provider::Claude, true), key);

        // Empty stderr ("… no answer. " trimmed): no "..".
        let empty = as_bot_error("Claude Code returned no answer.".into(), Provider::Claude, true);
        assert_eq!(empty, format!("Claude Code returned no answer. This bot uses your own Claude Code setup. {hint}"));
        assert!(!empty.contains(".."));

        // Multi-line stderr keeps its lines; the hint follows the last one, once.
        let multi = as_bot_error("Claude Code returned no answer. line1\nline2".into(), Provider::Claude, true);
        assert!(multi.starts_with("Claude Code returned no answer. line1\nline2. This bot uses your own"), "{multi}");
        assert_eq!(multi.matches("This bot uses your own").count(), 1);
    }

    #[test]
    fn hint_only_on_errors_not_stops_or_usage_limits() {
        const HINT: &str = "This bot uses your own";
        // TC-008-19 row 5: a stopped run of a bot on the user's own setup says only "Stopped".
        assert_eq!(exit_text(&Exit::Stopped, Provider::Claude, true, false, false).as_deref(), Some("Stopped"));
        assert_eq!(exit_text(&Exit::Stopped, Provider::Claude, true, false, true), None, "an error was already shown");
        // TC-008-19 row 6: a usage limit gets no hint, and the error result after it posts nothing.
        let limit = usage_limit_text(None);
        assert_eq!(limit, "Claude usage limit reached.");
        assert!(!limit.contains(HINT));
        assert!(usage_limit_text(Some(0)).starts_with("Claude usage limit reached. It resets at "));
        assert!(!usage_limit_text(Some(0)).contains(HINT));
        assert_eq!(result_error_text(Provider::Claude, true, true, false, "limit"), None);
        assert_eq!(result_error_text(Provider::Codex, true, false, true, "gone"), None, "a lost session starts over");
        // Errors do get it (rows 1-4), through both paths.
        let crashed = Exit::Finished { success: false, stderr: "bad MCP config\n\n".into() };
        let line = exit_text(&crashed, Provider::Claude, true, false, false).unwrap();
        assert!(line.starts_with("Claude Code stopped unexpectedly: bad MCP config. This bot uses your own Claude Code setup."));
        assert_eq!(
            exit_text(&crashed, Provider::Claude, false, false, false).as_deref(),
            Some("Claude Code stopped unexpectedly: bad MCP config")
        );
        assert_eq!(exit_text(&crashed, Provider::Claude, true, true, false), None, "the result already said it");
        let ok = Exit::Finished { success: true, stderr: String::new() };
        assert_eq!(exit_text(&ok, Provider::Claude, true, false, false), None);
        let line = result_error_text(Provider::Antigravity, true, false, false, "hook failed").unwrap();
        assert!(line.starts_with("Antigravity couldn't finish: hook failed. This bot uses your own Antigravity setup."));
        assert_eq!(
            result_error_text(Provider::Claude, false, false, false, "hook failed").as_deref(),
            Some("Claude couldn't finish: hook failed")
        );
    }

    fn bot(config: AgentConfig) -> Bot {
        Bot {
            id: "b".into(),
            name: "Morning Bot".into(),
            avatar: Avatar::Icon { icon: BotIcon::Happy, color: "#000".into() },
            pinned: false,
            updated_at: 0,
            preview: String::new(),
            setup_state: SetupState::Done,
            config,
            last_run_at: None,
            editing: false,
            unread: false,
            tags: Vec::new(),
            team_id: None,
            team_role: String::new(),
        }
    }

    #[test]
    fn permission_cards_show_the_command_or_questions() {
        let card = permission_card("r1".into(), "Bash".into(), serde_json::json!({"command": "rm -rf build"}));
        let MessageBody::Permission { summary, detail, questions, status, .. } = card else { panic!() };
        assert_eq!((summary.as_str(), detail.as_str()), ("Run a shell command", "rm -rf build"));
        assert!(questions.is_empty());
        assert_eq!(status, PermissionStatus::Pending);

        let input = serde_json::json!({"questions": [{"question": "Coffee or tea?", "header": "Drink",
            "options": [{"label": "Coffee", "description": "Hot"}, {"label": "Tea", "description": ""}], "multiSelect": false}]});
        let MessageBody::Permission { detail, questions, .. } = permission_card("r2".into(), "AskUserQuestion".into(), input)
        else {
            panic!()
        };
        assert_eq!(detail, "");
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].question, "Coffee or tea?");
        assert_eq!(questions[0].options[1].label, "Tea");
    }

    #[test]
    fn tools_follow_config() {
        let mut config = AgentConfig::default();
        assert_eq!(tools(&config), Tools::AllExcept(vec!["WebSearch", "WebFetch"]));
        config.web_access = true;
        assert_eq!(tools(&config), Tools::AllExcept(Vec::new()));
        assert_eq!(json_tools(false), Tools::None);
        assert_eq!(json_tools(true), Tools::AllExcept(vec!["AskUserQuestion"]));
    }

    #[test]
    fn system_prompt_includes_config() {
        let prompt = system_prompt(&bot(AgentConfig {
            instructions: "Summarize AI news.".into(),
            schedule: Some(Schedule {
                task: "Brief me".into(),
                days: Weekday::ALL[..5].to_vec(),
                ..Schedule::default()
            }),
            workspace_folders: vec!["/Users/me/notes".into()],
            ..AgentConfig::default()
        }), "");
        assert!(prompt.starts_with("You are Morning Bot"));
        assert!(prompt.contains("Summarize AI news."));
        assert!(prompt.contains("Every day (weekdays) at 08:00"));
        assert!(prompt.contains("- /Users/me/notes"));
        assert!(prompt.contains("You cannot access the web."));
        assert!(system_prompt(&bot(AgentConfig::default()), "").contains("No specific instructions yet"));
        let interval = system_prompt(&bot(AgentConfig {
            schedule: Some(Schedule { every_minutes: Some(15), task: "Check the build".into(), ..Schedule::default() }),
            ..AgentConfig::default()
        }), "");
        assert!(interval.contains("Every 15 min (every day) you run this task"));
        assert!(interval.contains("Check the build"));
        let dated = |monthly| {
            system_prompt(&bot(AgentConfig {
                schedule: Some(Schedule { monthly, task: "Pay rent".into(), ..Schedule::on_date(chrono::NaiveDate::from_ymd_opt(2026, 11, 1).unwrap()) }),
                ..AgentConfig::default()
            }), "")
        };
        assert!(dated(false).contains("Once on Sun, Nov 1, 2026 at 08:00 local time you run this task"));
        assert!(dated(true).contains("Monthly on the 1st at 08:00 local time you run this task"));
    }

    fn memory_block() -> String {
        use crate::models::{Memory, MemoryItem, MemoryKind, MemorySource};
        let item = MemoryItem {
            id: "m1".into(),
            kind: MemoryKind::Preference,
            text: "Answer in Vietnamese, keep it short.".into(),
            source: MemorySource::User,
            pinned: false,
            importance: 2,
            created_at: 0,
            updated_at: 0,
        };
        crate::memory::block(&Memory { items: vec![item], ..Memory::default() })
    }

    #[test]
    fn system_prompt_puts_memory_before_access() {
        let block = memory_block();
        let plain = bot(AgentConfig { instructions: "Be kind.".into(), ..AgentConfig::default() });
        let s = system_prompt(&plain, &block);
        assert!(s.contains(&block));
        let at = |h: &str| s.find(h).unwrap_or_else(|| panic!("{h} missing"));
        assert!(at("# Instructions") < at("# Memory") && at("# Memory") < at("# Access"));
        assert!(s.contains("Be kind.\n\n# Memory\nWhat you remember from earlier conversations with this user."));
        assert!(s.contains("\n\n## Facts\n- (preference) Answer in Vietnamese, keep it short.\n\n# Access\n\n"));
        assert!(!s.contains("\n\n\n"), "exactly one blank line between sections");
        // With a schedule: after the job section.
        let scheduled = bot(AgentConfig {
            schedule: Some(Schedule { task: "Brief me".into(), ..Schedule::default() }),
            ..AgentConfig::default()
        });
        let s = system_prompt(&scheduled, &block);
        assert!(s.find("# Daily job").unwrap() < s.find("# Memory").unwrap());
        assert!(s.contains("about a result.\n\n# Memory\n"));
        assert!(s.find("# Memory").unwrap() < s.find("# Access").unwrap());
        assert!(!s.contains("\n\n\n"));
    }

    #[test]
    fn system_prompt_without_memory_is_unchanged() {
        let config = AgentConfig { instructions: "Be kind.".into(), ..AgentConfig::default() };
        let without = system_prompt(&bot(config.clone()), "");
        assert!(!without.contains("# Memory"));
        assert!(without.contains("Be kind.\n\n# Access\n\n"));
        assert_eq!(system_prompt(&bot(config.clone()), "  \n"), without);
        // The memory switch off: no # Memory even if a block is passed.
        let off = bot(AgentConfig { memory: false, ..config });
        assert_eq!(system_prompt(&off, &memory_block()), system_prompt(&off, ""));
        assert!(!system_prompt(&off, &memory_block()).contains("# Memory"));
    }

    #[test]
    fn json_calls_never_carry_memory() {
        // TC-004-18: a bot with memory on and a non-empty # Memory block.
        let block = memory_block();
        let with_memory = bot(AgentConfig {
            instructions: "Be kind.".into(),
            extended_tools: true,
            workspace_folders: vec!["/Users/me/notes".into()],
            // TASK-023 U9: Gmail on doesn't reach structured calls either.
            connectors: crate::models::BotConnectors { gmail: true },
            ..AgentConfig::default()
        });
        assert!(with_memory.config.memory);
        assert!(system_prompt(&with_memory, &block).contains("# Memory"), "its chat turns do get memory");
        let settings = crate::store::Store::open_in_memory().unwrap().app_settings();
        let system = "You help a user set up a personal AI agent.".to_string();
        let prompt = "Agent name: Morning Bot".to_string();
        let schema = serde_json::json!({"type": "object"});
        // `as_bot` false = `ask_json`, true = `ask_json_as_bot`.
        for as_bot in [false, true] {
            let spec = json_spec(
                &with_memory,
                &settings,
                system.clone(),
                prompt.clone(),
                schema.clone(),
                as_bot,
                "/tmp/b".into(),
                JsonOptions::default(),
            );
            assert_eq!(spec.system_prompt, system, "as_bot={as_bot}");
            assert_eq!(spec.prompt, prompt, "as_bot={as_bot}");
            assert!(!spec.system_prompt.contains("# Memory") && !spec.system_prompt.contains(crate::memory::BLOCK_HEADER));
            assert!(!spec.system_prompt.contains("What you remember from earlier conversations"));
            assert!(!spec.prompt.contains("<memory_update>"));
            assert_eq!(spec.session, Session::Ephemeral);
            // This flag also drives `as_bot_error`: `ask_json` (onboarding,
            // /setup) never gets the isolation hint, even with tools on.
            assert_eq!(spec.extended_tools, as_bot);
            // Never Kbot's Gmail server (TASK-023 D7).
            assert_eq!(spec.mcp, None, "as_bot={as_bot}");
            // Nor anywhere in the CLI's arguments.
            let args = spec.args().join("\n");
            assert!(!args.contains("# Memory") && !args.contains("What you remember from earlier conversations"), "{args}");
            assert!(!args.contains("--mcp-config") && !args.contains("kbot_gmail"), "{args}");
        }
    }

    /// TASK-023 U7: who gets Kbot's Gmail server, in A3.1's order.
    #[test]
    fn gmail_for_run_rules() {
        let on = AgentConfig { connectors: crate::models::BotConnectors { gmail: true }, ..AgentConfig::default() };
        let off = AgentConfig::default();
        let url = || Some("http://127.0.0.1:5/mcp".to_string());
        let all = [Provider::Claude, Provider::Codex, Provider::Antigravity];
        // Switch off: nothing, whatever the rest.
        for provider in all {
            for connected in [false, true] {
                for u in [url(), None] {
                    assert_eq!(gmail_for_run(&off, provider, connected, u, "s"), GmailRun::Off, "{provider:?}");
                }
            }
            // Also for an older config without `connectors`.
            let old: AgentConfig = serde_json::from_str(r#"{"description":"x"}"#).unwrap();
            assert_eq!(gmail_for_run(&old, provider, true, url(), "s"), GmailRun::Off);
        }
        // Antigravity: never, even with the switch on.
        for connected in [false, true] {
            for u in [url(), None] {
                assert_eq!(gmail_for_run(&on, Provider::Antigravity, connected, u, "s"), GmailRun::Off);
            }
        }
        for provider in [Provider::Claude, Provider::Codex] {
            assert_eq!(gmail_for_run(&on, provider, false, url(), "s"), GmailRun::Disconnected, "{provider:?}");
            assert_eq!(gmail_for_run(&on, provider, false, None, "s"), GmailRun::Disconnected, "{provider:?}");
            assert_eq!(gmail_for_run(&on, provider, true, None, "s"), GmailRun::Unavailable, "{provider:?}");
            assert_eq!(
                gmail_for_run(&on, provider, true, url(), "the-run-secret"),
                GmailRun::Server(McpServer { url: "http://127.0.0.1:5/mcp".into(), secret: "the-run-secret".into() }),
                "{provider:?}"
            );
        }
    }

    /// TASK-023 U8: the Gmail line once per situation, per bot (A4, D4).
    #[test]
    fn gmail_line_once_per_session() {
        assert_eq!(GMAIL_DISCONNECTED_LINE, "Gmail is off: connect it again in Kbot Settings \u{203a} Connectors.");
        assert_eq!(GMAIL_UNAVAILABLE_LINE, "Gmail tools aren't available: restart Kbot to use Gmail.");
        let server = GmailRun::Server(McpServer { url: "u".into(), secret: "s".into() });
        let notices = GmailNotices::default();
        let line = |bot: &str, run: &GmailRun| notices.line(bot, run);

        assert_eq!(line("a", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE));
        assert_eq!(line("a", &GmailRun::Disconnected), None, "not again while it stays the same");
        assert_eq!(line("a", &server), None);
        assert_eq!(line("a", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE), "worked in between");
        assert_eq!(line("a", &GmailRun::Unavailable), Some(GMAIL_UNAVAILABLE_LINE), "the reason changed");
        assert_eq!(line("a", &GmailRun::Unavailable), None);
        assert_eq!(line("a", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE), "changed back");
        assert_eq!(line("a", &GmailRun::Off), None);
        assert_eq!(line("a", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE), "switch was off in between");
        // Saving a changed switch forgets it too, even without a run in between.
        notices.forget("a");
        assert_eq!(line("a", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE));
        // Bot b is independent of bot a.
        assert_eq!(line("b", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE));
        assert_eq!(line("a", &GmailRun::Disconnected), None);
        assert_eq!(line("b", &GmailRun::Off), None);
        assert_eq!(line("a", &GmailRun::Disconnected), None, "b's change leaves a alone");
        // A restart (a new `GmailNotices`) shows it again.
        assert_eq!(GmailNotices::default().line("a", &GmailRun::Disconnected), Some(GMAIL_DISCONNECTED_LINE));
    }

    /// TASK-002 AC-2.2: `ask_json_as_bot` (team planning, reviews and the
    /// final reply on the lead) builds its spec with `as_bot = true` and
    /// default options, so it runs on the bot's own model and effort: a pick
    /// in the team chat's AI chip applies to the next team request. With no
    /// AI fields of its own, the bot follows Kbot Settings.
    #[test]
    fn as_bot_json_spec_uses_the_bots_own_model_and_effort() {
        let settings = crate::store::Store::open_in_memory().unwrap().app_settings();
        assert_eq!((settings.default_model.as_str(), settings.effort), ("claude-sonnet-5-5", Effort::Medium));
        let schema = serde_json::json!({"type": "object", "properties": {"tasks": {"type": "array"}}});
        let spec = |bot: &Bot| {
            json_spec(bot, &settings, "sys".into(), "p".into(), schema.clone(), true, "/tmp/b".into(), JsonOptions::default())
        };
        let at = |args: &[String], flag: &str| args.iter().position(|a| a == flag).map(|i| args[i + 1].clone());

        // The lead's own choice: Opus 5.5, high.
        let lead = bot(AgentConfig {
            model: Some("claude-opus-5-5".into()),
            effort: Some(Effort::High),
            ..AgentConfig::default()
        });
        let s = spec(&lead);
        assert_eq!((s.model.as_deref(), s.effort), (Some("claude-opus-5-5"), Some(Effort::High)));
        let args = s.args();
        assert_eq!(at(&args, "--model").as_deref(), Some("claude-opus-5-5"));
        assert_eq!(at(&args, "--effort").as_deref(), Some("high"));
        assert!(at(&args, "--json-schema").is_some_and(|v| v.contains("\"tasks\"")));

        // All AI fields None: Kbot Settings (Sonnet 5.5, medium).
        let follows = bot(AgentConfig::default());
        let s = spec(&follows);
        assert_eq!((s.model.as_deref(), s.effort), (Some("claude-sonnet-5-5"), Some(Effort::Medium)));
        let args = s.args();
        assert_eq!(at(&args, "--model").as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(at(&args, "--effort").as_deref(), Some("medium"));
    }

    #[test]
    fn json_options_override_model_and_effort() {
        let mut settings = crate::store::Store::open_in_memory().unwrap().app_settings();
        settings.effort = Effort::High;
        let schema = serde_json::json!({"type": "object"});
        let spec = |bot: &Bot, opts: JsonOptions| {
            json_spec(bot, &settings, "sys".into(), "p".into(), schema.clone(), false, "/tmp/b".into(), opts)
        };
        let claude = bot(AgentConfig { model: Some("claude-opus-5-5".into()), ..AgentConfig::default() });
        // Default options: the bot's model and effort (onboarding, /setup, team planning).
        let plain = spec(&claude, JsonOptions::default());
        assert_eq!((plain.model.as_deref(), plain.effort), (Some("claude-opus-5-5"), Some(Effort::High)));
        // The summarizer on Claude: Haiku, low.
        let haiku = JsonOptions { model: Some(crate::memory::SUMMARIZER_MODEL.into()), effort: Some(Effort::Low) };
        let s = spec(&claude, haiku);
        assert_eq!((s.model.as_deref(), s.effort), (Some("claude-haiku-5-5"), Some(Effort::Low)));
        let args = s.args();
        let at = |flag: &str| args.iter().position(|a| a == flag).map(|i| args[i + 1].clone());
        assert_eq!(at("--model").as_deref(), Some("claude-haiku-5-5"));
        assert_eq!(at("--effort").as_deref(), Some("low"));
        assert!(at("--json-schema").is_some() && !args.contains(&"--resume".to_string()));
        assert!(args.contains(&"--no-session-persistence".to_string()));
        assert_eq!((s.session, s.tools, s.add_dirs.len()), (Session::Ephemeral, Tools::None, 0));
        // Codex / Antigravity: no model override, so the bot's model; effort low.
        for provider in [Provider::Codex, Provider::Antigravity] {
            let other = bot(AgentConfig {
                provider: Some(provider),
                codex_model: Some("gpt-x".into()),
                antigravity_model: Some("gem-y".into()),
                ..AgentConfig::default()
            });
            let s = spec(&other, JsonOptions { model: None, effort: Some(Effort::Low) });
            let want = if provider == Provider::Codex { "gpt-x" } else { "gem-y" };
            assert_eq!((s.model.as_deref(), s.effort), (Some(want), Some(Effort::Low)));
        }
    }

    /// TC-005-18: the summarizer's model per provider, through
    /// `memory::summarizer_options` (what `memory::ask` passes) and the CLI
    /// spec: Haiku on Claude, the bot's own model on Codex and Antigravity;
    /// effort low, JSON schema, ephemeral session, no tools, no resume.
    #[test]
    fn tc_005_18_summarizer_model_per_provider() {
        let settings = crate::store::Store::open_in_memory().unwrap().app_settings();
        let schema = serde_json::json!({"type": "object"});
        let rows = [
            (Provider::Claude, AgentConfig { model: Some("claude-opus-5-5".into()), ..AgentConfig::default() }, "claude-haiku-5-5"),
            (Provider::Codex, AgentConfig { provider: Some(Provider::Codex), codex_model: Some("gpt-x".into()), ..AgentConfig::default() }, "gpt-x"),
            (
                Provider::Antigravity,
                AgentConfig { provider: Some(Provider::Antigravity), antigravity_model: Some("agy-y".into()), ..AgentConfig::default() },
                "agy-y",
            ),
        ];
        for (provider, config, want) in rows {
            let b = bot(config);
            assert_eq!(settings.provider_for(&b.config), provider);
            let opts = crate::memory::summarizer_options(settings.provider_for(&b.config));
            let s = json_spec(&b, &settings, "sys".into(), "p".into(), schema.clone(), false, "/tmp/b".into(), opts);
            assert_eq!((s.model.as_deref(), s.effort), (Some(want), Some(Effort::Low)), "{provider:?}");
            assert!(s.json_schema.is_some());
            assert_eq!((s.session, s.tools, s.add_dirs.len()), (Session::Ephemeral, Tools::None, 0), "{provider:?}");
        }
    }

    #[test]
    fn job_replies_are_marked() {
        assert!(matches!(agent_body("r".into(), true), MessageBody::Agent { job: true, .. }));
        let chat = serde_json::to_value(agent_body("r".into(), false)).unwrap();
        assert_eq!(chat, serde_json::json!({"type": "agent", "text": "r"}), "no job key on a chat reply");
        let job = serde_json::to_value(agent_body("r".into(), true)).unwrap();
        assert_eq!(job, serde_json::json!({"type": "agent", "text": "r", "job": true}));
    }

    #[test]
    fn memory_update_goes_in_front_of_the_prompt() {
        let now = FixedOffset::east_opt(7 * 3600).unwrap().with_ymd_and_hms(2026, 12, 11, 14, 5, 0).unwrap();
        let p = prompt(&Trigger::UserMessage("the user's message".into()), &AgentConfig::default(), now, None);
        assert_eq!(with_memory_update(None, p.clone()), p);
        let update = "<memory_update>\nThe user cleared what you remember. Don't rely on the earlier # Memory section any more.\n</memory_update>";
        assert_eq!(
            with_memory_update(Some(update), p),
            format!("{update}\n\n[Friday, December 11, 2026, 14:05 (UTC+07:00)]\n\nthe user's message")
        );
    }

    #[test]
    fn context_base_is_the_same_providers_stored_size() {
        // TASK-007, plan A.3 rule 2: another provider's count isn't carried over.
        assert_eq!(context_base(Ok((90_000, Some(Provider::Claude))), Provider::Claude), 90_000);
        assert_eq!(context_base(Ok((90_000, Some(Provider::Claude))), Provider::Codex), 0);
        assert_eq!(context_base(Ok((90_000, None)), Provider::Antigravity), 0);
        assert_eq!(context_base(Err("db".into()), Provider::Claude), 0, "a read error counts as 0");
    }

    #[test]
    fn memory_read_errors_run_without_memory() {
        assert_eq!(memory_or_none(true, || Err("boom".into()), "b"), None);
        assert_eq!(memory_or_none(false, || panic!("not read when off"), "b"), None);
        let turn = TurnMemory { version: 3, block: "# Memory\n".into(), update: None };
        assert_eq!(memory_or_none(true, || Ok(turn.clone()), "b"), Some(turn));
    }

    #[test]
    fn prompt_carries_time_and_task() {
        let now = FixedOffset::east_opt(7 * 3600).unwrap().with_ymd_and_hms(2026, 10, 26, 8, 0, 0).unwrap();
        let config = AgentConfig {
            schedule: Some(Schedule { task: "Brief me".into(), ..Schedule::default() }),
            ..AgentConfig::default()
        };
        let p = prompt(&Trigger::Job { manual: false, late: None }, &config, now, None);
        assert!(p.starts_with("[Monday, October 26, 2026, 08:00 (UTC+07:00)]"));
        assert!(p.contains("It's time for your daily job"));
        assert!(p.ends_with("Brief me"));
        let late = Trigger::Job { manual: false, late: Some("yesterday at 09:30".into()) };
        assert!(prompt(&late, &config, now, None).contains("Your daily job was due yesterday at 09:30 and is running late."));
        assert!(prompt(&Trigger::UserMessage("hi".into()), &config, now, None).ends_with("\n\nhi"));
    }

    /// TASK-021 U8: the job's first line, with the email count (A4).
    #[test]
    fn header_with_count() {
        let daily = Schedule::default();
        let interval = Schedule { every_minutes: Some(30), ..Schedule::default() };
        let dated = Schedule { time: "09:30".into(), ..Schedule::on_date(chrono::NaiveDate::from_ymd_opt(2026, 12, 19).unwrap()) };
        let h = |s: &Schedule, manual: bool, late: Option<&str>, n: Option<usize>| job_header(s, manual, late, "10:30", n);
        // No feed: today's lines.
        assert_eq!(h(&daily, false, None, None), "Daily job \u{b7} 08:00");
        assert_eq!(h(&daily, true, None, None), "Daily job \u{b7} Run now");
        assert_eq!(h(&interval, false, None, None), "Every 30 min \u{b7} 10:30");
        assert_eq!(h(&dated, false, None, None), "Scheduled task \u{b7} 09:30");
        assert_eq!(h(&dated, false, Some("today at 09:30"), None), "Scheduled task \u{b7} Due today at 09:30, running late");
        // With emails.
        assert_eq!(h(&daily, false, None, Some(12)), "Daily job · 08:00 · 12 emails");
        assert_eq!(h(&daily, true, None, Some(3)), "Daily job · Run now · 3 emails");
        assert_eq!(h(&interval, false, None, Some(1)), "Every 30 min · 10:30 · 1 email");
        assert_eq!(h(&dated, false, None, Some(5)), "Scheduled task · 09:30 · 5 emails");
        assert_eq!(h(&dated, false, Some("today at 09:30"), Some(2)), "Scheduled task · Due today at 09:30, running late · 2 emails");
        assert_eq!(h(&interval, true, None, Some(1)), "Every 30 min · Run now · 1 email");
        assert_eq!(h(&daily, false, None, Some(0)), "Daily job · 08:00", "no count for 0");
    }

    /// TASK-021 U9: the emails follow the task in the turn prompt; the
    /// system prompt never has them and doesn't change with the feed (AC-8).
    #[test]
    fn prompt_with_emails() {
        let now = FixedOffset::east_opt(7 * 3600).unwrap().with_ymd_and_hms(2026, 12, 19, 8, 0, 0).unwrap();
        let feed = crate::models::GmailFeed::default();
        let with_feed = AgentConfig {
            schedule: Some(Schedule { task: "Summarize my inbox".into(), gmail: Some(feed), ..Schedule::default() }),
            ..AgentConfig::default()
        };
        let part = "Emails for this run, newest first (Gmail search: is:unread after:1):\n\n<emails>\nx\n</emails>";
        let job = Trigger::Job { manual: false, late: None };
        let p = prompt(&job, &with_feed, now, Some(part));
        assert!(p.ends_with(&format!("Summarize my inbox\n\n{part}")), "{p}");
        assert_eq!(p, format!("{}\n\n{part}", prompt(&job, &with_feed, now, None)));
        // Without emails the prompt is exactly today's.
        assert_eq!(
            prompt(&job, &with_feed, now, None),
            "[Saturday, December 19, 2026, 08:00 (UTC+07:00)]\n\nIt's time for your daily job. Do it now and post the result.\n\nSummarize my inbox"
        );
        // The same prompt on every provider: it is built before the provider is picked.
        let without_feed =
            AgentConfig { schedule: Some(Schedule { gmail: None, ..with_feed.schedule.clone().unwrap() }), ..with_feed.clone() };
        for provider in [Provider::Claude, Provider::Codex, Provider::Antigravity] {
            let config = AgentConfig { provider: Some(provider), ..with_feed.clone() };
            assert_eq!(prompt(&job, &config, now, Some(part)), p, "{provider:?}");
            let sys = system_prompt(&bot(config.clone()), "");
            assert!(!sys.contains("<emails>") && !sys.contains(crate::gmail::UNTRUSTED_NOTICE), "{provider:?}");
            let plain = AgentConfig { provider: Some(provider), ..without_feed.clone() };
            assert_eq!(sys, system_prompt(&bot(plain), ""), "{provider:?}");
        }
    }

    /// What `Reply::on_event` records from a turn's events: a finished turn
    /// (`got_result`) and an error result (`failed`).
    fn completion(events: &[Event]) -> (bool, bool) {
        let got_result = events.iter().any(|e| matches!(e, Event::Result { .. }));
        let failed = events.iter().any(|e| matches!(e, Event::Result { is_error: true, .. }));
        (got_result, failed)
    }

    /// Review r1 finding 3: "since the last run" moves on only when the CLI
    /// finished its turn. Exiting 0 after empty, unrecognized or cut-off
    /// output (each provider's real lines, the last one cut) is no answer:
    /// it posts a line and fails the run, so the emails are read again.
    #[test]
    fn answered_needs_a_finished_turn() {
        let ok = Exit::Finished { success: true, stderr: String::new() };
        let claude_done = [
            r#"{"type":"system","subtype":"init","session_id":"s1","apiKeySource":"none"}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"2 emails need you."}]}}"#,
            r#"{"type":"result","subtype":"success","is_error":false,"result":"2 emails need you.","session_id":"s1"}"#,
        ];
        let codex_done = [
            r#"{"type":"thread.started","thread_id":"t1"}"#,
            r#"{"type":"turn.started"}"#,
            r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"2 emails need you."}}"#,
            r#"{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}"#,
        ];
        let agy_done = [
            r#"{"event":"init","conversation_id":"a1","init":{"model":"m"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a1","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"2 emails need you.\n"}}"#,
            r#"{"event":"result","result":{"conversation_id":"a1","status":"SUCCESS","response":"2 emails need you.\n","num_turns":1}}"#,
        ];
        let parse = |provider: Provider, lines: &[&str]| -> Vec<Event> {
            let mut agy = crate::antigravity::Parser::default();
            lines
                .iter()
                .flat_map(|l| match provider {
                    Provider::Claude => claude::parse_line(l),
                    Provider::Codex => codex::parse_line(l),
                    Provider::Antigravity => agy.line(l),
                })
                .collect()
        };
        for (provider, done) in
            [(Provider::Claude, &claude_done[..]), (Provider::Codex, &codex_done[..]), (Provider::Antigravity, &agy_done[..])]
        {
            // A normal finished reply.
            let (got, failed) = completion(&parse(provider, done));
            assert!(answered(&ok, got, failed), "{provider:?} finished");
            assert_eq!(no_answer_text(&ok, provider, false, got), None, "{provider:?}");
            // Empty output, or only lines it doesn't know.
            for lines in [&[][..], &["", "Warning: not json", r#"{"type":"something_new"}"#][..]] {
                let (got, failed) = completion(&parse(provider, lines));
                assert!(!answered(&ok, got, failed), "{provider:?} {lines:?}");
                assert_eq!(
                    no_answer_text(&ok, provider, false, got),
                    Some(format!("{} stopped without an answer.", provider.cli())),
                    "{provider:?}"
                );
            }
            // Cut off: the reply streamed, then the output ended mid-line, before the result.
            let last = done[done.len() - 1];
            let mut cut: Vec<&str> = done[..done.len() - 1].to_vec();
            cut.push(&last[..last.len() / 2]);
            let events = parse(provider, &cut);
            assert!(events.iter().any(|e| matches!(e, Event::Text(_) | Event::TextDelta(_))), "{provider:?} had text");
            let (got, failed) = completion(&events);
            assert!(!answered(&ok, got, failed), "{provider:?} cut off");
            assert!(no_answer_text(&ok, provider, true, got).unwrap().contains("Turn off MCP servers"), "the isolation hint");
            // Stopped, or the CLI reported an error: never answered, and the error has its own line.
            let (got, _) = completion(&parse(provider, done));
            assert!(!answered(&Exit::Stopped, got, false), "{provider:?} stopped");
            assert!(!answered(&ok, got, true), "{provider:?} error result");
            assert_eq!(no_answer_text(&Exit::Stopped, provider, false, false), None);
            // A non-zero exit already gets `exit_text`'s line, not a second one.
            let crashed = Exit::Finished { success: false, stderr: "boom".into() };
            assert_eq!(no_answer_text(&crashed, provider, false, false), None);
            assert!(!answered(&crashed, false, false));
        }
    }

    /// Review r1 finding 3, with a real process: Claude Code's reader says
    /// `Finished { success: true }` for a CLI that exits 0 after empty or
    /// cut-off output, so that exit alone can't mean the turn answered.
    #[tokio::test]
    async fn claude_exit_zero_without_result_is_not_answered() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("kbot-r1-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let init = r#"{"type":"system","subtype":"init","session_id":"s1","apiKeySource":"none"}"#;
        let text = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"2 emails"}]}}"#;
        let result = r#"{"type":"result","subtype":"success","is_error":false,"result":"2 emails","session_id":"s1"}"#;
        let cases = [
            ("empty", String::new(), false),
            ("cut", format!("printf '%s\\n' '{init}' '{text}'; printf '%s' '{}'", &result[..40]), false),
            ("done", format!("printf '%s\\n' '{init}' '{text}' '{result}'"), true),
        ];
        for (name, body, want) in cases {
            let bin = dir.join(format!("claude-{name}"));
            std::fs::write(&bin, format!("#!/bin/sh\nread line\n{body}\nexit 0\n")).unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            let spec = RunSpec {
                prompt: "hi".into(),
                system_prompt: String::new(),
                session: Session::Ephemeral,
                tools: Tools::None,
                add_dirs: Vec::new(),
                model: None,
                effort: None,
                json_schema: None,
                cwd: dir.join("cwd"),
                extended_tools: false,
                mcp: None,
            };
            let mut events = Vec::new();
            let exit = claude::run(&bin, &spec, std::sync::Arc::new(tokio::sync::Notify::new()), None, |e| {
                events.push(e);
                true
            })
            .await
            .unwrap();
            assert!(matches!(exit, Exit::Finished { success: true, .. }), "{name}: {exit:?}");
            let (got, failed) = completion(&events);
            assert_eq!(answered(&exit, got, failed), want, "{name}");
            assert_eq!(no_answer_text(&exit, Provider::Claude, false, got).is_none(), want, "{name}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// TASK-021 U10: a skipped job run never folds the chat into memory.
    #[test]
    fn compacts_after_skips() {
        assert!(compacts_after(&Ok(Outcome::default())));
        assert!(!compacts_after(&Ok(Outcome { skipped: true, ..Outcome::default() })));
        assert!(!compacts_after(&Ok(Outcome { skipped: true, failed: true, ..Outcome::default() })));
        assert!(!compacts_after(&Ok(Outcome { stopped: true, ..Outcome::default() })));
        assert!(!compacts_after(&Err("x".into())));
    }

    #[test]
    fn day_labels() {
        assert_eq!(describe_days(&Weekday::ALL), "every day");
        assert_eq!(describe_days(&[Weekday::Mon, Weekday::Fri]), "Mon, Fri");
        let every: Vec<_> = [15, 60, 90, 120].map(describe_every).into();
        assert_eq!(every, ["15 min", "1 hour", "90 min", "2 hours"]);
        let nth: Vec<_> = [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ordinal).into();
        assert_eq!(nth, ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "31st"]);
    }
}
