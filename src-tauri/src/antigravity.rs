//! Google Antigravity CLI (`agy`) runtime, the third choice in Kbot >
//! Settings… next to `claude.rs` and `codex.rs`. Agents run as
//! `agy -p --output-format stream-json` child processes signed in with the
//! user's Google account. Runs reuse `claude::RunSpec` and map Antigravity's
//! `step_update` / `result` events onto `claude::Event`, so `agent.rs` drives
//! all three CLIs the same way.
//!
//! Tested against agy 1.5.25. The parser ignores event types and fields it
//! doesn't know, so newer CLI versions keep working.
//!
//! What Antigravity can't do that Claude Code can, and how Kbot copes:
//! - No system prompt flag: the system prompt goes in front of the first
//!   message of a conversation (`prompt_text`). A config change starts a new
//!   conversation anyway (see `commands::update_bot_config`).
//! - No tool allow/deny list under `--dangerously-skip-permissions`, so "no web
//!   access" is only asked for in the system prompt.
//! - No in-chat permission prompts or questions: every tool runs without asking.

use std::collections::HashSet;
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

use crate::claude::{Event, Exit, RunSpec, Session};
use crate::events;
use crate::AppState;

const STATUS_TTL: Duration = Duration::from_secs(10 * 60);

/// Effort suffixes of model ids in `agy models` ("gemini-4-neon-high").
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// What `agent.rs` checks for a lost session (shared with `codex.rs`).
pub use crate::codex::SESSION_MISSING;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AntigravityStatus {
    NotInstalled,
    LoggedOut,
    Ready,
}

/// Located binary and the last sign-in check, shared by all runs.
#[derive(Default)]
pub struct Antigravity {
    status: Mutex<Option<(Instant, AntigravityStatus)>>,
    bin: Mutex<Option<PathBuf>>,
    /// Models that refused `--effort` this session ("" = Antigravity's own
    /// pick), so later runs leave it out instead of failing first.
    no_effort: Mutex<HashSet<String>>,
}

impl Antigravity {
    pub fn binary(&self) -> Option<PathBuf> {
        self.bin.lock().unwrap().clone()
    }

    /// Forgets the cached sign-in check, e.g. after a run failed.
    pub fn invalidate(&self) {
        *self.status.lock().unwrap() = None;
    }
}

/// Where to look for `agy`; see `claude::find_binary`.
fn find_binary(configured: Option<String>) -> Option<PathBuf> {
    let is_file = |p: &PathBuf| p.is_file();
    // Lets e2e tests substitute a fake CLI.
    if let Some(p) = std::env::var_os("KBOT_AGY_BIN").map(PathBuf::from).filter(is_file) {
        return Some(p);
    }
    if let Some(p) = configured.map(PathBuf::from).filter(is_file) {
        return Some(p);
    }
    let exe = if cfg!(windows) { "agy.exe" } else { "agy" };
    let mut candidates = Vec::new();
    if let Some(home) = std::env::home_dir() {
        candidates.push(home.join(".local/bin").join(exe));
    }
    candidates.extend(["/opt/homebrew/bin/agy", "/usr/local/bin/agy"].map(PathBuf::from));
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
        .args(["-lc", "command -v agy"])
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

fn command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    // A Finder launch has no PATH entry for tools next to the CLI.
    if let Some(dir) = bin.parent() {
        let mut paths = vec![dir.to_path_buf()];
        paths.extend(std::env::var_os("PATH").iter().flat_map(std::env::split_paths));
        if let Ok(path) = std::env::join_paths(paths) {
            cmd.env("PATH", path);
        }
    }
    // Antigravity can't get Kbot's Gmail server: an inherited secret never
    // reaches the bot (TASK-023 D3).
    cmd.env_remove(crate::mcp_server::TOKEN_ENV);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd
}

/// Reads `agy usage`: exit 0 lists the account's quotas; signed out it exits 1
/// with "Please sign in to view account usage".
fn parse_usage(success: bool, output: &str) -> AntigravityStatus {
    if success && !output.to_lowercase().contains("sign in") {
        AntigravityStatus::Ready
    } else {
        AntigravityStatus::LoggedOut
    }
}

