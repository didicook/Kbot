//! Data types shared with the React UI. Everything is serialized camelCase;
//! the TypeScript mirror lives in `src/lib/types.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The 15 robot glyphs (in `src/components/avatars/botIcons.ts`). No longer
/// offered when creating a bot, but still rendered for bots that have one.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BotIcon {
    Classic,
    Happy,
    Love,
    Angry,
    Buddy,
    Round,
    Sleepy,
    Boxy,
    Helper,
    Block,
    Cyclops,
    Bust,
    Bubble,
    Tall,
    Chatty,
}

/// The 20 bot pictures offered in the "Create New Bot" dialog
/// (`src/assets/bots/<id>.png`, from Flaticon; see THIRD_PARTY_NOTICES.md).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BotImage {
    Bot01,
    Bot02,
    Bot03,
    Bot04,
    Bot05,
    Bot06,
    Bot07,
    Bot08,
    Bot09,
    Bot10,
    Bot11,
    Bot12,
    Bot13,
    Bot14,
    Bot15,
    Bot16,
    Bot17,
    Bot18,
    Bot19,
    Bot20,
}

/// The mock's 15 bot shapes. No longer offered when creating a bot, but
/// still rendered for bots that were created with one.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BotShape {
    Circle,
    Cloud,
    Squircle,
    Tilted,
    Diamond,
    Flower,
    Egg,
    Pill,
    Triangle,
    Hexagon,
    Heart,
    Ghost,
    Burst,
    Shield,
    Cross,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Avatar {
    /// A full-color bot picture.
    Image { image: BotImage },
    /// A robot glyph drawn in one of the palette colors (older bots).
    Icon { icon: BotIcon, color: String },
    /// A shape filled with one of the palette colors (older bots).
    Shape { shape: BotShape, color: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub avatar: Avatar,
    #[serde(default)]
    pub pinned: bool,
    /// Unix epoch milliseconds of the last activity.
    pub updated_at: i64,
    /// One-line summary shown under the name in the sidebar.
    pub preview: String,
    pub setup_state: SetupState,
    pub config: AgentConfig,
    /// Unix epoch milliseconds of the last scheduled job run.
    pub last_run_at: Option<i64>,
    /// A set-up bot is being changed with `/setup` (see `setup::Step::Edit`).
    #[serde(default)]
    pub editing: bool,
    /// A scheduled job posted a result or question the user hasn't seen.
    #[serde(default)]
    pub unread: bool,
    /// Ids of the bot's tags, in the order they were added.
    #[serde(default)]
    pub tags: Vec<String>,
    /// The team the bot is in, as its orchestrator (`Team::lead_id`) or a member.
    #[serde(default)]
    pub team_id: Option<String>,
    /// What the bot does in its team; the orchestrator routes tasks by it.
    #[serde(default)]
    pub team_role: String,
}

/// A label for grouping bots, shared by all of them.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: String,
    pub name: String,
    /// One of `Tag::COLORS`.
    pub color: String,
}

impl Tag {
    /// The swatches in a tag's "Color" menu, in order (mirrored in `src/lib/types.ts`).
    pub const COLORS: [&str; 11] = [
        "#141414", "#9A5B34", "#F0263E", "#FF5A1F", "#F7931E", "#16B364", "#12A89A", "#1A73F0", "#7C3AED", "#EC2D8C",
        "#8E8E8E",
    ];
    /// Longest name the UI lets you type.
    pub const MAX_NAME: usize = 30;

    /// A name as typed, trimmed; an error if it's empty or too long.
    pub fn clean_name(name: &str) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Tag name is required".into());
        }
        if name.chars().count() > Self::MAX_NAME {
            return Err(format!("Tag name can be at most {} characters", Self::MAX_NAME));
        }
        Ok(name.to_string())
    }

    pub fn check_color(color: &str) -> Result<(), String> {
        match Self::COLORS.contains(&color) {
            true => Ok(()),
            false => Err(format!("unknown tag color {color}")),
        }
    }
}

/// An orchestrator (the lead) and the member bots it gives tasks to. Talking
/// to the team is talking to the lead; the team chat is stored under the
/// team's id (see `teams::run`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Team {
    pub id: String,
    pub name: String,
    /// "What does this team do?"
    pub purpose: String,
    /// One of `Tag::COLORS`; tints the team avatar and the orchestrator's crown.
    pub color: String,
    /// The orchestrator, a bot whose `team_id` is this team.
    pub lead_id: String,
    pub mode: TeamMode,
    /// The run order when `mode` is `Flow`.
    pub flow: Flow,
    /// Shown as one row in the sidebar.
    pub collapsed: bool,
    pub updated_at: i64,
    /// Last line of the team chat.
    pub preview: String,
    /// The orchestrator replied while the team chat wasn't on screen.
    pub unread: bool,
    /// Member ids in order, not counting the orchestrator.
    pub members: Vec<String>,
    /// What the team is doing right now; `None` when no request is running.
    /// Not stored: filled in from `teams::Teams`.
    #[serde(default)]
    pub activity: Option<TeamActivity>,
}

impl Team {
    pub const MAX_NAME: usize = 60;

    pub fn clean_name(name: &str) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Team name is required".into());
        }
        if name.chars().count() > Self::MAX_NAME {
            return Err(format!("Team name can be at most {} characters", Self::MAX_NAME));
        }
        Ok(name.to_string())
    }
}

/// How the orchestrator runs a request.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TeamMode {
    /// "Let it decide": the orchestrator plans the tasks for each request.
    #[default]
    Auto,
    /// "Custom flow": members run in the order of `Team::flow`.
    Flow,
}

/// A custom run order: steps run one after another, members in the same
/// step at the same time.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Flow {
    pub nodes: Vec<FlowNode>,
    /// The orchestrator may leave out members a request doesn't need, but
    /// never changes the order.
    pub skip_unneeded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct FlowNode {
    pub id: String,
    pub member_id: String,
    /// The step (column) it's in, from 0.
    pub step: u32,
    /// Nodes it waits for; empty = every node of the step before.
    pub after: Vec<String>,
    /// What the member does here; the orchestrator writes the brief from it.
    pub task: String,
    /// How many times it runs; each run gets its last result and the lead's notes.
    pub runs: u32,
    /// Stop repeating once the orchestrator accepts a result.
    pub stop_early: bool,
    pub gets: FlowInput,
    pub on_fail: OnFail,
}

