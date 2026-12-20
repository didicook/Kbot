//! Claude Code CLI runtime. Agents run as `claude -p` child processes on the
//! user's Claude subscription (never an API key): this module finds the
//! binary, checks how it is signed in, builds the command line and parses its
//! `stream-json` output.
//!
//! Tested against Claude Code 2.1.310. The parser ignores event types and
//! fields it doesn't know, so newer CLI versions keep working.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::Notify;
use tokio::sync::mpsc::UnboundedReceiver;

use crate::events;
use crate::models::Effort;
use crate::AppState;

/// `--permission-mode` for agent runs: every tool call runs without asking,
/// including shell commands and file changes anywhere on the computer.
pub const PERMISSION_MODE: &str = "bypassPermissions";

/// The Claude Code tools a run gets.
#[derive(Debug, Clone, PartialEq)]
pub enum Tools {
    /// No tools: onboarding helpers that only answer in JSON.
    None,
    /// Claude Code's default set, minus these.
    AllExcept(Vec<&'static str>),
}

/// Variables that would make the CLI bill an API key or a cloud provider
/// instead of the user's subscription. Removed from every child process.
const API_ENV: [&str; 6] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

const STATUS_TTL: Duration = Duration::from_secs(10 * 60);

/// Claude Code's timeout for one MCP tool call, in milliseconds (TASK-024
/// Step 5 fix r1). Its default (about 60 s) ends a Gmail call that waits on
/// an approval card; Kbot's wait is `mcp_server::APPROVAL_WAIT` (4 minutes).
pub const MCP_TOOL_TIMEOUT_ENV: &str = "MCP_TOOL_TIMEOUT";
/// 5 minutes, the same as Codex's `tool_timeout_sec` (`mcp_server::TOOL_TIMEOUT_SECS`).
pub const MCP_TOOL_TIMEOUT_MS: u64 = crate::mcp_server::TOOL_TIMEOUT_SECS as u64 * 1000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ClaudeStatus {
    NotInstalled,
    LoggedOut,
    /// Signed in, but billed through an API key, Bedrock, Vertex...
    NotSubscription { auth_method: String },
    Ready { subscription: String, email: Option<String> },
}

/// Parses `claude auth status --json`.
pub fn parse_status(json: &str) -> ClaudeStatus {
    let Ok(v) = serde_json::from_str::<Value>(json) else {
        return ClaudeStatus::LoggedOut;
    };
    let text = |key: &str| v.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    if v.get("loggedIn").and_then(Value::as_bool) != Some(true) {
        return ClaudeStatus::LoggedOut;
    }
    let (method, provider, subscription) = (text("authMethod"), text("apiProvider"), text("subscriptionType"));
    if method != "claude.ai" || provider != "firstParty" {
        let auth_method = if provider.is_empty() || provider == "firstParty" { method } else { provider };
        return ClaudeStatus::NotSubscription { auth_method };
    }
    if subscription.is_empty() {
        return ClaudeStatus::NotSubscription { auth_method: "claude.ai without a subscription".into() };
    }
    let email = Some(text("email")).filter(|e| !e.is_empty());
    ClaudeStatus::Ready { subscription, email }
}

/// Located binary plus the last auth check, shared by all runs.
#[derive(Default)]
pub struct Claude {
    status: Mutex<Option<(Instant, ClaudeStatus)>>,
    bin: Mutex<Option<PathBuf>>,
}

/// Where to look for `claude`. An app opened from Finder doesn't inherit the
/// shell's PATH, so the usual install locations are tried before the login shell.
fn find_binary(configured: Option<String>) -> Option<PathBuf> {
    let is_file = |p: &PathBuf| p.is_file();
    // Lets e2e tests substitute a fake CLI.
    if let Some(p) = std::env::var_os("KBOT_CLAUDE_BIN").map(PathBuf::from).filter(is_file) {
        return Some(p);
    }
    if let Some(p) = configured.map(PathBuf::from).filter(is_file) {
        return Some(p);
    }
    let exe = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut candidates = Vec::new();
    if let Some(home) = std::env::home_dir() {
        candidates.push(home.join(".local/bin").join(exe));
        candidates.push(home.join(".claude/local").join(exe));
    }
    candidates.extend(["/opt/homebrew/bin/claude", "/usr/local/bin/claude"].map(PathBuf::from));
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|dir| dir.join(exe)));
    }
    if let Some(p) = candidates.into_iter().find(is_file) {
        return Some(p);
    }
    login_shell_lookup()
}

#[cfg(unix)]
fn login_shell_lookup() -> Option<PathBuf> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = std::process::Command::new(shell)
        .args(["-lc", "command -v claude"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let path = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    path.is_file().then_some(path)
}

#[cfg(not(unix))]
fn login_shell_lookup() -> Option<PathBuf> {
    None
}

/// A `claude` command with the API-key variables removed.
fn command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    for key in API_ENV {
        cmd.env_remove(key);
    }
    // The CLI may need tools next to it (e.g. a Node install) that a Finder
    // launch has no PATH entry for.
    if let Some(dir) = bin.parent() {
        let mut paths = vec![dir.to_path_buf()];
        paths.extend(std::env::var_os("PATH").iter().flat_map(std::env::split_paths));
        if let Ok(path) = std::env::join_paths(paths) {
            cmd.env("PATH", path);
        }
    }
    // Claude Code gets Kbot's MCP secret in `--mcp-config` only; an inherited
    // value never reaches the bot (TASK-023 D3).
    cmd.env_remove(crate::mcp_server::TOKEN_ENV);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd
}