/// The current sign-in status, cached for 10 minutes unless `refresh`.
/// Emits `kbot://antigravity` when it changes.
pub async fn status(app: &AppHandle, refresh: bool) -> AntigravityStatus {
    let state = app.state::<AppState>();
    if !refresh
        && let Some((at, status)) = state.antigravity.status.lock().unwrap().clone()
        && at.elapsed() < STATUS_TTL
    {
        return status;
    }
    let configured = state.store.lock().unwrap().app_setting("agy_path");
    let bin = tauri::async_runtime::spawn_blocking(move || find_binary(configured)).await.ok().flatten();
    let status = match &bin {
        None => AntigravityStatus::NotInstalled,
        Some(bin) => {
            let mut cmd = command(bin);
            cmd.arg("usage");
            match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
                Ok(Ok(out)) => {
                    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
                    parse_usage(out.status.success(), &text)
                }
                Ok(Err(e)) => {
                    eprintln!("agy usage failed: {e}");
                    AntigravityStatus::NotInstalled
                }
                Err(_) => {
                    eprintln!("agy usage timed out");
                    AntigravityStatus::LoggedOut
                }
            }
        }
    };
    *state.antigravity.bin.lock().unwrap() = bin;
    let previous = state.antigravity.status.lock().unwrap().replace((Instant::now(), status.clone()));
    if previous.map(|(_, s)| s) != Some(status.clone()) {
        events::antigravity_status(app, &status);
    }
    status
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityModel {
    pub id: String,
    pub name: String,
}

/// Models offered in Kbot > Settings…: `configured` is the model in
/// Antigravity's own settings (what it uses when Kbot names none).
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityModels {
    pub configured: Option<String>,
    pub models: Vec<AntigravityModel>,
}

/// `id` minus a trailing effort ("gemini-4-neon-high" -> "gemini-4-neon").
fn base_id(id: &str) -> Option<&str> {
    EFFORTS.iter().find_map(|e| id.strip_suffix(e)?.strip_suffix('-'))
}

/// `name` minus a trailing effort ("Gemini 4 Neon (High)" -> "Gemini 4 Neon").
fn base_name(name: &str) -> &str {
    match name.rsplit_once(" (") {
        Some((base, effort)) if EFFORTS.contains(&effort.trim_end_matches(')').to_lowercase().as_str()) => base,
        _ => name,
    }
}

/// Parses `agy models` (`<id>\t<name>` lines) into one entry per model:
/// the effort variants of a model become its base id, which takes Kbot's
/// reasoning effort as `--effort`. Order is kept.
pub fn parse_models(output: &str) -> Vec<AntigravityModel> {
    let mut models: Vec<AntigravityModel> = Vec::new();
    for line in output.lines() {
        let Some((id, name)) = line.split_once('\t') else { continue };
        let (id, name) = (id.trim(), name.trim());
        if id.is_empty() || id.contains(' ') {
            continue;
        }
        let (id, name) = match base_id(id) {
            Some(base) => (base, base_name(name)),
            None => (id, name),
        };
        if !models.iter().any(|m| m.id == id) {
            models.push(AntigravityModel { id: id.into(), name: name.into() });
        }
    }
    models
}