impl Default for FlowNode {
    fn default() -> Self {
        Self {
            id: String::new(),
            member_id: String::new(),
            step: 0,
            after: Vec::new(),
            task: String::new(),
            runs: 1,
            stop_early: true,
            gets: FlowInput::Results,
            on_fail: OnFail::Ask,
        }
    }
}

/// What a flow node gets besides its brief.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FlowInput {
    /// The results of the nodes it waits for.
    #[default]
    Results,
    /// Every result so far.
    Everything,
}

/// What happens when a member can't finish its task.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OnFail {
    /// Stop the whole run.
    Stop,
    /// Go on without it.
    Skip,
    /// Wait for the user to retry, skip or stop.
    #[default]
    Ask,
}

impl Flow {
    pub const MAX_RUNS: u32 = 5;

    /// Renumbers steps from 0 without gaps, drops nodes of unknown members
    /// and waits that don't point at an earlier step, and clamps runs.
    pub fn normalized(mut self, members: &[String]) -> Flow {
        self.nodes.retain(|n| members.contains(&n.member_id) && !n.id.is_empty());
        let mut steps: Vec<u32> = self.nodes.iter().map(|n| n.step).collect();
        steps.sort_unstable();
        steps.dedup();
        for node in &mut self.nodes {
            node.step = steps.iter().position(|s| *s == node.step).unwrap_or(0) as u32;
            node.runs = node.runs.clamp(1, Self::MAX_RUNS);
        }
        let step_of: BTreeMap<String, u32> = self.nodes.iter().map(|n| (n.id.clone(), n.step)).collect();
        for node in &mut self.nodes {
            let step = node.step;
            node.after.retain(|id| step_of.get(id).is_some_and(|s| *s < step));
            node.after.dedup();
        }
        self.nodes.sort_by_key(|n| n.step);
        self
    }

    /// The nodes `node` waits for: its own `after`, or every node of the
    /// nearest earlier step.
    pub fn waits_for(&self, node: &FlowNode) -> Vec<String> {
        if !node.after.is_empty() {
            return node.after.clone();
        }
        let before = self.nodes.iter().filter(|n| n.step < node.step).map(|n| n.step).max();
        match before {
            Some(step) => self.nodes.iter().filter(|n| n.step == step).map(|n| n.id.clone()).collect(),
            None => Vec::new(),
        }
    }
}

/// Live state of a team while it works on a request (see `Team::activity`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamActivity {
    /// What each member is doing, by member id.
    pub statuses: BTreeMap<String, TaskStatus>,
    /// "1 working · 1 of 3 done", for the collapsed sidebar row.
    pub summary: String,
}

/// One task of a plan, as the Plan card shows it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanTask {
    pub id: String,
    pub title: String,
    pub member_id: String,
    pub member_name: String,
    pub brief: String,
    /// Tasks that must finish first.
    pub after: Vec<String>,
    /// The flow step it belongs to; `None` in a plan the orchestrator made.
    #[serde(default)]
    pub step: Option<u32>,
    pub status: TaskStatus,
    /// "Starts after task 2", "20 leads · 3 swapped after review".
    pub detail: String,
    /// Planned runs (flow) and the current one.
    pub runs: u32,
    pub run: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum TaskStatus {
    Waiting,
    Working,
    /// The orchestrator is checking the result.
    Review,
    Done,
    Skipped,
    Failed,
    /// Failed, and waiting for the user to retry, skip or stop.
    Blocked,
}

impl TaskStatus {
    /// Done, skipped or failed: tasks after it may start.
    pub fn finished(self) -> bool {
        matches!(self, TaskStatus::Done | TaskStatus::Skipped | TaskStatus::Failed)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PlanState {
    Running,
    Paused,
    Done,
    Stopped,
}

/// The Plan card in a team chat, updated in place as tasks run.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanCard {
    pub mode: TeamMode,
    pub state: PlanState,
    pub tasks: Vec<PlanTask>,
}

/// A change to a waiting task from "Edit plan".
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEdit {
    pub task_id: String,
    pub title: String,
    pub brief: String,
    pub member_id: String,
    #[serde(default)]
    pub remove: bool,
}

/// The user's answer when a task failed and its card asks what to do.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TaskAction {
    Retry,
    Skip,
    Stop,
}

/// Whether the onboarding chat has configured this bot yet.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SetupState {
    #[default]
    Pending,
    Done,
    Skipped,
}

/// Everything the agent runs with. Stored as JSON in `bots.config`, so new
/// fields only need a `#[serde(default)]`, not a migration.
///
/// `Default` is written by hand (not derived) so that `memory` is on in
/// `AgentConfig::default()` too, the same as in a config saved without it.
/// A new field must be added there as well (the compiler enforces it).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentConfig {
    /// What the user typed during setup.
    pub description: String,
    /// Claude's rewrite of `description`; the agent's system prompt. User-editable.
    pub instructions: String,
    /// `None` = chat agent; `Some` = also runs a job by itself: daily, on an interval or on a date.
    pub schedule: Option<Schedule>,
    /// Folders the agent may read.
    pub workspace_folders: Vec<String>,
    pub web_access: bool,
    /// The CLI this bot runs on; `None` = `AppSettings::provider`.
    pub provider: Option<Provider>,
    /// Claude Code `--model` value (e.g. "sonnet"); `None` = `AppSettings::default_model`.
    pub model: Option<String>,
    /// Codex `--model` value; `None` = `AppSettings::codex_model`.
    pub codex_model: Option<String>,
    /// Antigravity `--model` value; `None` = `AppSettings::antigravity_model`.
    pub antigravity_model: Option<String>,
    /// `None` = `AppSettings::effort`.
    pub effort: Option<Effort>,
    /// Runs the CLI the way the user's own does: their settings, CLAUDE.md,
    /// hooks, plugins and MCP servers, and Claude in Chrome. A team lead
    /// also gets its tools when planning and reviewing. Off in `Default`
    /// (and for configs saved without it); new bots get it on, see
    /// `for_new_bot`.
    pub extended_tools: bool,
    /// Remember things between conversations (summary + facts in the
    /// `bot_memory*` tables, see `memory.rs`). On for every bot, including
    /// configs saved before it existed. Not an AI field: changing it starts
    /// a new CLI session (see `commands::same_session`).
    #[serde(default = "default_true")]
    pub memory: bool,
    /// Connectors this bot may use (TASK-022). Off unless the user turns
    /// them on (TASK-023), including configs saved before it existed.
    pub connectors: BotConnectors,
}

fn default_true() -> bool {
    true
}