/// Deletes Claude Code's state for the project at `cwd` (its transcripts,
/// file history and config entry) with `claude purge`. Works after `cwd` is
/// gone. Best effort: failures are only logged.
pub async fn purge(app: &AppHandle, cwd: &Path) {
    let state = app.state::<AppState>();
    let bin = match state.claude.binary() {
        Some(bin) => Some(bin),
        None => {
            let configured = state.store.lock().unwrap().app_setting("claude_path");
            tauri::async_runtime::spawn_blocking(move || find_binary(configured)).await.ok().flatten()
        }
    };
    let Some(bin) = bin else { return };
    let mut cmd = command(&bin);
    cmd.arg("purge").arg("--yes").arg(cwd);
    match tokio::time::timeout(Duration::from_secs(30), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {}
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            // Exits 1 when Claude Code never ran there.
            if !stderr.contains("No Claude Code project state found") {
                eprintln!("claude purge {} failed: {}", cwd.display(), stderr.trim());
            }
        }
        Ok(Err(e)) => eprintln!("claude purge {} failed: {e}", cwd.display()),
        Err(_) => eprintln!("claude purge {} timed out", cwd.display()),
    }
}

impl Claude {
    pub fn binary(&self) -> Option<PathBuf> {
        self.bin.lock().unwrap().clone()
    }

    /// Forgets the cached auth check, e.g. after a run failed.
    pub fn invalidate(&self) {
        *self.status.lock().unwrap() = None;
    }
}

/// The current auth status, cached for 10 minutes unless `refresh`.
/// Emits `kbot://claude` when it changes.
pub async fn status(app: &AppHandle, refresh: bool) -> ClaudeStatus {
    let state = app.state::<AppState>();
    if !refresh
        && let Some((at, status)) = state.claude.status.lock().unwrap().clone()
        && at.elapsed() < STATUS_TTL
    {
        return status;
    }
    let configured = state.store.lock().unwrap().app_setting("claude_path");
    let bin = tauri::async_runtime::spawn_blocking(move || find_binary(configured)).await.ok().flatten();
    let status = match &bin {
        None => ClaudeStatus::NotInstalled,
        Some(bin) => {
            let mut cmd = command(bin);
            cmd.args(["auth", "status", "--json"]);
            match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
                // Prints JSON (and exits 1) when logged out too.
                Ok(Ok(out)) => parse_status(&String::from_utf8_lossy(&out.stdout)),
                Ok(Err(e)) => {
                    eprintln!("claude auth status failed: {e}");
                    ClaudeStatus::NotInstalled
                }
                Err(_) => {
                    eprintln!("claude auth status timed out");
                    ClaudeStatus::LoggedOut
                }
            }
        }
    };
    *state.claude.bin.lock().unwrap() = bin;
    let previous = state.claude.status.lock().unwrap().replace((Instant::now(), status.clone()));
    if previous.map(|(_, s)| s) != Some(status.clone()) {
        events::claude_status(app, &status);
    }
    status
}

/// Which Claude session a run continues.
#[derive(Debug, Clone, PartialEq)]
pub enum Session {
    /// Start the bot's session with this id.
    New(String),
    Resume(String),
    /// One-off call that isn't saved (onboarding helpers).
    Ephemeral,
}

/// Kbot's Gmail tools server for one run (TASK-023). `secret` is the run's
/// `Ticket.mcp_secret`: never logged, never in `Debug`.
#[derive(Clone, PartialEq)]
pub struct McpServer {
    pub url: String,
    pub secret: String,
}

impl std::fmt::Debug for McpServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpServer").field("url", &self.url).field("secret", &"<hidden>").finish()
    }
}

/// `--mcp-config` value naming Kbot's server (TASK-023 A3.2).
pub fn mcp_config_json(server: &McpServer) -> String {
    json!({"mcpServers": {crate::mcp_server::SERVER_NAME: {
        "type": "http",
        "url": server.url,
        "headers": {"Authorization": format!("Bearer {}", server.secret)},
    }}})
    .to_string()
}

#[derive(Debug, Clone)]
pub struct RunSpec {
    pub prompt: String,
    pub system_prompt: String,
    pub session: Session,
    pub tools: Tools,
    pub add_dirs: Vec<String>,
    pub model: Option<String>,
    pub effort: Option<Effort>,
    pub json_schema: Option<Value>,
    /// Empty working directory of the bot, so sessions never mix with a user project.
    pub cwd: PathBuf,
    /// Load the user's settings, CLAUDE.md, hooks, plugins and MCP servers,
    /// and connect Claude in Chrome (`AgentConfig::extended_tools`).
    pub extended_tools: bool,
    /// Kbot's Gmail server for this run, or `None` (TASK-023). Set only by
    /// `agent::run`; structured calls never get it.
    pub mcp: Option<McpServer>,
}