/// The `model` from `~/.gemini/antigravity-cli/settings.json` (a display
/// name such as "Gemini 4 Hydrogen (High)").
fn configured_model() -> Option<String> {
    let file = std::env::home_dir()?.join(".gemini/antigravity-cli/settings.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    v.get("model").and_then(Value::as_str).map(String::from).filter(|m| !m.is_empty())
}

/// Runs `agy models`, which asks Google's servers, so it can take a few seconds.
pub async fn models(app: &AppHandle) -> AntigravityModels {
    let configured = tauri::async_runtime::spawn_blocking(configured_model).await.ok().flatten();
    let bin = match app.state::<AppState>().antigravity.binary() {
        Some(bin) => Some(bin),
        None => {
            status(app, false).await;
            app.state::<AppState>().antigravity.binary()
        }
    };
    let Some(bin) = bin else { return AntigravityModels { configured, models: Vec::new() } };
    let mut cmd = command(&bin);
    cmd.arg("models");
    let models = match tokio::time::timeout(Duration::from_secs(30), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => parse_models(&String::from_utf8_lossy(&out.stdout)),
        Ok(Ok(out)) => {
            eprintln!("agy models failed: {}", String::from_utf8_lossy(&out.stderr).trim());
            Vec::new()
        }
        Ok(Err(e)) => {
            eprintln!("agy models failed: {e}");
            Vec::new()
        }
        Err(_) => {
            eprintln!("agy models timed out");
            Vec::new()
        }
    };
    AntigravityModels { configured, models }
}

/// The message Antigravity gets: the system prompt goes in front of the
/// first message of a conversation, since the CLI has no flag for it.
pub fn prompt_text(spec: &RunSpec) -> String {
    match spec.session {
        Session::Resume(_) => spec.prompt.clone(),
        Session::New(_) | Session::Ephemeral => format!(
            "<system_instructions>\n{}\n</system_instructions>\n\nFollow the system instructions above for this whole conversation.\n\n{}",
            spec.system_prompt.trim(),
            spec.prompt
        ),
    }
}

/// `agy` arguments for `spec`; the prompt goes to stdin as a stream-json
/// message. `effort` is false after Antigravity said the model has no
/// adjustable effort.
pub fn args(spec: &RunSpec, effort: bool) -> Vec<String> {
    let mut args: Vec<String> = [
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        // Every tool runs without asking, like Claude Code's bypassPermissions.
        "--dangerously-skip-permissions",
    ]
    .map(String::from)
    .to_vec();
    if !spec.extended_tools {
        args.push("--disable-slash-commands".into());
    }
    if let Session::Resume(id) = &spec.session {
        args.extend(["--conversation".into(), id.clone()]);
    }
    for dir in &spec.add_dirs {
        args.extend(["--add-dir".into(), dir.clone()]);
    }
    // An id with its effort built in ("…-high") refuses `--effort`.
    let fixed_effort = spec.model.as_deref().is_some_and(|m| base_id(m).is_some());
    if let Some(model) = &spec.model {
        args.extend(["--model".into(), model.clone()]);
    }
    if let Some(e) = spec.effort.filter(|_| effort && !fixed_effort) {
        args.extend(["--effort".into(), e.as_str().into()]);
    }
    if let Some(schema) = &spec.json_schema {
        args.extend(["--json-schema".into(), schema.to_string()]);
    }
    // Print mode; `-p` must come last with its (empty) value attached, or it
    // takes the next flag as the prompt.
    args.push("-p=".into());
    args
}

/// The stdin line carrying `text` (`--input-format stream-json`).
pub fn input_line(text: &str) -> String {
    format!("{}\n", json!({"event": "user", "message": {"role": "user", "content": text}}))
}

/// Antigravity's tool names and parameters, as the Claude Code tools Kbot
/// knows how to describe in the chat ("Reading notes.txt…").
fn tool_event(name: &str, params: &Value) -> Event {
    let arg = |keys: &[&str]| {
        keys.iter().find_map(|k| params.get(*k).and_then(Value::as_str)).unwrap_or_default().to_string()
    };
    let path = || arg(&["AbsolutePath", "Path", "TargetFile", "FilePath", "File", "path", "file_path"]);
    let (name, input) = match name {
        "run_command" => ("Bash", json!({"command": arg(&["CommandLine", "Command", "command"])})),
        "view_file" | "read_file" => ("Read", json!({"file_path": path()})),
        "write_file" | "write_to_file" => ("Write", json!({"file_path": path()})),
        "edit_file" | "replace_file_content" | "multi_replace_file_content" | "sed_file" | "notebook_edit" => {
            ("Edit", json!({"file_path": path()}))
        }
        "search_web" => ("WebSearch", json!({"query": arg(&["query", "Query"])})),
        "read_url_content" => ("WebFetch", json!({"url": arg(&["Url", "URL", "url"])})),
        "grep_search" => ("Grep", json!({"pattern": arg(&["Query", "query", "Pattern"])})),
        "find_by_name" => ("Glob", json!({"pattern": arg(&["Pattern", "pattern", "Query"])})),
        other => (other, params.clone()),
    };
    Event::ToolUse { name: name.into(), input }
}

/// Turns `agy --output-format stream-json` lines into `claude::Event`s. Text
/// arrives as deltas per `agent_response` step, so the parser keeps the step
/// it is in and sends the whole text when that step is done.
#[derive(Default)]
pub struct Parser {
    /// The `agent_response` step whose text is streaming, and its text so far.
    text_step: Option<(i64, String)>,
    /// Tool steps already reported.
    tools: Vec<i64>,
}

impl Parser {
    /// Unknown lines yield nothing.
    pub fn line(&mut self, line: &str) -> Vec<Event> {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return Vec::new() };
        let str_at = |v: &Value, ptr: &str| v.pointer(ptr).and_then(Value::as_str).map(String::from);
        match v.get("event").and_then(Value::as_str).unwrap_or_default() {
            "init" => vec![Event::Init {
                session_id: str_at(&v, "/conversation_id").unwrap_or_default(),
                // Antigravity has no API-key billing to refuse; see `claude::not_subscription_error`.
                api_key_source: "none".into(),
            }],
            "step_update" => {
                let Some(step) = v.get("step_update") else { return Vec::new() };
                let index = step.get("step_index").and_then(Value::as_i64).unwrap_or(-1);
                let done = step.get("state").and_then(Value::as_str) == Some("DONE");
                match step.get("step_type").and_then(Value::as_str).unwrap_or_default() {
                    "agent_response" => self.text(index, str_at(step, "/text_delta"), done),
                    "tool" if !self.tools.contains(&index) => {
                        self.tools.push(index);
                        let name = str_at(step, "/tool_name").or_else(|| str_at(step, "/tool_info/name"));
                        let params = step.pointer("/tool_info/parameters").cloned().unwrap_or(json!({}));
                        let mut events = self.finish_text();
                        events.extend(name.map(|n| tool_event(&n, &params)));
                        events
                    }
                    _ => Vec::new(),
                }
            }
            "result" => {
                let Some(result) = v.get("result") else { return Vec::new() };
                let mut events = self.finish_text();
                let ok = str_at(result, "/status").as_deref() == Some("SUCCESS");
                let error = str_at(result, "/error").filter(|e| !e.is_empty());
                let missing = error.as_deref().is_some_and(|e| e.starts_with("conversation ") && e.ends_with("not found"));
                events.push(Event::Result {
                    is_error: !ok,
                    text: if missing { None } else if ok { str_at(result, "/response") } else { error.clone() },
                    errors: if missing { vec![format!("{SESSION_MISSING}: {}", error.unwrap_or_default())] } else { Vec::new() },
                    structured: result.get("structured_output").cloned().filter(|s| !s.is_null()),
                });
                events
            }
            _ => Vec::new(),
        }
    }

    fn text(&mut self, index: i64, delta: Option<String>, done: bool) -> Vec<Event> {
        let mut events = Vec::new();
        if let Some(delta) = delta.filter(|d| !d.is_empty()) {
            if self.text_step.as_ref().map(|(i, _)| *i) != Some(index) {
                events.extend(self.finish_text());
                self.text_step = Some((index, String::new()));
                events.push(Event::TextStart);
            }
            if let Some((_, text)) = &mut self.text_step {
                text.push_str(&delta);
            }
            events.push(Event::TextDelta(delta));
        }
        if done && self.text_step.as_ref().map(|(i, _)| *i) == Some(index) {
            events.extend(self.finish_text());
        }
        events
    }

    /// The whole text of the step that was streaming, if any.
    fn finish_text(&mut self) -> Vec<Event> {
        match self.text_step.take() {
            Some((_, text)) if !text.trim().is_empty() => vec![Event::Text(text.trim_end().to_string())],
            _ => Vec::new(),
        }
    }
}