/// Connectors a bot may use (A.8), stored in its config. Every one is off by
/// default; the Gmail switch is in Edit › Agent Info and the settings panel
/// (TASK-023).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct BotConnectors {
    /// The Gmail tools of Kbot's MCP server.
    pub gmail: bool,
}

impl Default for AgentConfig {
    /// Isolated (no web, no user CLI setup), memory on. See `for_new_bot`.
    fn default() -> Self {
        Self {
            description: String::new(),
            instructions: String::new(),
            schedule: None,
            workspace_folders: Vec::new(),
            web_access: false,
            provider: None,
            model: None,
            codex_model: None,
            antigravity_model: None,
            effort: None,
            extended_tools: false,
            memory: true,
            connectors: BotConnectors::default(),
        }
    }
}

impl AgentConfig {
    /// A bot made now: New bot, a team's orchestrator or a member made from a team.
    /// Web search and the user's own CLI setup are on. `Default` stays isolated, so
    /// configs saved before v1.0.4 (no `extendedTools` key) keep reading `false`.
    /// Memory is on for every bot, so it already comes from `Default`.
    pub fn for_new_bot() -> Self {
        Self { web_access: true, extended_tools: true, ..Self::default() }
    }
}

/// Claude Code `--model` for bots that don't pick their own.
pub const DEFAULT_MODEL: &str = "claude-sonnet-5-5";

/// The coding agent CLI that bots run on.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Claude,
    Codex,
    /// Google's Antigravity CLI (`agy`).
    Antigravity,
}

impl Provider {
    /// The model's name in chat messages ("Claude couldn't finish").
    pub fn name(self) -> &'static str {
        match self {
            Provider::Claude => "Claude",
            Provider::Codex => "Codex",
            Provider::Antigravity => "Antigravity",
        }
    }

    /// The CLI's name in chat messages ("Claude Code stopped unexpectedly").
    pub fn cli(self) -> &'static str {
        match self {
            Provider::Claude => "Claude Code",
            Provider::Codex => "Codex",
            Provider::Antigravity => "Antigravity",
        }
    }
}

/// How long the model thinks before acting: Claude Code and Antigravity
/// `--effort`, Codex `model_reasoning_effort`.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    #[default]
    Medium,
    High,
}

impl Effort {
    pub fn as_str(self) -> &'static str {
        match self {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Light,
    Dark,
}

/// App-wide preferences, edited in Kbot > Settings…. Stored as rows of `app_settings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub provider: Provider,
    /// Claude Code `--model` for bots whose `AgentConfig::model` is `None`.
    pub default_model: String,
    /// Codex `--model` for bots whose `AgentConfig::codex_model` is `None`;
    /// `None` = the model in the user's Codex config.
    pub codex_model: Option<String>,
    /// Antigravity `--model` for bots whose `AgentConfig::antigravity_model`
    /// is `None`; `None` = the model in Antigravity's own settings.
    #[serde(default)]
    pub antigravity_model: Option<String>,
    pub effort: Effort,
    pub theme: Theme,
    /// "Refresh long conversations" (TASK-007): a bot with memory on starts a
    /// fresh session once its current one reaches this many tokens; `0` = off.
    /// One of `ROTATE_CHOICES`. Missing (an older caller) = 100,000.
    #[serde(default = "default_rotate_tokens")]
    pub memory_rotate_tokens: u32,
}

/// The values "Refresh long conversations" offers: Off, 50k, 100k, 150k.
pub const ROTATE_CHOICES: [u32; 4] = [0, 50_000, 100_000, 150_000];
/// "Refresh long conversations" until the user picks another value.
pub const DEFAULT_ROTATE_TOKENS: u32 = 100_000;
/// `update_app_settings` with a value not in `ROTATE_CHOICES`.
pub const ROTATE_INVALID: &str = "Choose when to refresh long conversations.";

fn default_rotate_tokens() -> u32 {
    DEFAULT_ROTATE_TOKENS
}

impl AppSettings {
    /// The backend's check of a settings object before it is saved: only the
    /// rotation threshold has a fixed set of values.
    pub fn validate(&self) -> Result<(), String> {
        if !ROTATE_CHOICES.contains(&self.memory_rotate_tokens) {
            return Err(ROTATE_INVALID.into());
        }
        Ok(())
    }

    /// The provider a bot runs on: its own, else the app's.
    pub fn provider_for(&self, config: &AgentConfig) -> Provider {
        config.provider.unwrap_or(self.provider)
    }

    /// The model a bot runs with on its provider: its own, else the
    /// default; `None` lets Codex or Antigravity use its configured model.
    pub fn model_for(&self, config: &AgentConfig) -> Option<String> {
        match self.provider_for(config) {
            Provider::Claude => Some(config.model.clone().unwrap_or_else(|| self.default_model.clone())),
            Provider::Codex => config.codex_model.clone().or_else(|| self.codex_model.clone()),
            Provider::Antigravity => config.antigravity_model.clone().or_else(|| self.antigravity_model.clone()),
        }
    }

    pub fn effort_for(&self, config: &AgentConfig) -> Effort {
        config.effort.unwrap_or(self.effort)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Schedule {
    /// Local time, "HH:MM", of a daily job or a task on a date. Unused on an interval.
    pub time: String,
    /// The days it runs, daily or on an interval. Unused on a date.
    pub days: Vec<Weekday>,
    /// `None` = once a day at `time`, or on `date`; `Some(n)` = every `n` minutes.
    pub every_minutes: Option<u32>,
    /// "YYYY-MM-DD": a task that runs on this date at `time` instead of daily.
    pub date: Option<String>,
    /// A task on a date repeats every month on that day of the month.
    pub monthly: bool,
    /// What to do on each run.
    pub task: String,
    /// Show an OS notification when the run finishes.
    pub notify: bool,
    /// Emails read before each run and added to its prompt (TASK-021); `None` = off.
    pub gmail: Option<GmailFeed>,
}

/// The error when a custom Gmail search is empty (TASK-021 A2).
pub const EMPTY_SEARCH: &str = "Type a Gmail search, or pick another option.";

/// Emails a scheduled job reads before each run (TASK-021, A.8). In `bots.config`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct GmailFeed {
    /// Gmail search text: "is:unread", "newer_than:1d" or the user's own.
    pub query: String,
    /// Add `after:<last search>` (first run: the last 24 hours).
    pub since_last_run: bool,
    /// Emails per run, newest first; 1–100 (clamped at run time by the reader).
    pub max: u32,
}

impl Default for GmailFeed {
    fn default() -> Self {
        Self { query: "is:unread".into(), since_last_run: true, max: Self::DEFAULT_MAX }
    }
}

impl GmailFeed {
    pub const DEFAULT_MAX: u32 = 25;