impl RunSpec {
    /// Command-line arguments; the prompt itself goes to stdin.
    pub fn args(&self) -> Vec<String> {
        let mut args: Vec<String> = [
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            // The prompt and answers to permission requests go to stdin as
            // JSON lines; Claude Code asks for permission on stdout.
            "--input-format",
            "stream-json",
            "--permission-prompt-tool",
            "stdio",
            "--permission-mode",
            PERMISSION_MODE,
        ]
        .map(String::from)
        .to_vec();
        let sources: &[&str] = match self.extended_tools {
            // The user's own setup, plus Claude in Chrome.
            true => &["--setting-sources", "user,project,local", "--chrome"],
            // No user/project settings, CLAUDE.md, hooks or MCP servers.
            false => &["--setting-sources", "", "--strict-mcp-config"],
        };
        args.extend(sources.iter().map(|s| s.to_string()));
        // Kbot's Gmail server for this process only: with `--strict-mcp-config`
        // the only server, else added to the user's own. `--mcp-config` is
        // variadic, so an option (`--system-prompt`) must follow it.
        if let Some(server) = &self.mcp {
            args.extend(["--mcp-config".into(), mcp_config_json(server)]);
        }
        args.extend(["--system-prompt".into(), self.system_prompt.clone()]);
        match &self.session {
            Session::New(id) => args.extend(["--session-id".into(), id.clone()]),
            Session::Resume(id) => args.extend(["--resume".into(), id.clone()]),
            Session::Ephemeral => args.push("--no-session-persistence".into()),
        }
        match &self.tools {
            Tools::None => args.extend(["--tools".into(), String::new()]),
            Tools::AllExcept(except) => {
                args.extend(["--tools".into(), "default".into()]);
                if !except.is_empty() {
                    args.extend(["--disallowedTools".into(), except.join(" ")]);
                }
            }
        }
        for dir in &self.add_dirs {
            args.extend(["--add-dir".into(), dir.clone()]);
        }
        if let Some(model) = &self.model {
            args.extend(["--model".into(), model.clone()]);
        }
        if let Some(effort) = self.effort {
            args.extend(["--effort".into(), effort.as_str().into()]);
        }
        if let Some(schema) = &self.json_schema {
            args.extend(["--json-schema".into(), schema.to_string()]);
        }
        args
    }
}

/// One parsed line of `--output-format stream-json`.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Init { session_id: String, api_key_source: String },
    /// A new text block starts; deltas that follow belong to it.
    TextStart,
    TextDelta(String),
    /// A finished text block (also sent without `--include-partial-messages`).
    Text(String),
    ToolUse { name: String, input: Value },
    /// Claude Code wants an OK before running a tool (or an answer, for
    /// `AskUserQuestion`); reply with `permission_reply`.
    PermissionRequest { request_id: String, tool: String, input: Value },
    /// The subscription's usage limit was hit. Unix seconds.
    RateLimited { resets_at: Option<i64> },
    Result { is_error: bool, text: Option<String>, errors: Vec<String>, structured: Option<Value> },
    /// How big the session's context was for one model call (TASK-007):
    /// an `assistant` line's `message.usage`, input + cache read + cache
    /// creation tokens. The last one of a turn is the session's size; the
    /// `result` line's `usage` is a sum over every call of the turn, so it is
    /// never read.
    Usage { context_tokens: u64 },
    /// Output a tool produced that went back into the session (a Codex
    /// command's output), in chars; counted into the size estimate.
    Output { chars: usize },
}

/// The context size of an `assistant` line's model call (TASK-007):
/// `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` of
/// its `message.usage` (a missing field counts 0); `None` without `usage`.
fn usage(line: &Value) -> Option<u64> {
    let usage = line.pointer("/message/usage").filter(|u| u.is_object())?;
    let field = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
    Some(field("input_tokens") + field("cache_read_input_tokens") + field("cache_creation_input_tokens"))
}