/// What Antigravity says when `--effort` doesn't apply to the chosen model.
fn effort_refused(text: &str) -> bool {
    text.contains("--effort is not supported") || text.contains("conflicts with --effort")
}

/// Runs `agy` with `spec`, calling `on_event` for every parsed event.
/// Returning `false` from `on_event` kills the process. Notifying `cancel`
/// kills it too.
pub async fn run(
    app: &AppHandle,
    bin: &Path,
    spec: &RunSpec,
    cancel: Arc<Notify>,
    mut on_event: impl FnMut(Event) -> bool,
) -> Result<Exit, String> {
    std::fs::create_dir_all(&spec.cwd).map_err(|e| format!("can't create {}: {e}", spec.cwd.display()))?;
    let state = app.state::<AppState>();
    let model = spec.model.clone().unwrap_or_default();
    let mut effort = spec.effort.is_some() && !state.antigravity.no_effort.lock().unwrap().contains(&model);
    loop {
        let mut refused = false;
        let exit = run_process(bin, spec, effort, cancel.clone(), &mut |event| {
            // A model without effort levels: try again without `--effort`.
            if effort
                && let Event::Result { is_error: true, text: Some(text), .. } = &event
                && effort_refused(text)
            {
                refused = true;
                return true;
            }
            on_event(event)
        })
        .await?;
        if refused {
            state.antigravity.no_effort.lock().unwrap().insert(model.clone());
            effort = false;
            continue;
        }
        return Ok(exit);
    }
}