    /// A custom search needs some text; "since the last run" works with none.
    /// `max` isn't checked, only clamped by the reader (decision J11).
    pub fn validate(&self) -> Result<(), String> {
        if !self.since_last_run && self.query.trim().is_empty() {
            return Err(EMPTY_SEARCH.into());
        }
        Ok(())
    }
}

impl Bot {
    /// Longest name the UI lets you type (`maxLength` of the name fields).
    pub const MAX_NAME: usize = 60;

    /// A name as typed, trimmed; an error if it's empty or too long.
    pub fn clean_name(name: &str) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Bot name is required".into());
        }
        if name.chars().count() > Self::MAX_NAME {
            return Err(format!("Bot name can be at most {} characters", Self::MAX_NAME));
        }
        Ok(name.to_string())
    }
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            time: "08:00".into(),
            days: Weekday::ALL.to_vec(),
            every_minutes: None,
            date: None,
            monthly: false,
            task: String::new(),
            notify: true,
            gmail: None,
        }
    }
}

impl Schedule {
    /// Shortest and longest interval, in minutes.
    pub const MIN_EVERY: u32 = 5;
    pub const MAX_EVERY: u32 = 24 * 60;
    /// Interval a new interval job starts with.
    pub const DEFAULT_EVERY: u32 = 30;

    /// A new interval job. Not notifying: a notification every few minutes is noise.
    pub fn interval() -> Self {
        Self { every_minutes: Some(Self::DEFAULT_EVERY), notify: false, ..Self::default() }
    }

    /// A new task on `date`, at the default time.
    pub fn on_date(date: chrono::NaiveDate) -> Self {
        Self { date: Some(date.format("%Y-%m-%d").to_string()), ..Self::default() }
    }

    /// `date`, if it's a task on a date.
    pub fn parsed_date(&self) -> Option<chrono::NaiveDate> {
        chrono::NaiveDate::parse_from_str(self.date.as_deref()?, "%Y-%m-%d").ok()
    }

    /// Checks `every_minutes`, or `time` for a daily job or a task on a date,
    /// `days`, or `date` for a task on a date, and the email feed.
    pub fn validate(&self) -> Result<(), String> {
        if let Some(feed) = &self.gmail {
            feed.validate()?;
        }
        match self.every_minutes {
            Some(n) if !(Self::MIN_EVERY..=Self::MAX_EVERY).contains(&n) => {
                return Err(format!("Pick an interval from {} minutes to 24 hours", Self::MIN_EVERY));
            }
            Some(_) if self.date.is_some() => return Err("An interval job can't also run on a date".into()),
            Some(_) => {}
            None if !crate::setup::valid_time(&self.time) => return Err(format!("{} is not a valid time", self.time)),
            None => {}
        }
        match &self.date {
            Some(date) if self.parsed_date().is_none() => Err(format!("{date} is not a valid date")),
            Some(_) => Ok(()),
            None if self.days.is_empty() => Err("Pick at least one day".into()),
            None => Ok(()),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Weekday {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

impl Weekday {
    pub const ALL: [Weekday; 7] = [
        Weekday::Mon,
        Weekday::Tue,
        Weekday::Wed,
        Weekday::Thu,
        Weekday::Fri,
        Weekday::Sat,
        Weekday::Sun,
    ];
}

impl From<chrono::Weekday> for Weekday {
    fn from(day: chrono::Weekday) -> Self {
        Weekday::ALL[day.num_days_from_monday() as usize]
    }
}

/// Who is driving the computer shown in a Computer card.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Control {
    User,
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MessageBody {
    User { text: String },
    /// A bot's reply; `job` = the result of a scheduled job or Run now
    /// (TASK-005 folds a run of them into the latest one). Not stored when false.
    Agent {
        text: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        job: bool,
    },
    System { text: String },
    Computer { prompt: String, control: Control },
    /// Onboarding question answered with one of a few buttons.
    SetupChoice { step: String, question: String, options: Vec<String>, selected: Option<String> },
    /// Onboarding: when a job runs; `every_minutes` set for an interval job,
    /// `date` for a task on a date.
    SetupSchedule {
        time: String,
        days: Vec<Weekday>,
        // Variant fields aren't renamed by `rename_all`; the UI reads camelCase.
        #[serde(default, rename = "everyMinutes")]
        every_minutes: Option<u32>,
        #[serde(default)]
        date: Option<String>,
        #[serde(default)]
        monthly: bool,
        notify: bool,
        submitted: bool,
    },
    /// Onboarding: folders the agent may read.
    SetupFolders { folders: Vec<String>, submitted: bool },
    /// Onboarding: the final config for the user to confirm or edit. With
    /// `previous`, a change made with `/setup`, shown against the saved config.
    SetupReview {
        config: AgentConfig,
        confirmed: bool,
        #[serde(default)]
        previous: Option<AgentConfig>,
        /// The new name, when a `/setup` change renames the bot.
        #[serde(default)]
        name: Option<String>,
        /// Replaced by a newer change, or `/setup` was closed without saving.
        #[serde(default)]
        discarded: bool,
    },
    /// `/setup` on a set-up bot: its current config and how to change it.
    SetupCurrent { config: AgentConfig },
    /// Claude Code asks before using a tool, or asks the user something with
    /// `AskUserQuestion` (`questions`). Answered with `answer_permission`.
    Permission {
        request_id: String,
        tool: String,
        /// What the tool is for, e.g. a Bash command's description.
        summary: String,
        /// The command, file or URL, or the whole input as JSON.
        detail: String,
        /// The tool input, sent back as is when approved.
        input: Value,
        #[serde(default)]
        questions: Vec<Question>,
        status: PermissionStatus,
        /// Picked option labels by question (comma-separated if several).
        #[serde(default)]
        answers: BTreeMap<String, String>,
        /// Who asked: the CLI (answered through its stdin) or Kbot's own
        /// Gmail tools server (answered to the waiting tool call, TASK-024).
        /// Cards saved before TASK-024 have none and are the CLI's.
        #[serde(default)]
        origin: PermissionOrigin,
    },
    /// In a member's chat: a brief or review from its team's orchestrator.
    Brief {
        /// The orchestrator's name.
        from: String,
        /// The member's name.
        to: String,
        text: String,
        /// Sent back after a review rather than a first brief.
        review: bool,
    },
    /// In a team chat: a member's reply to an @mention.
    Member {
        #[serde(rename = "botId")]
        bot_id: String,
        name: String,
        text: String,
    },
    /// In a team chat: the tasks of a request and how they're going.
    Plan(PlanCard),
}

/// One question of an `AskUserQuestion` call, as Claude Code sends it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Question {
    pub question: String,
    pub header: String,
    pub options: Vec<QuestionOption>,
    pub multi_select: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct QuestionOption {
    pub label: String,
    pub description: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PermissionStatus {
    Pending,
    Approved,
    Denied,
    Answered,
    /// The run ended (finished, stopped or the app quit) before an answer.
    Expired,
    /// Kbot's Gmail tools stopped waiting for an answer (TASK-024 A5).
    #[serde(rename = "timedOut")]
    TimedOut,
}

/// Who made a `Permission` card (TASK-024 P6).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PermissionOrigin {
    /// Claude Code asked; the answer goes to its stdin.
    #[default]
    Cli,
    /// Kbot's Gmail tools server asked; the answer goes to the waiting call.
    Kbot,
}

/// What bots may do with one Gmail tool (TASK-024), saved app-wide in
/// `connectors.permissions`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ToolPermission {
    /// Always allow: runs without asking.
    Allow,
    /// Needs approval: a card in the bot's chat first.
    Ask,
    /// Blocked: never runs.
    Block,
}

/// Answer to a `Permission` card, sent with `answer_permission`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PermissionAnswer {
    Allow,
    Deny,
    /// `AskUserQuestion`: picked option labels by question.
    Answers { answers: BTreeMap<String, String> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub created_at: i64,
    #[serde(flatten)]
    pub body: MessageBody,
}

impl MessageBody {
    /// A bot's reply in a chat (not a job result).
    pub fn agent(text: impl Into<String>) -> Self {
        MessageBody::Agent { text: text.into(), job: false }
    }
}

impl Message {
    pub fn new(body: MessageBody) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            created_at: chrono::Utc::now().timestamp_millis(),
            body,
        }
    }
}

/// Answer to an onboarding card, sent with `answer_setup`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SetupAnswer {
    Choice { option: String },
    Schedule {
        time: String,
        days: Vec<Weekday>,
        #[serde(default, rename = "everyMinutes")]
        every_minutes: Option<u32>,
        #[serde(default)]
        date: Option<String>,
        #[serde(default)]
        monthly: bool,
        notify: bool,
    },
    Folders { folders: Vec<String> },
    Review { instructions: String, task: Option<String> },
}