/// Parses one stdout line into the events it carries (an `assistant` line can
/// hold several content blocks). Unknown lines yield nothing.
pub fn parse_line(line: &str) -> Vec<Event> {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let str_at = |v: &Value, ptr: &str| v.pointer(ptr).and_then(Value::as_str).map(String::from);
    match v.get("type").and_then(Value::as_str).unwrap_or_default() {
        "system" if str_at(&v, "/subtype").as_deref() == Some("init") => vec![Event::Init {
            session_id: str_at(&v, "/session_id").unwrap_or_default(),
            api_key_source: str_at(&v, "/apiKeySource").unwrap_or_default(),
        }],
        "stream_event" => match str_at(&v, "/event/type").as_deref() {
            Some("content_block_start") if str_at(&v, "/event/content_block/type").as_deref() == Some("text") => {
                vec![Event::TextStart]
            }
            Some("content_block_delta") if str_at(&v, "/event/delta/type").as_deref() == Some("text_delta") => {
                str_at(&v, "/event/delta/text").map(Event::TextDelta).into_iter().collect()
            }
            _ => Vec::new(),
        },
        "assistant" => {
            let blocks = v.pointer("/message/content").and_then(Value::as_array);
            let mut events: Vec<Event> = blocks
                .into_iter()
                .flatten()
                .filter_map(|block| match block.get("type").and_then(Value::as_str)? {
                    "text" => Some(Event::Text(str_at(block, "/text")?)),
                    "tool_use" => Some(Event::ToolUse {
                        name: str_at(block, "/name")?,
                        input: block.get("input").cloned().unwrap_or(Value::Null),
                    }),
                    _ => None,
                })
                .collect();
            // After the line's content, so the last `Usage` of a turn is its last call's.
            events.extend(usage(&v).map(|context_tokens| Event::Usage { context_tokens }));
            events
        }
        "control_request" if str_at(&v, "/request/subtype").as_deref() == Some("can_use_tool") => {
            vec![Event::PermissionRequest {
                request_id: str_at(&v, "/request_id").unwrap_or_default(),
                tool: str_at(&v, "/request/tool_name").unwrap_or_default(),
                input: v.pointer("/request/input").cloned().unwrap_or(Value::Null),
            }]
        }
        "rate_limit_event" => {
            let status = str_at(&v, "/rate_limit_info/status").unwrap_or_default();
            if status == "rejected" {
                let resets_at = v.pointer("/rate_limit_info/resetsAt").and_then(Value::as_i64);
                vec![Event::RateLimited { resets_at }]
            } else {
                Vec::new()
            }
        }
        "result" => vec![Event::Result {
            is_error: v.get("is_error").and_then(Value::as_bool).unwrap_or(false),
            text: str_at(&v, "/result"),
            errors: v
                .get("errors")
                .and_then(Value::as_array)
                .map(|e| e.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            structured: v.get("structured_output").cloned().filter(|s| !s.is_null()),
        }],
        _ => Vec::new(),
    }
}

/// The stdin line answering a `PermissionRequest`: `Ok(input)` runs the
/// tool with that input, `Err(reason)` refuses it.
pub fn permission_reply(request_id: &str, decision: Result<Value, String>) -> String {
    let response = match decision {
        Ok(input) => json!({"behavior": "allow", "updatedInput": input}),
        Err(message) => json!({"behavior": "deny", "message": message}),
    };
    let reply = json!({
        "type": "control_response",
        "response": {"subtype": "success", "request_id": request_id, "response": response},
    });
    format!("{reply}\n")
}

/// How a run ended.
#[derive(Debug)]
pub enum Exit {
    /// The process exited by itself.
    Finished { success: bool, stderr: String },
    /// `cancel` was notified, or the event handler asked to stop.
    Stopped,
}

/// The `MCP_TOOL_TIMEOUT` a run's process gets, or `None` to leave its
/// environment alone: only a run with Kbot's Gmail server gets one, and a
/// value the user already has that is at least as long is kept. In own-setup
/// mode it covers the user's own MCP servers too (accepted, README).
fn mcp_tool_timeout(gmail: bool, inherited: Option<&std::ffi::OsStr>) -> Option<String> {
    let theirs = inherited.and_then(|v| v.to_str()).and_then(|v| v.trim().parse::<u64>().ok());
    match (gmail, theirs) {
        (false, _) => None,
        (true, Some(ms)) if ms >= MCP_TOOL_TIMEOUT_MS => None,
        (true, _) => Some(MCP_TOOL_TIMEOUT_MS.to_string()),
    }
}

/// The process for `spec`; `inherited` is the app's own `MCP_TOOL_TIMEOUT`.
fn run_command(bin: &Path, spec: &RunSpec, inherited: Option<&std::ffi::OsStr>) -> Command {
    let mut cmd = command(bin);
    cmd.args(spec.args()).current_dir(&spec.cwd).stdin(Stdio::piped());
    if let Some(ms) = mcp_tool_timeout(spec.mcp.is_some(), inherited) {
        cmd.env(MCP_TOOL_TIMEOUT_ENV, ms);
    }
    cmd
}

/// Runs `claude` with `spec`, calling `on_event` for every parsed event.
/// Returning `false` from `on_event` kills the process. Notifying `cancel`
/// kills it too. Lines from `input` are written to its stdin until the
/// result arrives.
pub async fn run(
    bin: &Path,
    spec: &RunSpec,
    cancel: Arc<Notify>,
    mut input: Option<&mut UnboundedReceiver<String>>,
    mut on_event: impl FnMut(Event) -> bool,
) -> Result<Exit, String> {
    std::fs::create_dir_all(&spec.cwd).map_err(|e| format!("can't create {}: {e}", spec.cwd.display()))?;
    let mut cmd = run_command(bin, spec, std::env::var_os(MCP_TOOL_TIMEOUT_ENV).as_deref());
    let mut child = cmd.spawn().map_err(|e| format!("can't start Claude Code: {e}"))?;

    let mut stdin = Some(child.stdin.take().expect("piped stdin"));
    let prompt = json!({"type": "user", "message": {"role": "user", "content": spec.prompt}});
    if let Some(stdin) = &mut stdin {
        stdin.write_all(format!("{prompt}\n").as_bytes()).await.map_err(|e| format!("can't send the prompt: {e}"))?;
    }

    let mut stderr = child.stderr.take().expect("piped stderr");
    let stderr = tokio::spawn(async move {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text).await;
        text
    });
    let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    loop {
        tokio::select! {
            line = lines.next_line() => match line {
                Ok(Some(line)) => {
                    let events = parse_line(&line);
                    // Claude Code waits for more input until stdin closes.
                    if events.iter().any(|e| matches!(e, Event::Result { .. })) {
                        stdin = None;
                    }
                    if !events.into_iter().all(&mut on_event) {
                        let _ = child.kill().await;
                        return Ok(Exit::Stopped);
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    eprintln!("reading claude output failed: {e}");
                    break;
                }
            },
            Some(line) = next_input(&mut input), if stdin.is_some() => {
                if let Some(stdin) = &mut stdin
                    && let Err(e) = stdin.write_all(line.as_bytes()).await
                {
                    eprintln!("writing to claude failed: {e}");
                }
            }
            _ = cancel.notified() => {
                let _ = child.kill().await;
                return Ok(Exit::Stopped);
            }
        }
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let stderr = stderr.await.unwrap_or_default();
    Ok(Exit::Finished { success: status.success(), stderr })
}

async fn next_input(input: &mut Option<&mut UnboundedReceiver<String>>) -> Option<String> {
    match input {
        Some(input) => input.recv().await,
        None => std::future::pending().await,
    }
}

/// One-off structured call (`--json-schema`) with `spec.tools` (usually
/// none) and no saved session. Returns the `structured_output` object.
pub async fn ask_json(bin: &Path, spec: RunSpec, cancel: Arc<Notify>) -> Result<Value, String> {
    let spec = RunSpec { session: Session::Ephemeral, ..spec };
    let mut output = None;
    let mut error = None;
    let exit = run(bin, &spec, cancel, None, |event| {
        match event {
            Event::Init { api_key_source, .. } if api_key_source != "none" => {
                error = Some(not_subscription_error(&api_key_source));
                return false;
            }
            Event::Result { is_error: false, structured: Some(v), .. } => output = Some(v),
            Event::Result { is_error: true, text, errors, .. } => {
                error = Some(text.unwrap_or_else(|| errors.join("; ")));
            }
            _ => {}
        }
        true
    })
    .await?;
    if let Some(v) = output {
        return Ok(v);
    }
    Err(error.unwrap_or_else(|| match exit {
        Exit::Stopped => "stopped".into(),
        Exit::Finished { stderr, .. } => format!("Claude Code returned no answer. {}", stderr.trim()),
    }))
}

/// How `not_subscription_error` starts, so `is_not_subscription_error` can tell it apart.
const NOT_SUBSCRIPTION: &str = "Claude Code is using an API key (";

pub fn not_subscription_error(api_key_source: &str) -> String {
    format!(
        "{NOT_SUBSCRIPTION}{api_key_source}) instead of your Claude subscription, so Kbot stopped the run. \
         Remove the key and sign in with `claude auth login`."
    )
}

/// Whether `text` is `not_subscription_error`'s refusal: Kbot stopped the run,
/// so it is not a failure of the user's own setup and gets no isolation hint.
pub fn is_not_subscription_error(text: &str) -> bool {
    text.starts_with(NOT_SUBSCRIPTION)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn not_subscription_error_is_recognised() {
        let err = not_subscription_error("ANTHROPIC_API_KEY");
        assert!(err.starts_with("Claude Code is using an API key (ANTHROPIC_API_KEY) instead of your Claude subscription"));
        assert!(is_not_subscription_error(&err));
        assert!(!is_not_subscription_error("Claude Code returned no answer."));
        assert!(!is_not_subscription_error("stopped"));
    }

    #[test]
    fn auth_status_states() {
        let ready = r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty",
            "email":"me@example.com","subscriptionType":"team"}"#;
        assert_eq!(
            parse_status(ready),
            ClaudeStatus::Ready { subscription: "team".into(), email: Some("me@example.com".into()) }
        );
        assert_eq!(
            parse_status(r#"{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}"#),
            ClaudeStatus::LoggedOut
        );
        assert_eq!(
            parse_status(r#"{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}"#),
            ClaudeStatus::NotSubscription { auth_method: "api_key".into() }
        );
        assert_eq!(
            parse_status(r#"{"loggedIn":true,"authMethod":"third_party","apiProvider":"bedrock"}"#),
            ClaudeStatus::NotSubscription { auth_method: "bedrock".into() }
        );
        assert!(matches!(
            parse_status(r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}"#),
            ClaudeStatus::NotSubscription { .. }
        ));
        assert_eq!(parse_status("not json"), ClaudeStatus::LoggedOut);
    }

    #[test]
    fn status_serializes_for_the_ui() {
        let json = serde_json::to_value(ClaudeStatus::NotSubscription { auth_method: "api_key".into() }).unwrap();
        assert_eq!(json, serde_json::json!({"state": "notSubscription", "authMethod": "api_key"}));
    }

    /// Output of a real `claude -p` run that reads two files (paths shortened).
    #[test]
    fn parses_real_stream() {
        let events: Vec<Event> =
            include_str!("fixtures/stream_read_files.jsonl").lines().flat_map(parse_line).collect();
        assert!(matches!(&events[0], Event::Init { api_key_source, .. } if api_key_source == "none"));
        let tools: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                Event::ToolUse { name, input } => Some((name.as_str(), input["file_path"].as_str().unwrap())),
                _ => None,
            })
            .collect();
        assert_eq!(tools, [("Read", "/Users/me/allowed/a.txt"), ("Read", "/Users/me/allowed2/b.txt")]);
        let deltas: String = events
            .iter()
            .filter_map(|e| match e {
                Event::TextDelta(d) => Some(d.as_str()),
                _ => None,
            })
            .collect();
        let full = events.iter().find_map(|e| match e {
            Event::Text(t) => Some(t.clone()),
            _ => None,
        });
        assert_eq!(Some(deltas), full);
        let start = events.iter().position(|e| *e == Event::TextStart).unwrap();
        assert!(matches!(events[start + 1], Event::TextDelta(_)));
        assert!(matches!(events.last(), Some(Event::Result { is_error: false, .. })));
    }

    #[test]
    fn usage_comes_from_the_last_assistant_event() {
        // Real run: three assistant calls, then a result whose usage is the sum of all.
        let events: Vec<Event> =
            include_str!("fixtures/stream_read_files.jsonl").lines().flat_map(parse_line).collect();
        let usages: Vec<u64> = events
            .iter()
            .filter_map(|e| match e {
                Event::Usage { context_tokens } => Some(*context_tokens),
                _ => None,
            })
            .collect();
        assert_eq!(usages, [3_541, 3_541, 3_875], "one per assistant line");
        assert_eq!(usages.last(), Some(&3_875), "2 + 3,539 + 334, not the result's 7,416");
        // `Usage` comes after the line's content events.
        let text = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hi"},{"type":"tool_use","name":"Read","input":{"file_path":"/a"}}],
            "usage":{"input_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":20,"output_tokens":9}}}"#;
        assert_eq!(parse_line(text), [
            Event::Text("Hi".into()),
            Event::ToolUse { name: "Read".into(), input: serde_json::json!({"file_path": "/a"}) },
            Event::Usage { context_tokens: 125 },
        ]);
        // Missing sub-fields count as 0.
        let partial = r#"{"type":"assistant","message":{"content":[],"usage":{"input_tokens":7}}}"#;
        assert_eq!(parse_line(partial), [Event::Usage { context_tokens: 7 }]);
        // No usage: no `Usage`.
        let none = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hi"}]}}"#;
        assert_eq!(parse_line(none), [Event::Text("Hi".into())]);
        let null = r#"{"type":"assistant","message":{"content":[],"usage":null}}"#;
        assert!(parse_line(null).is_empty());
        // The result's usage is never read.
        let result = r#"{"type":"result","is_error":false,"result":"ok","usage":{"input_tokens":4,"cache_read_input_tokens":6150}}"#;
        assert!(parse_line(result).iter().all(|e| matches!(e, Event::Result { .. })));
    }

    #[test]
    fn parses_permission_requests_and_builds_replies() {
        // Captured from Claude Code 2.1.310 (`--permission-prompt-tool stdio`).
        let bash = r#"{"type":"control_request","request_id":"a842","request":{"subtype":"can_use_tool",
            "tool_name":"Bash","display_name":"Bash","input":{"command":"touch probe.txt && ls -l",
            "description":"Create probe.txt and list directory details"},
            "description":"Create probe.txt and list directory details","permission_suggestions":[]}}"#;
        let input = serde_json::json!({"command": "touch probe.txt && ls -l", "description": "Create probe.txt and list directory details"});
        assert_eq!(
            parse_line(bash),
            [Event::PermissionRequest { request_id: "a842".into(), tool: "Bash".into(), input: input.clone() }]
        );
        let other = r#"{"type":"control_request","request_id":"x","request":{"subtype":"hook_callback"}}"#;
        assert!(parse_line(other).is_empty());

        let allow: Value = serde_json::from_str(&permission_reply("a842", Ok(input.clone()))).unwrap();
        assert_eq!(
            allow,
            serde_json::json!({"type": "control_response", "response": {"subtype": "success", "request_id": "a842",
                "response": {"behavior": "allow", "updatedInput": input}}})
        );
        let deny = permission_reply("a842", Err("No".into()));
        assert!(deny.ends_with('\n') && deny.contains(r#""behavior":"deny","message":"No""#));
    }

    #[test]
    fn parses_limits_errors_and_unknown_lines() {
        let limited = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1792990200}}"#;
        assert_eq!(parse_line(limited), [Event::RateLimited { resets_at: Some(1792990200) }]);
        let allowed = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1}}"#;
        assert!(parse_line(allowed).is_empty());
        let missing = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":null,
            "errors":["No conversation found with session ID: x"]}"#;
        assert_eq!(
            parse_line(&missing.replace('\n', "")),
            [Event::Result {
                is_error: true,
                text: None,
                errors: vec!["No conversation found with session ID: x".into()],
                structured: None
            }]
        );
        let structured = r#"{"type":"result","is_error":false,"result":"{}","structured_output":{"questions":[]}}"#;
        assert!(matches!(&parse_line(structured)[0], Event::Result { structured: Some(_), .. }));
        assert!(parse_line(r#"{"type":"something_new","x":1}"#).is_empty());
        assert!(parse_line("Warning: not json").is_empty());
    }

    #[test]
    fn args_limit_tools_and_folders() {
        let mut spec = RunSpec {
            prompt: "hi".into(),
            system_prompt: "You are Bot.".into(),
            session: Session::Resume("s1".into()),
            tools: Tools::AllExcept(vec!["WebSearch", "WebFetch"]),
            add_dirs: vec!["/a".into(), "/b".into()],
            model: Some("sonnet".into()),
            effort: Some(Effort::Low),
            json_schema: None,
            cwd: PathBuf::from("/tmp"),
            extended_tools: false,
            mcp: None,
        };
        let args = spec.args().join("|");
        assert!(args.contains("|--model|sonnet|--effort|low"));
        assert!(args.contains("|--setting-sources||--strict-mcp-config|"));
        assert!(args.contains("|--permission-mode|bypassPermissions|"));
        assert!(args.contains("|--input-format|stream-json|--permission-prompt-tool|stdio|"));
        assert!(args.contains("|--resume|s1|"));
        assert!(args.contains("|--tools|default|--disallowedTools|WebSearch WebFetch|"));
        assert!(args.contains("|--add-dir|/a|--add-dir|/b|--model|sonnet"));
        assert!(!args.contains("hi"), "prompt goes to stdin");

        spec.tools = Tools::AllExcept(Vec::new());
        assert!(spec.args().join("|").contains("|--tools|default|"));
        assert!(!spec.args().contains(&"--disallowedTools".to_string()));

        spec.tools = Tools::None;
        spec.add_dirs.clear();
        spec.session = Session::Ephemeral;
        let args = spec.args();
        let tools = args.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(args[tools + 1], "");
        assert!(args.contains(&"--no-session-persistence".to_string()));

        // MCP servers & tools: the user's own setup and Claude in Chrome.
        spec.extended_tools = true;
        let args = spec.args().join("|");
        assert!(args.contains("|--setting-sources|user,project,local|--chrome|"));
        assert!(!args.contains("--strict-mcp-config"));
        assert!(args.contains("|--permission-mode|bypassPermissions|"));
    }
    fn gmail_server() -> McpServer {
        McpServer { url: "http://127.0.0.1:5/mcp".into(), secret: "s3cr3t-run-secret".into() }
    }

    fn chat_spec(extended_tools: bool, mcp: Option<McpServer>) -> RunSpec {
        RunSpec {
            prompt: "hi".into(),
            system_prompt: "You are Bot.".into(),
            session: Session::Resume("s1".into()),
            tools: Tools::AllExcept(vec!["WebSearch", "WebFetch"]),
            add_dirs: vec!["/a".into()],
            model: Some("sonnet".into()),
            effort: Some(Effort::Low),
            json_schema: None,
            cwd: PathBuf::from("/tmp"),
            extended_tools,
            mcp,
        }
    }

    /// TASK-023 U1: `--mcp-config` names only `kbot_gmail`, right after the
    /// setting sources and before `--system-prompt`; nothing else changes.
    #[test]
    fn args_pass_kbot_gmail_server() {
        let expected = json!({"mcpServers": {"kbot_gmail": {
            "type": "http",
            "url": "http://127.0.0.1:5/mcp",
            "headers": {"Authorization": "Bearer s3cr3t-run-secret"},
        }}});
        for extended in [false, true] {
            let without = chat_spec(extended, None).args();
            let with = chat_spec(extended, Some(gmail_server())).args();
            // Gmail off: exactly today's arguments.
            assert!(!without.contains(&"--mcp-config".to_string()));
            assert!(!without.join("|").contains("kbot_gmail"));

            let at = with.iter().position(|a| a == "--mcp-config").unwrap();
            let config: Value = serde_json::from_str(&with[at + 1]).unwrap();
            assert_eq!(config, expected, "extended={extended}");
            assert_eq!(with[at + 2], "--system-prompt", "the variadic flag is closed by an option");
            // Removing the flag and its value gives back the Gmail-off arguments.
            let mut rest = with.clone();
            rest.drain(at..at + 2);
            assert_eq!(rest, without, "extended={extended}");

            let joined = with.join("|");
            assert!(joined.contains("|--tools|default|--disallowedTools|WebSearch WebFetch|"));
            assert!(!with.iter().any(|a| a.starts_with("mcp__")), "no MCP tool is ever disallowed");
            assert!(!with.contains(&"hi".to_string()), "prompt goes to stdin");
            if extended {
                assert!(joined.contains("|--setting-sources|user,project,local|--chrome|--mcp-config|"));
                assert!(!joined.contains("--strict-mcp-config"));
            } else {
                assert!(joined.contains("|--setting-sources||--strict-mcp-config|--mcp-config|"));
            }
        }
    }

    /// TASK-023 U2: the run secret never shows in `{:?}`.
    #[test]
    fn mcp_secret_never_in_debug() {
        let server = gmail_server();
        let spec = chat_spec(false, Some(server.clone()));
        for text in [format!("{server:?}"), format!("{spec:?}"), format!("{:?}", Some(&server))] {
            assert!(!text.contains("s3cr3t-run-secret"), "{text}");
            assert!(text.contains("http://127.0.0.1:5/mcp"), "{text}");
            assert!(text.contains("<hidden>"), "{text}");
        }
    }

    /// TASK-023 U3: an inherited `KBOT_MCP_TOKEN` never reaches Claude Code.
    #[test]
    fn child_env_drops_token() {
        let cmd = command(Path::new("/bin/echo"));
        let envs: Vec<_> = cmd.as_std().get_envs().collect();
        assert!(envs.contains(&(std::ffi::OsStr::new("KBOT_MCP_TOKEN"), None)), "{envs:?}");
    }

    /// TASK-024 Step 5 fix r1: `MCP_TOOL_TIMEOUT=300000` only on a run with
    /// Kbot's Gmail server (isolated and own setup); a longer value of the
    /// user's is kept; nothing set without Gmail or on other Claude calls.
    #[test]
    fn mcp_tool_timeout_only_with_gmail() {
        use std::ffi::OsStr;
        assert_eq!(MCP_TOOL_TIMEOUT_MS, 300_000);
        let ours = Some("300000".to_string());
        assert_eq!(mcp_tool_timeout(true, None), ours);
        for small in ["60000", "299999", "", "abc", "-1", "5m"] {
            assert_eq!(mcp_tool_timeout(true, Some(OsStr::new(small))), ours, "{small}");
        }
        for large in ["300000", "600000", " 900000 "] {
            assert_eq!(mcp_tool_timeout(true, Some(OsStr::new(large))), None, "{large}: the user's value is kept");
        }
        for inherited in [None, Some(OsStr::new("1000")), Some(OsStr::new("600000"))] {
            assert_eq!(mcp_tool_timeout(false, inherited), None);
        }
        let env_of = |cmd: &Command| -> Option<Option<String>> {
            cmd.as_std()
                .get_envs()
                .find(|(k, _)| *k == OsStr::new(MCP_TOOL_TIMEOUT_ENV))
                .map(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
        };
        let bin = Path::new("/bin/echo");
        for extended_tools in [false, true] {
            let on = chat_spec(extended_tools, Some(gmail_server()));
            assert_eq!(env_of(&run_command(bin, &on, None)), Some(ours.clone()), "{extended_tools}");
            assert_eq!(env_of(&run_command(bin, &on, Some(OsStr::new("60000")))), Some(ours.clone()));
            // Not set: the child inherits the user's own longer value.
            assert_eq!(env_of(&run_command(bin, &on, Some(OsStr::new("600000")))), None);
            let off = chat_spec(extended_tools, None);
            assert_eq!(env_of(&run_command(bin, &off, None)), None, "Gmail off");
            assert_eq!(env_of(&run_command(bin, &off, Some(OsStr::new("1000")))), None, "Gmail off");
        }
        // Status, purge and the like use `command` alone.
        assert_eq!(env_of(&command(bin)), None);
    }

    #[test]
    fn memory_reaches_the_system_prompt_flag() {
        let system_prompt = "You are Bot.\n\n# Memory\nWhat you remember from earlier conversations with this user. It can be out of date: if the user says otherwise, the user is right.\n\n## Facts\n- (preference) Always answer in Vietnamese.\n\n# Access\n\nAll tools.".to_string();
        let mut spec = RunSpec {
            prompt: "<memory_update>\nx\n</memory_update>\n\n[time]\n\nhi".into(),
            system_prompt: system_prompt.clone(),
            session: Session::New("s1".into()),
            tools: Tools::AllExcept(Vec::new()),
            add_dirs: Vec::new(),
            model: None,
            effort: None,
            json_schema: None,
            cwd: PathBuf::from("/tmp"),
            extended_tools: false,
            mcp: None,
        };
        for session in [Session::New("s1".into()), Session::Resume("s1".into())] {
            spec.session = session;
            let args = spec.args();
            let at = args.iter().position(|a| a == "--system-prompt").unwrap();
            assert_eq!(args[at + 1], system_prompt);
            assert!(args[at + 1].contains("\n# Memory\n") && args[at + 1].contains("- (preference) Always answer in Vietnamese."));
            assert!(!args.iter().any(|a| a.contains("<memory_update>")), "the update goes to stdin with the prompt");
        }
    }
}