async fn run_process(
    bin: &Path,
    spec: &RunSpec,
    effort: bool,
    cancel: Arc<Notify>,
    on_event: &mut impl FnMut(Event) -> bool,
) -> Result<Exit, String> {
    let mut cmd = command(bin);
    cmd.args(args(spec, effort)).current_dir(&spec.cwd).stdin(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("can't start Antigravity: {e}"))?;

    // One message runs one turn; closing stdin ends the run after it.
    let mut stdin = child.stdin.take().expect("piped stdin");
    stdin.write_all(input_line(&prompt_text(spec)).as_bytes()).await.map_err(|e| format!("can't send the prompt: {e}"))?;
    drop(stdin);

    let mut stderr = child.stderr.take().expect("piped stderr");
    let stderr = tokio::spawn(async move {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text).await;
        text
    });
    let mut parser = Parser::default();
    let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    loop {
        tokio::select! {
            line = lines.next_line() => match line {
                Ok(Some(line)) => {
                    if !parser.line(&line).into_iter().all(&mut *on_event) {
                        let _ = child.kill().await;
                        return Ok(Exit::Stopped);
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    eprintln!("reading agy output failed: {e}");
                    break;
                }
            },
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

/// One-off structured call (`--json-schema`) with no saved session. Returns
/// the `structured_output` object.
pub async fn ask_json(app: &AppHandle, bin: &Path, spec: RunSpec, cancel: Arc<Notify>) -> Result<Value, String> {
    let spec = RunSpec { session: Session::Ephemeral, ..spec };
    let mut output = None;
    let mut answer = None;
    let mut error = None;
    let exit = run(app, bin, &spec, cancel, |event| {
        match event {
            Event::Result { is_error: false, structured, text, .. } => {
                output = structured;
                answer = text;
            }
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
    if let Some(text) = answer {
        return serde_json::from_str(text.trim()).map_err(|e| format!("Antigravity's answer wasn't valid JSON: {e}"));
    }
    Err(error.unwrap_or_else(|| match exit {
        Exit::Stopped => "stopped".into(),
        Exit::Finished { stderr, .. } => format!("Antigravity returned no answer. {}", stderr.trim()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude::Tools;
    use crate::models::Effort;

    fn spec() -> RunSpec {
        RunSpec {
            prompt: "[Monday]\n\nhi".into(),
            system_prompt: "You are Bot.".into(),
            session: Session::New("ignored".into()),
            tools: Tools::AllExcept(vec!["WebSearch", "WebFetch"]),
            add_dirs: vec!["/a".into()],
            model: Some("gemini-4-neon".into()),
            effort: Some(Effort::High),
            json_schema: None,
            cwd: PathBuf::from("/tmp"),
            extended_tools: false,
            mcp: None,
        }
    }

    #[test]
    fn usage_states() {
        let usage = "Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-14T07:00:21Z\n";
        assert_eq!(parse_usage(true, usage), AntigravityStatus::Ready);
        let out = "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.";
        assert_eq!(parse_usage(false, out), AntigravityStatus::LoggedOut);
        assert_eq!(parse_usage(true, out), AntigravityStatus::LoggedOut);
        let json = serde_json::to_value(AntigravityStatus::Ready).unwrap();
        assert_eq!(json, json!({"state": "ready"}));
    }

    #[test]
    fn models_fold_effort_variants() {
        let out = "Fetching available models...\n\
            gemini-4-neon-high\tGemini 4 Neon (High)\n\
            gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n\
            gemini-4-neon-low\tGemini 4 Neon (Low)\n\
            gemini-pro-orchestrator\tOrchestrator (Carbon)\n\
            claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n\
            claude-opus-5-5-high\tClaude Opus 5.5 (High)\n";
        let models = parse_models(out);
        let pairs: Vec<_> = models.iter().map(|m| (m.id.as_str(), m.name.as_str())).collect();
        assert_eq!(pairs, [
            ("gemini-4-neon", "Gemini 4 Neon"),
            ("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
            ("claude-opus-5-5", "Claude Opus 5.5"),
        ]);
        assert!(parse_models("").is_empty());
    }

    #[test]
    fn args_resume_and_effort() {
        let mut spec = spec();
        let joined = args(&spec, true).join("|");
        assert!(joined.starts_with("--output-format|stream-json|--input-format|stream-json|--dangerously-skip-permissions|"));
        assert!(joined.contains("|--disable-slash-commands|"));
        assert!(joined.contains("|--add-dir|/a|"));
        assert!(joined.contains("|--model|gemini-4-neon|--effort|high|"));
        assert!(!joined.contains("--conversation") && !joined.contains("ignored"));
        assert!(joined.ends_with("|-p="), "-p comes last: {joined}");
        assert!(!joined.contains("Monday"), "prompt goes to stdin");
        // The model refused `--effort`.
        assert!(!args(&spec, false).contains(&"--effort".to_string()));

        spec.session = Session::Resume("c1".into());
        spec.model = Some("gemini-4-neon-high".into());
        spec.extended_tools = true;
        spec.json_schema = Some(json!({"type": "object"}));
        let joined = args(&spec, true).join("|");
        assert!(joined.contains("|--conversation|c1|"));
        assert!(!joined.contains("--effort"), "the id has its effort built in");
        assert!(!joined.contains("--disable-slash-commands"));
        assert!(joined.ends_with(r#"|--json-schema|{"type":"object"}|-p="#));

        spec.model = None;
        assert!(args(&spec, true).join("|").contains("|--effort|high|"));
    }

    /// TASK-023 U6: Antigravity has no way to add an MCP server; `mcp` changes
    /// nothing and the token never reaches it.
    #[test]
    fn mcp_is_ignored() {
        use crate::claude::McpServer;
        let server = McpServer { url: "http://127.0.0.1:5/mcp".into(), secret: "s3cr3t-run-secret".into() };
        for extended_tools in [false, true] {
            let off = RunSpec { extended_tools, ..spec() };
            let on = RunSpec { mcp: Some(server.clone()), ..off.clone() };
            assert_eq!(args(&on, true), args(&off, true));
            let joined = args(&on, true).join("|");
            assert!(!joined.contains("s3cr3t") && !joined.contains("kbot_gmail") && !joined.contains("127.0.0.1"));
            assert_eq!(prompt_text(&on), prompt_text(&off));
        }
        let cmd = command(Path::new("/bin/echo"));
        let envs: Vec<_> = cmd.as_std().get_envs().collect();
        assert!(envs.contains(&(std::ffi::OsStr::new("KBOT_MCP_TOKEN"), None)), "{envs:?}");
        // TASK-024 Step 5 fix r1: Claude Code's `MCP_TOOL_TIMEOUT` is never set here.
        assert!(!envs.iter().any(|(k, _)| *k == std::ffi::OsStr::new("MCP_TOOL_TIMEOUT")), "{envs:?}");
    }

    #[test]
    fn system_prompt_leads_the_first_message_only() {
        let mut spec = spec();
        let first = prompt_text(&spec);
        assert!(first.starts_with("<system_instructions>\nYou are Bot.\n</system_instructions>"));
        assert!(first.ends_with("[Monday]\n\nhi"));
        spec.session = Session::Resume("c1".into());
        assert_eq!(prompt_text(&spec), "[Monday]\n\nhi");
        let line: Value = serde_json::from_str(&input_line("a\nb")).unwrap();
        assert_eq!(line, json!({"event": "user", "message": {"role": "user", "content": "a\nb"}}));
    }

    /// Output of a real `agy -p --output-format stream-json` run that reads a
    /// file, then runs a command (ids and paths shortened).
    #[test]
    fn parses_real_stream() {
        let lines = [
            r#"{"event":"init","conversation_id":"a762","init":{"model":"gemini-4-neon-low","cwd":"/tmp/t","tools":["read_file"],"permission_mode":"always-proceed"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":0,"state":"DONE","step_type":"user_input"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":1,"state":"DONE","step_type":"agent_response","duration_seconds":4.7}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/tmp/t/note.txt"}}}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/tmp/t/note.txt"},"output":"1 lines"}}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"It says "}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"hello."}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"\n"}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hi"}}}}"#,
            r#"{"event":"step_update","step_update":{"conversation_id":"a762","step_index":5,"state":"DONE","step_type":"agent_response","text_delta":"Done.\n"}}"#,
            r#"{"event":"result","result":{"conversation_id":"a762","status":"SUCCESS","response":"It says hello.\nDone.\n","num_turns":1}}"#,
        ];
        let mut parser = Parser::default();
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(events, [
            Event::Init { session_id: "a762".into(), api_key_source: "none".into() },
            Event::ToolUse { name: "Read".into(), input: json!({"file_path": "/tmp/t/note.txt"}) },
            Event::TextStart,
            Event::TextDelta("It says ".into()),
            Event::TextDelta("hello.".into()),
            Event::TextDelta("\n".into()),
            Event::Text("It says hello.".into()),
            Event::ToolUse { name: "Bash".into(), input: json!({"command": "echo hi"}) },
            Event::TextStart,
            Event::TextDelta("Done.\n".into()),
            Event::Text("Done.".into()),
            Event::Result {
                is_error: false,
                text: Some("It says hello.\nDone.\n".into()),
                errors: Vec::new(),
                structured: None
            },
        ]);
    }

    /// Tool names and parameters seen from agy 1.5.25.
    #[test]
    fn tools_read_as_claude_code_tools() {
        let file = json!({"Path": "/a/notes.md"});
        let name = |tool: &str, params: &Value| match tool_event(tool, params) {
            Event::ToolUse { name, input } => (name, input),
            other => panic!("{other:?}"),
        };
        assert_eq!(name("write_file", &file), ("Write".into(), json!({"file_path": "/a/notes.md"})));
        assert_eq!(name("edit_file", &file), ("Edit".into(), json!({"file_path": "/a/notes.md"})));
        assert_eq!(name("read_file", &file), ("Read".into(), json!({"file_path": "/a/notes.md"})));
        assert_eq!(name("search_web", &json!({"query": "btc"})), ("WebSearch".into(), json!({"query": "btc"})));
        assert_eq!(name("list_dir", &json!({})).0, "list_dir");
    }

    #[test]
    fn parses_errors_and_structured_output() {
        let mut parser = Parser::default();
        let missing = r#"{"event":"result","result":{"conversation_id":"0000","status":"ERROR","response":"","error":"conversation \"0000\" not found","finished_reason":"error"}}"#;
        let events = parser.line(missing);
        assert!(matches!(&events[..], [Event::Result { is_error: true, text: None, errors, .. }]
            if errors[0].starts_with(SESSION_MISSING)));
        let failed = r#"{"event":"result","result":{"status":"ERROR","error":"quota exhausted"}}"#;
        assert_eq!(parser.line(failed), [Event::Result {
            is_error: true,
            text: Some("quota exhausted".into()),
            errors: Vec::new(),
            structured: None
        }]);
        let structured = r#"{"event":"result","result":{"status":"SUCCESS","response":"{}","structured_output":{"colors":["blue"]}}}"#;
        assert!(matches!(&parser.line(structured)[0], Event::Result { structured: Some(v), .. } if v["colors"][0] == "blue"));
        assert!(effort_refused(r#"invalid model selection (--model "x" --effort "low"): --effort is not supported for model "x""#));
        assert!(effort_refused("--model gemini-4-neon-medium conflicts with --effort=high"));
        assert!(parser.line("Fetching available models...").is_empty());
        assert!(parser.line(r#"{"event":"something_new"}"#).is_empty());
    }
    #[test]
    fn memory_goes_in_system_instructions_and_updates_in_the_prompt() {
        let mut spec = spec();
        spec.system_prompt = "You are Bot.\n\n# Memory\nWhat you remember from earlier conversations with this user. It can be out of date: if the user says otherwise, the user is right.\n\n## Facts\n- (preference) Always answer in Vietnamese.\n\n# Access\n\nAll tools.".to_string();
        let first = prompt_text(&spec);
        let open = first.find("<system_instructions>").unwrap();
        let close = first.find("</system_instructions>").unwrap();
        let memory = first.find("# Memory\n").unwrap();
        assert!(open < memory && memory < close);
        assert!(first[..close].contains("- (preference) Always answer in Vietnamese."));
        // A resumed conversation gets only the prompt, update block included.
        spec.session = Session::Resume("c1".into());
        spec.prompt = "<memory_update>\nThe user changed what you remember.\n</memory_update>\n\n[Monday]\n\nhi".into();
        assert_eq!(prompt_text(&spec), spec.prompt);
        assert!(!prompt_text(&spec).contains("<system_instructions>"));
    }
}