/// Payload of the `kbot://run` event: an agent run started or finished.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEvent {
    pub bot_id: String,
    pub running: bool,
}

/// Payload of the `kbot://message` event: a message was added or changed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageEvent {
    pub bot_id: String,
    pub message: Message,
}

/// What a memory fact is about (PRD B.1).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MemoryKind {
    Profile,
    Preference,
    Fact,
    Decision,
    Task,
}

impl MemoryKind {
    /// The stored and displayed name (`profile`…), as in the `kind` column.
    pub fn label(self) -> &'static str {
        match self {
            Self::Profile => "profile",
            Self::Preference => "preference",
            Self::Fact => "fact",
            Self::Decision => "decision",
            Self::Task => "task",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "profile" => Self::Profile,
            "preference" => Self::Preference,
            "fact" => Self::Fact,
            "decision" => Self::Decision,
            "task" => Self::Task,
            _ => return None,
        })
    }
}

/// Who wrote a fact: the summarizer (`auto`) or the user. The summarizer may
/// not change or remove `user` facts.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MemorySource {
    Auto,
    User,
}

impl MemorySource {
    pub fn label(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::User => "user",
        }
    }
}

/// Who made the change a memory revision (undo snapshot) was saved before.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RevisionReason {
    Auto,
    User,
    Clear,
    Rotate,
    /// The state before an Undo (TASK-006). Never a target of the next
    /// Undo, so pressing Undo twice goes two steps back.
    Undo,
}

impl RevisionReason {
    pub fn label(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::User => "user",
            Self::Clear => "clear",
            Self::Rotate => "rotate",
            Self::Undo => "undo",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "auto" => Self::Auto,
            "clear" => Self::Clear,
            "rotate" => Self::Rotate,
            "undo" => Self::Undo,
            _ => Self::User,
        }
    }
}

/// One remembered fact (`bot_memory_items`, active rows only).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItem {
    pub id: String,
    pub kind: MemoryKind,
    pub text: String,
    pub source: MemorySource,
    pub pinned: bool,
    /// 1–3; user facts are 2.
    pub importance: u8,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A bot's memory as the UI sees it (`bot_memory` command).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    pub summary: String,
    /// Bumped on every change; 0 = never written.
    pub version: i64,
    /// Last message folded into memory (`messages.created_at`, ms).
    pub watermark_at: Option<i64>,
    pub updated_at: Option<i64>,
    /// Active facts in fill order (`memory::sort`).
    pub items: Vec<MemoryItem>,
    /// Length of `memory::block` in chars, for the token meter.
    pub block_chars: usize,
    /// `Couldn't update memory: {reason}` while automatic updates are stopped
    /// after 3 failures in a row (TASK-005); kept in memory only, so always
    /// `None` from `Store` and cleared by a restart.
    #[serde(default)]
    pub error: Option<String>,
    /// Whether Undo has a step to go back to (TASK-006): a revision other
    /// than an `undo` one is kept.
    #[serde(default)]
    pub can_undo: bool,
}

/// `update_memory_item`: only the fields given change.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MemoryItemPatch {
    pub text: Option<String>,
    pub kind: Option<MemoryKind>,
    pub pinned: Option<bool>,
}

/// What the summarizer returns (PRD B.4 schema) plus how far it read.
/// TASK-005 parses its reply into this; `Store::apply_memory_ops` checks it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MemoryOps {
    pub summary: Option<String>,
    pub add: Vec<NewFact>,
    pub update: Vec<FactUpdate>,
    pub remove: Vec<String>,
    /// Newest message the summarizer read (ms).
    pub watermark_at: Option<i64>,
}

fn two() -> u8 {
    2
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewFact {
    pub kind: MemoryKind,
    pub text: String,
    #[serde(default = "two")]
    pub importance: u8,
    #[serde(default)]
    pub source_message_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FactUpdate {
    pub id: String,
    pub text: String,
}

/// An undo snapshot: the memory as it was at `version`, saved just before
/// the change `reason` made.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRevision {
    pub id: i64,
    pub version: i64,
    pub reason: RevisionReason,
    pub created_at: i64,
}

/// Payload of the `kbot://memory` event: a bot's memory changed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEvent {
    pub bot_id: String,
}

/// Where a connector stands (TASK-018). Stored as `connectors.status`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorStatus {
    /// A Google client is imported; Gmail isn't connected.
    ClientOnly,
    Connected,
    /// Was connected; Google no longer accepts the sign-in.
    Reconnect,
}

/// The Gmail connector as the UI sees it (TASK-018). Never carries the
/// client secret or a token: those live in the OS keychain (and memory).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Connector {
    /// `"gmail"`.
    pub id: String,
    pub project_id: String,
    pub client_id: String,
    /// The signed-in Google account; kept in `reconnect` so the UI can say who.
    pub account: Option<String>,
    /// Granted scopes, space-separated.
    pub scopes: Option<String>,
    pub status: ConnectorStatus,
    pub connected_at: Option<i64>,
}

/// What `connect_gmail` resolves with.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    pub account: String,
    pub status: ConnectorStatus,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TASK-024 U10: the new card status and origin, and tool permissions.
    #[test]
    fn permission_serde() {
        assert_eq!(serde_json::to_string(&PermissionStatus::TimedOut).unwrap(), r#""timedOut""#);
        assert_eq!(serde_json::from_str::<PermissionStatus>(r#""timedOut""#).unwrap(), PermissionStatus::TimedOut);
        assert_eq!(serde_json::to_string(&PermissionStatus::Expired).unwrap(), r#""expired""#);
        for (p, text) in [(ToolPermission::Allow, "allow"), (ToolPermission::Ask, "ask"), (ToolPermission::Block, "block")] {
            assert_eq!(serde_json::to_string(&p).unwrap(), format!("\"{text}\""));
            assert_eq!(serde_json::from_str::<ToolPermission>(&format!("\"{text}\"")).unwrap(), p);
        }
        assert!(serde_json::from_str::<ToolPermission>(r#""Allow""#).is_err());
        // A card saved before TASK-024 has no origin: Claude Code's.
        let old = r#"{"type":"permission","request_id":"r1","tool":"Bash","summary":"","detail":"ls","input":{},"status":"pending"}"#;
        let MessageBody::Permission { origin, status, .. } = serde_json::from_str::<MessageBody>(old).unwrap() else { panic!() };
        assert_eq!((origin, status), (PermissionOrigin::Cli, PermissionStatus::Pending));
        let card = MessageBody::Permission {
            request_id: "kbot-1".into(),
            tool: "Read Gmail thread".into(),
            summary: "Q4 numbers".into(),
            detail: String::new(),
            input: serde_json::json!({"thread_id": "t1", "offset": 0}),
            questions: Vec::new(),
            status: PermissionStatus::TimedOut,
            answers: BTreeMap::new(),
            origin: PermissionOrigin::Kbot,
        };
        let json = serde_json::to_value(&card).unwrap();
        assert_eq!(json["origin"], "kbot");
        assert_eq!(json["status"], "timedOut");
        assert_eq!(serde_json::to_value(serde_json::from_value::<MessageBody>(json.clone()).unwrap()).unwrap(), json);
        assert_eq!(serde_json::to_value(PermissionOrigin::Cli).unwrap(), "cli");
    }

    /// TASK-021 U1: the feed's JSON shape, and configs saved before it.
    #[test]
    fn gmail_feed_serde() {
        let feed = GmailFeed::default();
        assert_eq!(feed, GmailFeed { query: "is:unread".into(), since_last_run: true, max: 25 });
        assert_eq!(GmailFeed::DEFAULT_MAX, 25);
        let json = serde_json::to_value(&feed).unwrap();
        assert_eq!(json, serde_json::json!({"query": "is:unread", "sinceLastRun": true, "max": 25}));
        assert_eq!(serde_json::from_value::<GmailFeed>(json).unwrap(), feed);
        let custom: GmailFeed = serde_json::from_str(r#"{"query":"from:a","sinceLastRun":false,"max":10}"#).unwrap();
        assert_eq!(custom, GmailFeed { query: "from:a".into(), since_last_run: false, max: 10 });

        assert_eq!(Schedule::default().gmail, None);
        let old: Schedule = serde_json::from_str(r#"{"time":"08:00","days":["mon"],"task":"Brief me","notify":true}"#).unwrap();
        assert_eq!(old.gmail, None, "a schedule saved before TASK-021 has no feed");
        let off = serde_json::to_value(Schedule::default()).unwrap();
        assert_eq!(off["gmail"], serde_json::Value::Null);
        let on = Schedule { gmail: Some(feed.clone()), ..Schedule::default() };
        let back: Schedule = serde_json::from_str(&serde_json::to_string(&on).unwrap()).unwrap();
        assert_eq!(back, on);
        let config: AgentConfig = serde_json::from_str(
            r#"{"schedule":{"time":"08:00","days":["mon"],"gmail":{"query":"newer_than:1d","sinceLastRun":false,"max":50}}}"#,
        )
        .unwrap();
        assert_eq!(config.schedule.unwrap().gmail, Some(GmailFeed { query: "newer_than:1d".into(), since_last_run: false, max: 50 }));
    }

    /// TASK-021 U2: only an empty custom search is refused.
    #[test]
    fn gmail_feed_validate() {
        let with = |query: &str, since_last_run: bool, max: u32| Schedule {
            gmail: Some(GmailFeed { query: query.into(), since_last_run, max }),
            ..Schedule::default()
        };
        for query in ["", "  ", "\t\n"] {
            assert_eq!(with(query, false, 25).validate(), Err(EMPTY_SEARCH.to_string()), "{query:?}");
        }
        assert_eq!(EMPTY_SEARCH, "Type a Gmail search, or pick another option.");
        assert_eq!(with("is:unread", true, 25).validate(), Ok(()));
        assert_eq!(with("", true, 25).validate(), Ok(()), "since the last run needs no text");
        assert_eq!(with("newer_than:1d", false, 25).validate(), Ok(()));
        assert_eq!(with("from:alice@example.com has:attachment", false, 100).validate(), Ok(()));
        assert_eq!(Schedule::default().validate(), Ok(()), "no feed");
        assert_eq!(with("is:unread", true, 0).validate(), Ok(()), "max isn't checked (J11)");
        assert_eq!(with("is:unread", true, 500).validate(), Ok(()));
        // The schedule's own checks still come first for the rest.
        let no_days = Schedule { days: Vec::new(), ..with("x", false, 25) };
        assert_eq!(no_days.validate(), Err("Pick at least one day".to_string()));
    }

    #[test]
    fn a_bot_overrides_the_app_provider_model_and_effort() {
        let settings = AppSettings {
            provider: Provider::Claude,
            default_model: "claude-opus-5-5".into(),
            codex_model: Some("gpt-5.2-codex".into()),
            antigravity_model: None,
            effort: Effort::Medium,
            theme: Theme::Light,
            memory_rotate_tokens: DEFAULT_ROTATE_TOKENS,
        };
        let follows = AgentConfig::default();
        assert_eq!(settings.provider_for(&follows), Provider::Claude);
        assert_eq!(settings.model_for(&follows).as_deref(), Some("claude-opus-5-5"));
        assert_eq!(settings.effort_for(&follows), Effort::Medium);

        let sonnet = AgentConfig { model: Some("claude-sonnet-5-5".into()), effort: Some(Effort::High), ..follows.clone() };
        assert_eq!(settings.model_for(&sonnet).as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(settings.effort_for(&sonnet), Effort::High);

        // On Codex, the Claude model is ignored and Codex's is used.
        let codex = AgentConfig { provider: Some(Provider::Codex), ..sonnet.clone() };
        assert_eq!(settings.provider_for(&codex), Provider::Codex);
        assert_eq!(settings.model_for(&codex).as_deref(), Some("gpt-5.2-codex"));

        // Antigravity follows its own settings unless a model is named.
        let agy = AgentConfig { provider: Some(Provider::Antigravity), ..sonnet };
        assert_eq!(settings.provider_for(&agy), Provider::Antigravity);
        assert_eq!(settings.model_for(&agy), None);
        let neon = AgentConfig { antigravity_model: Some("gemini-4-neon".into()), ..agy };
        assert_eq!(settings.model_for(&neon).as_deref(), Some("gemini-4-neon"));
        let app_agy = AppSettings { antigravity_model: Some("claude-opus-5-5".into()), ..settings.clone() };
        let follows_agy = AgentConfig { provider: Some(Provider::Antigravity), ..follows.clone() };
        assert_eq!(app_agy.model_for(&follows_agy).as_deref(), Some("claude-opus-5-5"));
        assert_eq!(serde_json::to_value(Provider::Antigravity).unwrap(), "antigravity");

        // Old configs without the new fields follow the app.
        let old: AgentConfig = serde_json::from_str(r#"{"model":"opus"}"#).unwrap();
        assert_eq!((old.provider, old.effort), (None, None));
    }

    #[test]
    fn rotate_tokens_only_take_the_offered_values() {
        let settings = |memory_rotate_tokens| AppSettings {
            provider: Provider::Claude,
            default_model: DEFAULT_MODEL.into(),
            codex_model: None,
            antigravity_model: None,
            effort: Effort::Medium,
            theme: Theme::Light,
            memory_rotate_tokens,
        };
        assert_eq!(ROTATE_CHOICES, [0, 50_000, 100_000, 150_000]);
        for v in ROTATE_CHOICES {
            assert_eq!(settings(v).validate(), Ok(()), "{v}");
        }
        for v in [12_345, 1, 99_999, 200_000] {
            assert_eq!(settings(v).validate(), Err("Choose when to refresh long conversations.".into()), "{v}");
        }
        assert_eq!(DEFAULT_ROTATE_TOKENS, 100_000);
    }

    fn node(id: &str, member: &str, step: u32, after: &[&str]) -> FlowNode {
        FlowNode {
            id: id.into(),
            member_id: member.into(),
            step,
            after: after.iter().map(|a| a.to_string()).collect(),
            ..FlowNode::default()
        }
    }

    #[test]
    fn for_new_bot_turns_on_web_and_tools() {
        let fresh = AgentConfig::for_new_bot();
        assert!(fresh.web_access && fresh.extended_tools);
        assert_eq!(fresh, AgentConfig { web_access: true, extended_tools: true, ..Default::default() });
        assert!(fresh.memory);
        let isolated = AgentConfig::default();
        assert!(!isolated.web_access && !isolated.extended_tools);
    }

    #[test]
    fn memory_is_on_by_default_for_every_config() {
        assert!(AgentConfig::default().memory);
        assert!(AgentConfig::for_new_bot().memory);
        let empty: AgentConfig = serde_json::from_str("{}").unwrap();
        assert!(empty.memory);
        assert_eq!(empty, AgentConfig::default());
        let old: AgentConfig = serde_json::from_str(r#"{"webAccess":true}"#).unwrap();
        assert!(old.memory);
        let off: AgentConfig = serde_json::from_str(r#"{"memory":false}"#).unwrap();
        assert!(!off.memory);
        assert_eq!(serde_json::to_value(AgentConfig::default()).unwrap()["memory"], true);
    }

    // TASK-022 M13 (AC-11)
    #[test]
    fn bot_connectors_default_off() {
        let old: AgentConfig = serde_json::from_str(r#"{"instructions":"Hi","memory":true}"#).unwrap();
        assert!(!old.connectors.gmail);
        assert!(!AgentConfig::default().connectors.gmail);
        assert!(!AgentConfig::for_new_bot().connectors.gmail);
        let partial: AgentConfig = serde_json::from_str(r#"{"connectors":{}}"#).unwrap();
        assert!(!partial.connectors.gmail);
        let on: AgentConfig = serde_json::from_str(r#"{"connectors":{"gmail":true}}"#).unwrap();
        assert!(on.connectors.gmail);
        let value = serde_json::to_value(&on).unwrap();
        assert_eq!(value["connectors"], serde_json::json!({ "gmail": true }));
        let back: AgentConfig = serde_json::from_value(value).unwrap();
        assert_eq!(back, on);
        assert_eq!(serde_json::to_value(AgentConfig::default()).unwrap()["connectors"]["gmail"], false);
    }

    #[test]
    fn revision_reasons_round_trip() {
        for r in [RevisionReason::Auto, RevisionReason::User, RevisionReason::Clear, RevisionReason::Rotate, RevisionReason::Undo] {
            assert_eq!(RevisionReason::parse(r.label()), r);
        }
        assert_eq!(RevisionReason::Undo.label(), "undo");
        assert_eq!(RevisionReason::parse("something else"), RevisionReason::User);
    }

    #[test]
    fn memory_types_serialize_camel_case() {
        let item = MemoryItem {
            id: "i".into(),
            kind: MemoryKind::Preference,
            text: "Answer in Vietnamese".into(),
            source: MemorySource::User,
            pinned: true,
            importance: 2,
            created_at: 1,
            updated_at: 2,
        };
        let memory = Memory { summary: "s".into(), version: 3, watermark_at: Some(5), updated_at: None, items: vec![item], block_chars: 9, error: None, can_undo: true };
        let json = serde_json::to_value(&memory).unwrap();
        for key in ["summary", "version", "watermarkAt", "updatedAt", "items", "blockChars", "error", "canUndo"] {
            assert!(json.get(key).is_some(), "{key}");
        }
        assert_eq!(json["items"][0]["kind"], "preference");
        assert_eq!(json["items"][0]["source"], "user");
        assert_eq!(json["items"][0]["createdAt"], 1);
        assert!(json["updatedAt"].is_null());
        assert_eq!(json["canUndo"], true);
        assert_eq!(serde_json::from_value::<Memory>(json).unwrap(), memory);
        // Older payloads without `canUndo` read as `false`.
        let old: Memory = serde_json::from_str(r#"{"summary":"","version":0,"watermarkAt":null,"updatedAt":null,"items":[],"blockChars":0}"#).unwrap();
        assert!(!old.can_undo);
        assert!(serde_json::from_str::<MemoryKind>(r#""secret""#).is_err());

        let ops: MemoryOps = serde_json::from_str(
            r#"{"summary":"S","add":[{"kind":"fact","text":"a"},{"kind":"task","text":"b","importance":3}],
                "update":[{"id":"x","text":"y"}],"remove":["z"]}"#,
        )
        .unwrap();
        assert_eq!(ops.summary.as_deref(), Some("S"));
        assert_eq!((ops.add[0].importance, ops.add[1].importance), (2, 3));
        assert_eq!(ops.add[1].kind, MemoryKind::Task);
        assert_eq!((ops.update[0].id.as_str(), ops.remove[0].as_str()), ("x", "z"));
        assert_eq!(ops.watermark_at, None);
        let empty: MemoryOps = serde_json::from_str("{}").unwrap();
        assert!(empty.add.is_empty() && empty.summary.is_none());
        let patch: MemoryItemPatch = serde_json::from_str(r#"{"pinned":true}"#).unwrap();
        assert_eq!((patch.text, patch.kind, patch.pinned), (None, None, Some(true)));
        for kind in [MemoryKind::Profile, MemoryKind::Preference, MemoryKind::Fact, MemoryKind::Decision, MemoryKind::Task] {
            assert_eq!(MemoryKind::parse(kind.label()), Some(kind));
        }
        for reason in [RevisionReason::Auto, RevisionReason::User, RevisionReason::Clear, RevisionReason::Rotate] {
            assert_eq!(RevisionReason::parse(reason.label()), reason);
        }
    }

    #[test]
    fn old_configs_stay_isolated() {
        let old: AgentConfig = serde_json::from_str(r#"{"webAccess":true}"#).unwrap();
        assert!(old.web_access);
        assert!(!old.extended_tools);
        let empty: AgentConfig = serde_json::from_str("{}").unwrap();
        assert!(!empty.web_access && !empty.extended_tools);
        assert!(old.memory && empty.memory);
    }

    #[test]
    fn flow_normalizes_steps_members_and_waits() {
        let flow = Flow {
            nodes: vec![
                node("c", "m3", 7, &["a", "c", "gone"]),
                node("a", "m1", 2, &["c"]),
                node("x", "stranger", 4, &[]),
                FlowNode { runs: 0, ..node("b", "m2", 2, &[]) },
                FlowNode { runs: 9, ..node("d", "m1", 9, &["b"]) },
            ],
            skip_unneeded: false,
        };
        let members = ["m1", "m2", "m3"].map(String::from);
        let flow = flow.normalized(&members);
        let ids: Vec<_> = flow.nodes.iter().map(|n| (n.id.as_str(), n.step)).collect();
        assert_eq!(ids, [("a", 0), ("b", 0), ("c", 1), ("d", 2)]);
        assert_eq!(flow.nodes[0].after, Vec::<String>::new());
        assert_eq!(flow.nodes[1].runs, 1);
        assert_eq!(flow.nodes[2].after, vec!["a".to_string()]);
        assert_eq!(flow.nodes[3].runs, Flow::MAX_RUNS);
        // An explicit wait, or the whole step before.
        assert_eq!(flow.waits_for(&flow.nodes[3]), vec!["b".to_string()]);
        assert_eq!(flow.waits_for(&flow.nodes[2]), vec!["a".to_string()]);
        let c = FlowNode { after: Vec::new(), ..flow.nodes[2].clone() };
        assert_eq!(flow.waits_for(&c), vec!["a".to_string(), "b".to_string()]);
        assert!(flow.waits_for(&flow.nodes[0]).is_empty());
    }

    #[test]
    fn team_messages_round_trip() {
        let body = MessageBody::Member { bot_id: "b".into(), name: "R".into(), text: "hi".into() };
        let json = serde_json::to_value(&body).unwrap();
        assert_eq!(json["type"], "member");
        assert_eq!(json["botId"], "b");
        let card = MessageBody::Plan(PlanCard { mode: TeamMode::Auto, state: PlanState::Running, tasks: Vec::new() });
        let json = serde_json::to_value(&card).unwrap();
        assert_eq!(json["type"], "plan");
        assert_eq!(json["state"], "running");
        assert!(matches!(serde_json::from_value::<MessageBody>(json).unwrap(), MessageBody::Plan(_)));
    }

    #[test]
    fn agent_job_flag_serde() {
        let old: Message = serde_json::from_str(r#"{"id":"m","createdAt":1,"type":"agent","text":"hi"}"#).unwrap();
        assert!(matches!(old.body, MessageBody::Agent { job: false, .. }), "old rows load as non-job");
        let job: MessageBody = serde_json::from_str(r#"{"type":"agent","text":"r","job":true}"#).unwrap();
        assert!(matches!(&job, MessageBody::Agent { job: true, text } if text == "r"));
        assert_eq!(serde_json::to_string(&job).unwrap(), r#"{"type":"agent","text":"r","job":true}"#);
        assert_eq!(serde_json::to_string(&MessageBody::agent("hi")).unwrap(), r#"{"type":"agent","text":"hi"}"#);
    }
}

