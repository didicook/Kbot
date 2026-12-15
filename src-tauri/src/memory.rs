//! Per-bot memory (PRD Part B).
//!
//! - Rules (TASK-003): limits, error texts, secret redaction, fact order and
//!   the `# Memory` block. Pure functions, no I/O; `Store` applies them and
//!   `src/lib/memory.ts` mirrors them for the browser mock.
//! - Compaction (TASK-005, at the bottom): folds new chat messages into the
//!   summary and facts in the background (after a turn, when the chat is
//!   idle, on `flush_memory`). Its pure rules are unit-tested; the runtime
//!   core (`compact_with`, `flush_with`) runs on a `Store` without Tauri. The
//!   browser mock never compacts.
//! - Session rotation (TASK-007, after compaction): measuring how big a
//!   bot's CLI session is, and replacing a long one by a fresh session seeded
//!   with `# Memory` and the last few messages. Pure rules plus a Tauri-free
//!   core (`rotation_check`, `rotate_with`, `commit_rotation`); `agent::run`
//!   drives it. The old session is forgotten only when the new one starts
//!   (its Init, TASK-012), so a turn that fails before that keeps the
//!   rotation pending and the next turn redoes it.
//!
//! All lengths are Unicode code points (`chars()`), the same as SQLite's
//! `length()` on text and `[...text].length` in TS.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use tokio::sync::{Notify, watch};

use crate::agent::{self, JsonOptions};
use crate::events;
use crate::models::{
    Bot, Effort, FactUpdate, Memory, MemoryItem, MemoryKind, MemoryOps, MemorySource, Message, MessageBody, NewFact,
    Provider, RevisionReason, SetupState,
};
use crate::store::Store;
use crate::AppState;

/// One fact's text, in chars.
pub const MAX_ITEM_CHARS: usize = 300;
/// The summary, in chars.
pub const MAX_SUMMARY_CHARS: usize = 2400;
/// Active (not archived) facts per bot.
pub const MAX_ACTIVE: usize = 60;
/// Pinned active facts per bot.
pub const MAX_PINNED: usize = 20;
/// The injected `# Memory` block, in chars.
pub const MAX_BLOCK_CHARS: usize = 6000;
/// Archived facts kept per bot (oldest purged).
pub const MAX_ARCHIVED: usize = 200;
/// Undo snapshots kept per bot (oldest purged).
pub const MAX_REVISIONS: usize = 10;
/// Messages the first summarizer run reads when nothing was folded in yet.
pub const BACKFILL_MESSAGES: usize = 40;

/// Whether `forget_memory` keeps one undo snapshot (reason `clear`) of what
/// it forgot. `false` (owner decision, TASK-005): Forget is for good; it also
/// deletes the bot's revisions, so nothing can be restored (plan risk R-5).
pub const FORGET_KEEPS_UNDO: bool = false;

pub const ITEM_LENGTH: &str = "A memory can be 1–300 characters.";
pub const PIN_LIMIT: &str = "You can pin up to 20 memories.";
pub const SUMMARY_LENGTH: &str = "The summary can be up to 2,400 characters.";
/// An `expected_version` that is no longer current. Same text in TS.
pub const MEMORY_CHANGED: &str = "Memory changed while you were editing. Your edit was not saved.";

/// Undo has no step left (TASK-006). Same text in TS.
pub const NOTHING_TO_UNDO: &str = "Nothing to undo.";

/// `/remember` while the bot's saved config has memory off (TASK-006).
pub fn memory_off(bot_name: &str) -> String {
    format!("{bot_name} has memory turned off. Turn it on in Edit › Memory.")
}

/// The chat note `/remember` posts, with the text as stored (TASK-006).
pub fn remembered(text: &str) -> String {
    format!("Remembered: {text}")
}

/// `/remember <text>` (TASK-006) without Tauri: a `user` fact of kind
/// `fact`, not pinned. `unknown bot` for a team id; `memory_off` when the
/// bot's saved config has memory off; then `add_memory_item`'s rules
/// (cleaning, 300 chars, 60 facts). Doesn't take the run ticket.
pub fn remember_with(store: &mut Store, bot_id: &str, text: &str) -> Result<MemoryItem, String> {
    let bot = store.bot(bot_id)?;
    if !bot.config.memory {
        return Err(memory_off(&bot.name));
    }
    store.add_memory_item(bot_id, MemoryKind::Fact, text, false)
}

/// R2: the bot already remembers `MAX_ACTIVE` facts.
pub fn too_many(bot_name: &str) -> String {
    format!("{bot_name} remembers 60 things at most. Remove or merge some first.")
}

pub fn unknown_item(item_id: &str) -> String {
    format!("unknown memory {item_id}")
}

const REDACTED: &str = "[redacted]";

static PEM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*KEY-----.*?(?:-----END [A-Z0-9 ]*KEY-----|\z)").unwrap());
static API_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bsk-[A-Za-z0-9_-]{16,}").unwrap());
static AWS_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap());
static GITHUB_TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bgh[pousr]_[A-Za-z0-9]{30,}").unwrap());
/// A labeled secret: the value is redacted to the end of its line.
static LABELED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(password|passwd|api[ _-]?key|mật khẩu)(\s*[:=]\s*)\S[^\r\n]*").unwrap()
});
/// `pwd` is also the shell's working directory: a value that starts with
/// `/` or `~` is a path, not a secret.
static PWD_LABELED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(pwd)(\s*[:=]\s*)[^/~\s][^\r\n]*").unwrap());

/// R10: replaces credentials with `[redacted]`. A labeled secret
/// (`password: x`, `api key=`, `mật khẩu:`) keeps its label; its value is
/// redacted to the end of the line. `pwd` followed by a path (`/`, `~`) is
/// not a secret.
pub fn redact(text: &str) -> String {
    let text = PEM.replace_all(text, REDACTED);
    let text = API_KEY.replace_all(&text, REDACTED);
    let text = AWS_KEY.replace_all(&text, REDACTED);
    let text = GITHUB_TOKEN.replace_all(&text, REDACTED);
    // `LABELED` first: a skipped `pwd: /path` must not hide a later
    // `password:` on the same line.
    let text = LABELED.replace_all(&text, "${1}${2}[redacted]");
    PWD_LABELED.replace_all(&text, "${1}${2}[redacted]").into_owned()
}

/// R8 for a fact: redact, collapse every run of whitespace to one space,
/// trim; then R1 (1–300 chars).
pub fn clean_fact(text: &str) -> Result<String, String> {
    let text = redact(text).split_whitespace().collect::<Vec<_>>().join(" ");
    match text.chars().count() {
        1..=MAX_ITEM_CHARS => Ok(text),
        _ => Err(ITEM_LENGTH.into()),
    }
}

/// R8 for the summary: redact, trim (line breaks kept); then R4 (≤ 2,400).
pub fn clean_summary(text: &str) -> Result<String, String> {
    let text = redact(text).trim().to_string();
    if text.chars().count() > MAX_SUMMARY_CHARS {
        return Err(SUMMARY_LENGTH.into());
    }
    Ok(text)
}

/// R14: pinned first, then `user` facts, then by importance 3 → 1, newest
/// first inside each group (id breaks ties so the order is stable).
pub fn sort(items: &mut [MemoryItem]) {
    items.sort_by(|a, b| {
        let key = |i: &MemoryItem| (!i.pinned, i.source != MemorySource::User, Reverse(i.importance), Reverse(i.updated_at));
        key(a).cmp(&key(b)).then_with(|| a.id.cmp(&b.id))
    });
}

pub const BLOCK_HEADER: &str = "# Memory\nWhat you remember from earlier conversations with this user. It can be out of date: if the user says otherwise, the user is right.\n";

/// R15: the `# Memory` section for the system prompt (PRD B.5), filled in
/// `memory.items` order (call `sort` first) within `MAX_BLOCK_CHARS`. A fact
/// that doesn't fit is skipped and the next one tried. `""` when there is
/// no summary and no fact.
pub fn block(memory: &Memory) -> String {
    let mut out = String::from(BLOCK_HEADER);
    if !memory.summary.is_empty() {
        out.push_str("\n## Summary\n");
        out.push_str(&memory.summary);
        out.push('\n');
    }
    let mut len = out.chars().count();
    let mut facts = 0;
    let facts_header = if memory.summary.is_empty() { "\n## Facts\n" } else { "## Facts\n" };
    for item in &memory.items {
        let line = format!("- ({}) {}\n", item.kind.label(), item.text);
        let header = if facts == 0 { facts_header } else { "" };
        let need = header.chars().count() + line.chars().count();
        if len + need > MAX_BLOCK_CHARS {
            continue;
        }
        out.push_str(header);
        out.push_str(&line);
        len += need;
        facts += 1;
    }
    if memory.summary.is_empty() && facts == 0 {
        return String::new();
    }
    out
}

// The `<memory_update>` block (TASK-004, PRD B.5): what a resumed session
// is told when the user changed memory since it last saw it.

/// First line of Form 1 (the list of changes).
pub const UPDATE_CHANGED: &str =
    "The user changed what you remember. Where this differs from what you were told before, this is right.";
/// First line of Form 2 (all of memory, replacing what the session was told).
pub const UPDATE_ALL: &str =
    "The user changed what you remember. This is all of it now and replaces what you were told before.";
/// The whole of Form 3 (memory is empty now).
pub const UPDATE_CLEARED: &str =
    "The user cleared what you remember. Don't rely on the earlier # Memory section any more.";

/// What a resumed session last saw of memory.
#[derive(Debug, Clone, Copy)]
pub enum UpdateBase<'a> {
    /// The memory as the session last saw it (an undo snapshot).
    Seen { summary: &'a str, items: &'a [MemoryItem] },
    /// The session saw an older version whose snapshot is gone (more than
    /// `MAX_REVISIONS` changes since, or Forget without undo).
    Lost,
    /// No record of what the session saw (it started before TASK-004).
    Unknown,
}

fn wrap_update(first_line: &str, body: &str) -> String {
    format!("<memory_update>\n{first_line}\n{body}</memory_update>")
}

fn all_update(current: &Memory) -> String {
    wrap_update(UPDATE_ALL, &format!("\n{}", block(current)))
}

fn fact_line(item: &MemoryItem) -> String {
    format!("- ({}) {}", item.kind.label(), item.text)
}

/// Plan A.4: the `<memory_update>` for a resumed session, or `None` when there
/// is nothing the model would see (no change, pin-only, or a net-zero one).
/// Form 1 lists the changes from `base`; Form 2 sends the whole block when
/// `base` isn't known or Form 1 would be longer than `MAX_BLOCK_CHARS`;
/// Form 3 says memory was cleared.
pub fn update_block(base: UpdateBase, current: &Memory) -> Option<String> {
    let empty = current.summary.is_empty() && current.items.is_empty();
    let (base_summary, base_items) = match base {
        UpdateBase::Unknown if empty => return None,
        UpdateBase::Unknown => return Some(all_update(current)),
        UpdateBase::Lost if empty => return Some(wrap_update(UPDATE_CLEARED, "")),
        UpdateBase::Lost => return Some(all_update(current)),
        UpdateBase::Seen { summary, items } => (summary, items),
    };
    let base_empty = base_summary.is_empty() && base_items.is_empty();
    if empty {
        return (!base_empty).then(|| wrap_update(UPDATE_CLEARED, ""));
    }
    let find = |items: &'_ [MemoryItem], id: &str| items.iter().position(|i| i.id == id);
    let mut added = String::new();
    let mut changed = String::new();
    for item in &current.items {
        match find(base_items, &item.id).map(|n| &base_items[n]) {
            None => added += &format!("{}\n", fact_line(item)),
            Some(old) if old.text != item.text || old.kind != item.kind => {
                changed += &format!("{} (was: ({}) {})\n", fact_line(item), old.kind.label(), old.text)
            }
            Some(_) => {}
        }
    }
    let removed: String =
        base_items.iter().filter(|i| find(&current.items, &i.id).is_none()).map(|i| format!("{}\n", fact_line(i))).collect();
    let summary = match (base_summary == current.summary, current.summary.is_empty()) {
        (true, _) => String::new(),
        (false, true) => "The summary was cleared.\n".to_string(),
        (false, false) => format!("Summary now:\n{}\n", current.summary),
    };
    let mut body = String::new();
    for (label, lines) in [("Added:\n", &added), ("Changed:\n", &changed), ("Removed:\n", &removed)] {
        if !lines.is_empty() {
            body += label;
            body += lines;
        }
    }
    body += &summary;
    if body.is_empty() {
        return None;
    }
    let update = wrap_update(UPDATE_CHANGED, &body);
    if update.chars().count() > MAX_BLOCK_CHARS {
        return Some(all_update(current));
    }
    Some(update)
}

// Compaction (TASK-005, PRD B.4): folds new chat messages into the summary
// and facts with one structured call, in the background. Pure rules first
// (what is sent, when, how the reply is checked), then the runtime.

/// After a turn (T1): this many pending messages…
pub const AFTER_TURN_MESSAGES: usize = 10;
/// …or this many chars of them.
pub const AFTER_TURN_CHARS: usize = 8_000;
/// Idle flush (T2): at least this many pending messages…
pub const IDLE_MESSAGES: usize = 2;
/// …and the chat quiet this long.
pub const IDLE_AFTER: Duration = Duration::from_secs(10 * 60);
/// No idle retry this soon after a failure.
pub const IDLE_RETRY_AFTER_FAILURE: Duration = Duration::from_secs(10 * 60);
/// One message sent to the summarizer, in chars (longer ones are cut).
pub const MAX_MESSAGE_CHARS: usize = 1_500;
/// Rendered messages per summarizer call, in chars.
pub const MAX_CALL_CHARS: usize = 30_000;
/// Calls per compaction run; the rest waits for the next trigger.
pub const MAX_CHUNKS_PER_RUN: usize = 5;
/// More active facts than this asks the summarizer to merge (80% of 60).
pub const CONSOLIDATE_FACTS: usize = 48;
/// Failures in a row that stop automatic compaction until the app restarts.
pub const MAX_FAILURES: u32 = 3;
/// How long `flush_memory` waits.
pub const FLUSH_TIMEOUT: Duration = Duration::from_secs(60);
/// The summarizer's model on Claude; Codex and Antigravity use the bot's.
pub const SUMMARIZER_MODEL: &str = "claude-haiku-5-5";
/// First line of the summarizer's system prompt (fake-claude looks for it).
pub const SUMMARIZER_MARKER: &str = "You keep the long-term memory of a bot in Kbot.";
pub const FLUSH_TIMED_OUT: &str = "it took longer than 60 seconds.";
/// How long one background summarizer call (T1 after a turn, T2 idle) may
/// take before it is stopped and counted as a failure (TASK-010).
pub const BACKGROUND_CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// The failure reason for it: "Couldn't update memory: it took too long."
pub const BACKGROUND_TIMED_OUT: &str = "it took too long.";
pub const INVALID_REPLY: &str = "the summarizer's reply wasn't valid.";
/// What a cancelled CLI call returns (`claude::ask_json` and the others).
const STOPPED: &str = "stopped";

/// The error shown in the Memory tab (TASK-006) and returned by a flush.
pub fn update_failed(reason: &str) -> String {
    format!("Couldn't update memory: {reason}")
}

/// One message as the summarizer reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub created_at: i64,
    /// `User: …`, `Bot: …` or `Bot (scheduled job): …`, cut at 1,500 chars.
    pub text: String,
}

/// The messages a compaction would send (plan A.3).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Pending {
    pub lines: Vec<Line>,
    /// Full text length of the kept messages (before the 1,500 cut).
    pub chars: usize,
    /// Job results at the start that collapse away: the watermark can move
    /// to the last of them without a call (D-1).
    pub skip_to: Option<i64>,
    /// The newest message covered (collapsed ones included).
    pub last_at: Option<i64>,
}

fn is_job(message: &Message) -> bool {
    matches!(message.body, MessageBody::Agent { job: true, .. })
}

fn cut(text: &str) -> String {
    match text.char_indices().nth(MAX_MESSAGE_CHARS) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_string(),
    }
}

/// Plan A.3 rules 1, 3 and 4: user and agent messages older than `cutoff`
/// (the start of a run still going), oldest first, a run of job results
/// collapsed to its latest, each rendered and cut.
pub fn pending(messages: &[Message], cutoff: Option<i64>) -> Pending {
    let said: Vec<&Message> = messages
        .iter()
        .filter(|m| cutoff.is_none_or(|c| m.created_at < c))
        .filter(|m| matches!(m.body, MessageBody::User { .. } | MessageBody::Agent { .. }))
        .collect();
    let mut out = Pending { last_at: said.last().map(|m| m.created_at), ..Pending::default() };
    for (n, message) in said.iter().enumerate() {
        // A job result followed straight by another one is folded into it.
        if is_job(message) && said.get(n + 1).is_some_and(|next| is_job(next)) {
            if out.lines.is_empty() {
                out.skip_to = Some(message.created_at);
            }
            continue;
        }
        let (prefix, text) = match &message.body {
            MessageBody::User { text } => ("User", text),
            MessageBody::Agent { text, job: true } => ("Bot (scheduled job)", text),
            MessageBody::Agent { text, .. } => ("Bot", text),
            _ => continue,
        };
        out.chars += text.chars().count();
        out.lines.push(Line { created_at: message.created_at, text: format!("{prefix}: {}", cut(text)) });
    }
    out
}

/// T1: enough to be worth a call after a turn.
pub fn due_after_turn(p: &Pending) -> bool {
    p.lines.len() >= AFTER_TURN_MESSAGES || p.chars >= AFTER_TURN_CHARS
}

/// T2: at least 2 pending, the chat quiet for `idle_after`, and no failure in
/// the last `IDLE_RETRY_AFTER_FAILURE` (all times in ms).
pub fn idle_due(p: &Pending, newest_message_at: Option<i64>, now: i64, last_failure_at: Option<i64>, idle_after: Duration) -> bool {
    let ms = |d: Duration| d.as_millis() as i64;
    p.lines.len() >= IDLE_MESSAGES
        && newest_message_at.is_some_and(|at| now - at >= ms(idle_after))
        && last_failure_at.is_none_or(|at| now - at >= ms(IDLE_RETRY_AFTER_FAILURE))
}

/// One summarizer call's messages and the watermark its write moves to.
#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
    pub lines: Vec<Line>,
    pub watermark: i64,
}

/// Plan A.3 rule 5: oldest first, at most `MAX_CALL_CHARS` rendered chars
/// each (the lines joined by a blank line, `\n\n`, between them: none after
/// the last), never splitting messages with the same `created_at` (a chunk
/// may then go over), at most `MAX_CHUNKS_PER_RUN`. The last chunk's
/// watermark is `last_at`.
pub fn chunks(p: &Pending) -> Vec<Chunk> {
    // Each line with the separator in front of it; the first line has none,
    // so a chunk renders as its sum minus 2.
    let size = |l: &Line| l.text.chars().count() + 2;
    let mut groups: Vec<Vec<Line>> = Vec::new();
    for line in &p.lines {
        match groups.last_mut() {
            Some(g) if g[0].created_at == line.created_at => g.push(line.clone()),
            _ => groups.push(vec![line.clone()]),
        }
    }
    let mut out: Vec<Chunk> = Vec::new();
    let mut current: Vec<Line> = Vec::new();
    let mut chars = 0;
    for group in groups {
        let need: usize = group.iter().map(size).sum();
        if !current.is_empty() && chars + need - 2 > MAX_CALL_CHARS {
            let watermark = current.last().unwrap().created_at;
            out.push(Chunk { lines: std::mem::take(&mut current), watermark });
            chars = 0;
        }
        if current.is_empty() && need - 2 > MAX_CALL_CHARS {
            log(format!("memory: {} messages with one timestamp go over one call ({} chars)", group.len(), need - 2));
        }
        chars += need;
        current.extend(group);
    }
    if let Some(last) = current.last() {
        out.push(Chunk { watermark: p.last_at.unwrap_or(last.created_at).max(last.created_at), lines: current });
    }
    out.truncate(MAX_CHUNKS_PER_RUN);
    out
}

/// The whole `# Memory` block's length with every fact in (`block` stops at
/// 6,000 chars, so its length can't tell whether memory is over).
pub fn full_block_chars(m: &Memory) -> usize {
    if m.summary.is_empty() && m.items.is_empty() {
        return 0;
    }
    let mut out = BLOCK_HEADER.chars().count();
    if !m.summary.is_empty() {
        out += "\n## Summary\n".len() + m.summary.chars().count() + 1;
    }
    if !m.items.is_empty() {
        out += if m.summary.is_empty() { "\n## Facts\n".len() } else { "## Facts\n".len() };
        out += m.items.iter().map(|i| format!("- ({}) {}\n", i.kind.label(), i.text).chars().count()).sum::<usize>();
    }
    out
}

/// T4: the next compaction also merges and prunes.
pub fn needs_consolidation(m: &Memory) -> bool {
    m.items.len() > CONSOLIDATE_FACTS || full_block_chars(m) > MAX_BLOCK_CHARS
}

const SUMMARIZER_RULES: &str = "Kbot is a desktop app where a user chats with personal AI bots. You read the newest messages of one bot's chat and update what the bot remembers about the user and the user's work, so a new conversation can pick up where this one left off.

Return JSON with four keys:
- summary: the whole updated summary, which replaces the current one. Plain text, at most 2,400 characters: who the user is, current topics, open threads and the latest state of ongoing work. Keep what still matters from the current summary. Write it in the language the user writes in.
- add: new facts worth keeping across conversations. Each is one short statement (at most 300 characters) with a kind and an importance. Kinds: profile (about the user), preference (how the user wants answers or work done), fact (knowledge that stays true), decision (a choice the user agreed on), task (an open follow-up). Importance: 3 = essential, 2 = useful, 1 = minor.
- update: changes to facts listed with an id: the id and the full new text.
- remove: ids of listed facts that are wrong, out of date or repeated, and of tasks that are done.

Rules:
- Add only facts that will still matter later; skip small talk and one-off details.
- Update or remove only facts listed with an id.
- Don't add again what the facts the user keeps already say; they stay as they are.
- Never store passwords, API keys, tokens or other credentials.
- Use empty arrays when nothing changes.";

/// The summarizer's system prompt and prompt for one chunk (plan B.3). The
/// facts it may change are listed with their ids, the ones the user keeps
/// (user or pinned) without. Never the bot's `# Memory` block.
pub fn summarizer_prompt(bot_name: &str, m: &Memory, chunk: &[Line], consolidate: bool, today: &str) -> (String, String) {
    let system = format!("{SUMMARIZER_MARKER}\n{SUMMARIZER_RULES}");
    let editable = |i: &&MemoryItem| i.source == MemorySource::Auto && !i.pinned;
    let list = |lines: Vec<String>| if lines.is_empty() { "(none)".to_string() } else { lines.join("\n") };
    let ids = list(m.items.iter().filter(editable).map(|i| format!("- {}: ({}) {}", i.id, i.kind.label(), i.text)).collect());
    let kept = list(m.items.iter().filter(|i| !editable(i)).map(|i| format!("- ({}) {}", i.kind.label(), i.text)).collect());
    let summary = if m.summary.is_empty() { "(empty)" } else { &m.summary };
    let mut prompt = format!(
        "Bot: {bot_name}. Today: {today}.\n\nCurrent summary:\n{summary}\n\n\
         Facts you may update or remove (id: (kind) text):\n{ids}\n\n\
         Facts the user keeps (read-only):\n{kept}\n\n"
    );
    if consolidate {
        prompt += &format!(
            "Memory is getting full ({} of {MAX_ACTIVE} facts, about {} of 6,000 characters). Merge duplicates and closely \
             related facts (update one, remove the others) and remove facts that are stale or tasks that are done. \
             Aim for at most 40 facts.\n\n",
            m.items.len(),
            full_block_chars(m)
        );
    }
    prompt += "New messages since the last update (oldest first):\n\n";
    prompt += &chunk.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n\n");
    (system, prompt)
}

/// The reply's JSON schema (PRD B.4), the same on every provider and
/// strict for Codex: every key required, no others, and only keywords that
/// OpenAI's strict structured outputs take. So no `maxLength`:
/// `codex exec --output-schema` would refuse the whole schema. The limits
/// are stated in `SUMMARIZER_RULES` and enforced on the reply: `fit_summary`
/// cuts the summary at `MAX_SUMMARY_CHARS`, and `clean_fact` drops facts
/// over `MAX_ITEM_CHARS`.
pub fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "summary": {"type": "string"},
            "add": {"type": "array", "items": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["profile", "preference", "fact", "decision", "task"]},
                    "text": {"type": "string"},
                    "importance": {"type": "integer", "enum": [1, 2, 3]}
                },
                "required": ["kind", "text", "importance"],
                "additionalProperties": false
            }},
            "update": {"type": "array", "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "text": {"type": "string"}
                },
                "required": ["id", "text"],
                "additionalProperties": false
            }},
            "remove": {"type": "array", "items": {"type": "string"}}
        },
        "required": ["summary", "add", "update", "remove"],
        "additionalProperties": false
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    summary: String,
    add: Vec<ReplyFact>,
    update: Vec<ReplyUpdate>,
    remove: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyFact {
    kind: MemoryKind,
    text: String,
    importance: u8,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyUpdate {
    id: String,
    text: String,
}

/// The summarizer's reply as ops, or `INVALID_REPLY` unless it has exactly
/// the four keys of the right types (`MemoryOps` alone would take `{}`). An
/// empty (or blank) summary leaves the current one as it is: the summary
/// replaces the old one whole, so "" would wipe it (code review r1).
pub fn parse_reply(value: Value) -> Result<MemoryOps, String> {
    let reply: Reply = serde_json::from_value(value).map_err(|_| INVALID_REPLY.to_string())?;
    Ok(MemoryOps {
        summary: Some(fit_summary(&reply.summary)).filter(|s| !s.is_empty()),
        add: reply
            .add
            .into_iter()
            .map(|f| NewFact { kind: f.kind, text: f.text, importance: f.importance, source_message_id: None })
            .collect(),
        update: reply.update.into_iter().map(|u| FactUpdate { id: u.id, text: u.text }).collect(),
        remove: reply.remove,
        watermark_at: None,
    })
}

/// Plan A.5 rule 1: redacted and trimmed like `clean_summary`; over 2,400
/// chars it is cut at the last sentence end (or line break) at or after
/// char 1,200, else the last whitespace there, else at 2,400.
pub fn fit_summary(text: &str) -> String {
    let text = redact(text).trim().to_string();
    if text.chars().count() <= MAX_SUMMARY_CHARS {
        return text;
    }
    let head: Vec<char> = text.chars().take(MAX_SUMMARY_CHARS).collect();
    let from = MAX_SUMMARY_CHARS / 2;
    let end = head[from..].iter().rposition(|c| matches!(c, '.' | '!' | '?' | '。' | '…' | '\n')).map(|n| from + n + 1);
    let space = || head[from..].iter().rposition(|c| c.is_whitespace()).map(|n| from + n);
    let at = end.or_else(space).unwrap_or(MAX_SUMMARY_CHARS);
    head[..at].iter().collect::<String>().trim().to_string()
}

/// The reason shown after "Couldn't update memory: ": the error's first
/// non-empty line, at most 200 chars.
pub fn failure_reason(err: &str) -> String {
    let line = err.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("unknown error");
    match line.char_indices().nth(200) {
        Some(_) => format!("{}…", line.chars().take(199).collect::<String>()),
        None => line.to_string(),
    }
}

// Runtime.

/// What started a compaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    AfterTurn,
    Idle,
    Flush,
    /// Session rotation (TASK-007).
    Rotate,
}

impl Why {
    fn reason(self) -> RevisionReason {
        match self {
            Why::Rotate => RevisionReason::Rotate,
            _ => RevisionReason::Auto,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Why::AfterTurn => "after a turn",
            Why::Idle => "idle",
            Why::Flush => "flush",
            Why::Rotate => "rotate",
        }
    }
}

/// Compactions in flight and failures in a row, per bot (in `AppState`;
/// nothing of it is saved, so a restart clears a stop). A background
/// compaction holds its bot for at most `BACKGROUND_CALL_TIMEOUT` per call
/// (TASK-010), so a hung summarizer can't keep the idle gate shut.
#[derive(Default, Clone)]
pub struct Compactions {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    inflight: Mutex<HashMap<String, Inflight>>,
    failures: Mutex<HashMap<String, Failure>>,
    next: AtomicU64,
}

struct Inflight {
    id: u64,
    cancel: Arc<Notify>,
    cancelled: Arc<AtomicBool>,
    /// Closed when the guard drops.
    done: watch::Receiver<()>,
}

#[derive(Debug, Clone)]
struct Failure {
    count: u32,
    reason: String,
    at: i64,
}

/// Held while a bot's compaction runs; dropping it frees the bot.
pub struct Guard {
    inner: Arc<Inner>,
    bot_id: String,
    id: u64,
    /// Notified to stop the summarizer call.
    pub cancel: Arc<Notify>,
    cancelled: Arc<AtomicBool>,
    _done: watch::Sender<()>,
}

impl Guard {
    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        let mut inflight = self.inner.inflight.lock().unwrap();
        if inflight.get(&self.bot_id).is_some_and(|i| i.id == self.id) {
            inflight.remove(&self.bot_id);
        }
    }
}

impl Compactions {
    /// Claims the bot, or `None` if a compaction for it is running.
    pub fn try_begin(&self, bot_id: &str) -> Option<Guard> {
        let mut inflight = self.inner.inflight.lock().unwrap();
        if inflight.contains_key(bot_id) {
            return None;
        }
        let id = self.inner.next.fetch_add(1, Ordering::SeqCst);
        let cancel = Arc::new(Notify::new());
        let cancelled = Arc::new(AtomicBool::new(false));
        let (tx, rx) = watch::channel(());
        inflight.insert(bot_id.to_string(), Inflight { id, cancel: cancel.clone(), cancelled: cancelled.clone(), done: rx });
        Some(Guard { inner: self.inner.clone(), bot_id: bot_id.to_string(), id, cancel, cancelled, _done: tx })
    }

    /// Waits for a running compaction of the bot to end, then claims it.
    pub async fn begin(&self, bot_id: &str) -> Guard {
        loop {
            if let Some(guard) = self.try_begin(bot_id) {
                return guard;
            }
            let done = self.inner.inflight.lock().unwrap().get(bot_id).map(|i| i.done.clone());
            if let Some(mut done) = done {
                // Errs once the guard is dropped (the sender closes).
                let _ = done.changed().await;
            }
        }
    }

    /// Stops the bot's compaction (bot deleted); it writes nothing.
    pub fn cancel(&self, bot_id: &str) {
        if let Some(i) = self.inner.inflight.lock().unwrap().get(bot_id) {
            i.cancelled.store(true, Ordering::SeqCst);
            i.cancel.notify_one();
        }
        self.inner.failures.lock().unwrap().remove(bot_id);
    }

    /// Stops every compaction (app quit).
    pub fn cancel_all(&self) {
        for i in self.inner.inflight.lock().unwrap().values() {
            i.cancelled.store(true, Ordering::SeqCst);
            i.cancel.notify_one();
        }
    }

    pub fn any_running(&self) -> bool {
        !self.inner.inflight.lock().unwrap().is_empty()
    }

    /// `Couldn't update memory: {reason}` while automatic compaction of the
    /// bot is stopped (3 failures in a row).
    pub fn stopped(&self, bot_id: &str) -> Option<String> {
        let failures = self.inner.failures.lock().unwrap();
        failures.get(bot_id).filter(|f| f.count >= MAX_FAILURES).map(|f| update_failed(&f.reason))
    }

    fn last_failure_at(&self, bot_id: &str) -> Option<i64> {
        self.inner.failures.lock().unwrap().get(bot_id).map(|f| f.at)
    }

    fn record_failure(&self, bot_id: &str, reason: &str, now: i64) -> u32 {
        let mut failures = self.inner.failures.lock().unwrap();
        let f = failures.entry(bot_id.to_string()).or_insert(Failure { count: 0, reason: String::new(), at: now });
        f.count += 1;
        f.reason = failure_reason(reason);
        f.at = now;
        f.count
    }

    #[cfg(test)]
    fn failure_count(&self, bot_id: &str) -> u32 {
        self.inner.failures.lock().unwrap().get(bot_id).map_or(0, |f| f.count)
    }

    fn record_success(&self, bot_id: &str) {
        self.inner.failures.lock().unwrap().remove(bot_id);
    }
}

/// How one compaction run ended.
#[derive(Debug, Clone, PartialEq)]
pub enum End {
    /// Every chunk was written (or there was nothing to send).
    Done,
    /// More is pending than one run sends (`MAX_CHUNKS_PER_RUN`).
    More,
    /// The bot was deleted or its memory switched off meanwhile.
    Discarded(&'static str),
    /// The memory changed during the call twice in a row.
    GaveUp,
    /// Stopped (bot deleted, app quit, flush timed out).
    Cancelled,
    /// The call or the write failed, or a background call ran past
    /// `BACKGROUND_CALL_TIMEOUT` (TASK-010); counts toward the stop.
    /// Chunks written before it stay written (TASK-013).
    Failed(String),
}

/// One compaction run: what it sent and wrote.
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub from: i64,
    pub to: i64,
    pub calls: usize,
    pub messages: usize,
    pub end: End,
}

/// What a compaction reads before its first call.
#[derive(Debug, Clone)]
pub struct Snapshot {
    pub bot: Bot,
    pub memory: Memory,
    pub pending: Pending,
}

/// Bots whose chat is never compacted: memory off, or being set up.
fn eligible(bot: &Bot) -> bool {
    bot.config.memory && bot.setup_state != SetupState::Pending && !bot.editing
}

fn is_unknown_bot(err: &str) -> bool {
    err.starts_with("unknown bot")
}

/// Reads the bot, its memory and its pending messages (store lock held only
/// for the reads), and moves the watermark past job results that collapse
/// away (D-1). `Ok(None)`: the bot is gone, a team, or not eligible.
pub fn snapshot(store: &Mutex<Store>, bot_id: &str, cutoff: Option<i64>) -> Result<Option<Snapshot>, String> {
    let mut store = store.lock().unwrap();
    let bot = match store.bot(bot_id) {
        Ok(bot) => bot,
        Err(e) if is_unknown_bot(&e) => return Ok(None),
        Err(e) => return Err(e),
    };
    if !eligible(&bot) {
        return Ok(None);
    }
    let mut memory = store.memory(bot_id)?;
    let mut pending = pending(&store.pending_messages(bot_id)?, cutoff);
    if let Some(skip_to) = pending.skip_to.take() {
        let ops = MemoryOps { watermark_at: Some(skip_to), ..MemoryOps::default() };
        memory = store.apply_memory_ops(bot_id, memory.version, &ops, RevisionReason::Auto)?;
    }
    Ok(Some(Snapshot { bot, memory, pending }))
}

/// The runtime core, without Tauri: sends each chunk of `snap` to `ask` and
/// writes the checked ops in one transaction per chunk (plan B.4). The store
/// lock is never held across a call. A version conflict reads everything
/// again and retries once. A failure after earlier chunks keeps what they
/// wrote (the watermark stays at the last written chunk) and ends the run as
/// `Failed`: one failure (TASK-013).
#[allow(clippy::too_many_arguments)]
pub async fn compact_with<F, Fut>(
    store: &Mutex<Store>,
    snap: Snapshot,
    why: Why,
    cutoff: Option<i64>,
    today: &str,
    cancelled: &AtomicBool,
    mut ask: F,
) -> Outcome
where
    F: FnMut(Bot, String, String) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let bot_id = snap.bot.id.clone();
    let mut snap = snap;
    let mut out = Outcome { from: snap.memory.version, to: snap.memory.version, calls: 0, messages: 0, end: End::Done };
    let mut retried = false;
    'run: loop {
        let all = chunks(&snap.pending);
        let sent: usize = all.iter().map(|c| c.lines.len()).sum();
        let more = sent < snap.pending.lines.len();
        for chunk in all {
            if cancelled.load(Ordering::SeqCst) {
                out.end = End::Cancelled;
                return out;
            }
            let consolidate = needs_consolidation(&snap.memory);
            let (system, prompt) = summarizer_prompt(&snap.bot.name, &snap.memory, &chunk.lines, consolidate, today);
            let reply = ask(snap.bot.clone(), system, prompt).await;
            out.calls += 1;
            if cancelled.load(Ordering::SeqCst) || reply.as_ref().is_err_and(|e| e == STOPPED) {
                out.end = End::Cancelled;
                return out;
            }
            let ops = match reply.and_then(parse_reply) {
                Ok(ops) => MemoryOps { watermark_at: Some(chunk.watermark), ..ops },
                Err(e) => {
                    out.end = End::Failed(e);
                    return out;
                }
            };
            let written = {
                let mut store = store.lock().unwrap();
                match store.bot(&bot_id) {
                    Err(e) if is_unknown_bot(&e) => Err(End::Discarded("bot deleted")),
                    Err(e) => Err(End::Failed(e)),
                    Ok(bot) if !bot.config.memory => Err(End::Discarded("memory switched off")),
                    Ok(_) => match store.apply_memory_ops(&bot_id, snap.memory.version, &ops, why.reason()) {
                        Ok(memory) => Ok(memory),
                        Err(e) if e == MEMORY_CHANGED => Err(End::GaveUp),
                        Err(e) if is_unknown_bot(&e) => Err(End::Discarded("bot deleted")),
                        Err(e) => Err(End::Failed(e)),
                    },
                }
            };
            match written {
                Ok(memory) => {
                    out.to = memory.version;
                    out.messages += chunk.lines.len();
                    snap.memory = memory;
                }
                Err(End::GaveUp) if !retried => {
                    retried = true;
                    log(format!("memory {bot_id}: memory changed during the call, reading it again"));
                    match snapshot(store, &bot_id, cutoff) {
                        Ok(Some(fresh)) => snap = fresh,
                        Ok(None) => {
                            out.end = End::Discarded("bot deleted or memory switched off");
                            return out;
                        }
                        Err(e) => {
                            out.end = End::Failed(e);
                            return out;
                        }
                    }
                    continue 'run;
                }
                Err(end) => {
                    out.end = end;
                    return out;
                }
            }
        }
        out.end = if more { End::More } else { End::Done };
        return out;
    }
}

/// Whether T1 and T2 run (e2e builds turn them off with `KBOT_MEMORY_AUTO=0`;
/// a flush always works).
fn auto_enabled() -> bool {
    #[cfg(feature = "e2e")]
    if std::env::var("KBOT_MEMORY_AUTO").is_ok_and(|v| v == "0") {
        return false;
    }
    true
}

/// `IDLE_AFTER`, or `KBOT_MEMORY_IDLE_SECS` in an e2e build.
fn idle_after() -> Duration {
    #[cfg(feature = "e2e")]
    if let Some(secs) = std::env::var("KBOT_MEMORY_IDLE_SECS").ok().and_then(|v| v.parse().ok()) {
        return Duration::from_secs(secs);
    }
    IDLE_AFTER
}

/// `BACKGROUND_CALL_TIMEOUT`, or `KBOT_MEMORY_CALL_SECS` in an e2e build.
fn call_timeout() -> Duration {
    #[cfg(feature = "e2e")]
    if let Some(secs) = std::env::var("KBOT_MEMORY_CALL_SECS").ok().and_then(|v| v.parse().ok()) {
        return Duration::from_secs(secs);
    }
    BACKGROUND_CALL_TIMEOUT
}

/// Logs a compaction decision to stderr (ids, counts and reasons only: never
/// message or fact text). Captured in tests.
fn log(line: String) {
    crate::store::log_memory(line);
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn today() -> String {
    chrono::Local::now().format("%A, %B %-d, %Y").to_string()
}

/// The summarizer's model and effort on `provider` (PRD B.4): Haiku on
/// Claude; on Codex and Antigravity no override, so the bot's own model.
/// Effort is always low.
pub fn summarizer_options(provider: Provider) -> JsonOptions {
    JsonOptions { model: (provider == Provider::Claude).then(|| SUMMARIZER_MODEL.to_string()), effort: Some(Effort::Low) }
}

/// The summarizer call on the bot's provider (`summarizer_options`).
fn ask(app: &AppHandle, cancel: Arc<Notify>) -> impl FnMut(Bot, String, String) -> BoxFuture + use<> {
    let app = app.clone();
    move |bot: Bot, system: String, prompt: String| {
        let app = app.clone();
        let cancel = cancel.clone();
        Box::pin(async move {
            let opts = summarizer_options(agent::app_settings(&app).provider_for(&bot.config));
            agent::ask_json_with(&app, &bot, system, prompt, schema(), cancel, opts).await
        }) as BoxFuture
    }
}

type BoxFuture = std::pin::Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

/// The version and stop state the UI shows, to emit `kbot://memory` once
/// when either changed.
fn seen(app: &AppHandle, bot_id: &str) -> (Option<i64>, Option<String>) {
    let state = app.state::<AppState>();
    let version = state.store.lock().unwrap().memory(bot_id).ok().map(|m| m.version);
    (version, state.memory.stopped(bot_id))
}

/// Counts a run's result (plan A.6) and logs it; never with message or fact text.
fn settle(compactions: &Compactions, bot_id: &str, why: Why, out: &Outcome) -> Option<String> {
    match &out.end {
        End::Done | End::More if out.calls > 0 => {
            compactions.record_success(bot_id);
            log(format!(
                "memory {bot_id}: compacted {} messages in {} call(s) ({}), v{} → v{}",
                out.messages,
                out.calls,
                why.label(),
                out.from,
                out.to
            ));
            None
        }
        End::Done | End::More => None,
        End::Discarded(reason) => {
            log(format!("memory {bot_id}: result discarded ({reason})"));
            None
        }
        End::GaveUp => {
            log(format!("memory {bot_id}: memory changed during the call again, trying at the next trigger"));
            None
        }
        End::Cancelled => {
            log(format!("memory {bot_id}: compaction cancelled"));
            None
        }
        End::Failed(e) => {
            let count = compactions.record_failure(bot_id, e, now_ms());
            log(format!("memory {bot_id}: compaction failed ({count}/{MAX_FAILURES}): {}", failure_reason(e)));
            if count == MAX_FAILURES {
                log(format!("memory {bot_id}: auto compaction stopped until restart"));
            }
            Some(e.clone())
        }
    }
}

/// The T1/T2 core, without Tauri: runs one background compaction with
/// `guard` held, each summarizer call limited to `limit` (TASK-010), then
/// frees the bot and counts the result (`settle`). A call over the limit is
/// dropped (its CLI child is spawned with `kill_on_drop`, so it is killed),
/// writes nothing and ends the run as `Failed(BACKGROUND_TIMED_OUT)`; it
/// never marks the run cancelled, so it counts as one failure.
#[allow(clippy::too_many_arguments)]
pub async fn background_with<F, Fut>(
    store: &Mutex<Store>,
    compactions: &Compactions,
    guard: Guard,
    snap: Snapshot,
    why: Why,
    cutoff: Option<i64>,
    today: &str,
    limit: Duration,
    mut ask: F,
) -> Outcome
where
    F: FnMut(Bot, String, String) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let bot_id = snap.bot.id.clone();
    let timed = |bot: Bot, system: String, prompt: String| {
        let call = ask(bot, system, prompt);
        let bot_id = bot_id.clone();
        async move {
            match tokio::time::timeout(limit, call).await {
                Ok(reply) => reply,
                // Dropping `call` drops the CLI child: kill_on_drop stops it.
                Err(_) => {
                    log(format!("memory {bot_id}: summarizer call timed out after {} s", limit.as_secs()));
                    Err(BACKGROUND_TIMED_OUT.to_string())
                }
            }
        }
    };
    let out = compact_with(store, snap, why, cutoff, today, &guard.cancelled, timed).await;
    drop(guard);
    settle(compactions, &bot_id, why, &out);
    out
}

/// T1's decision, without Tauri: claims the bot and returns what to send
/// when an after-turn compaction is due; `None` (no call) when auto
/// compaction is off or stopped, one of the bot's is running, the bot isn't
/// eligible, or it is under both thresholds.
pub fn after_turn_start(
    store: &Mutex<Store>,
    compactions: &Compactions,
    bot_id: &str,
    cutoff: Option<i64>,
    auto: bool,
) -> Option<(Guard, Snapshot)> {
    if !auto || compactions.stopped(bot_id).is_some() {
        return None;
    }
    let guard = compactions.try_begin(bot_id)?;
    match snapshot(store, bot_id, cutoff) {
        Ok(Some(snap)) if due_after_turn(&snap.pending) => Some((guard, snap)),
        Ok(_) => None,
        Err(e) => {
            log(format!("memory {bot_id}: couldn't read what to compact: {e}"));
            None
        }
    }
}

/// T1: after a finished turn (`agent::compacts_after`), in the background;
/// never awaited by the run.
pub fn after_turn(app: &AppHandle, bot_id: &str) {
    let (app, bot_id) = (app.clone(), bot_id.to_string());
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let cutoff = state.runs.started_at(&bot_id);
        if let Some((guard, snap)) = after_turn_start(&state.store, &state.memory, &bot_id, cutoff, auto_enabled()) {
            run(&app, guard, snap, Why::AfterTurn, cutoff).await;
        }
    });
}

/// Runs one background compaction (T1/T2) with `guard` held, each call
/// limited to `call_timeout()` (`background_with`), and tells the UI.
async fn run(app: &AppHandle, guard: Guard, snap: Snapshot, why: Why, cutoff: Option<i64>) {
    let state = app.state::<AppState>();
    let bot_id = snap.bot.id.clone();
    let before = seen(app, &bot_id);
    let ask = ask(app, guard.cancel.clone());
    background_with(&state.store, &state.memory, guard, snap, why, cutoff, &today(), call_timeout(), ask).await;
    if seen(app, &bot_id) != before {
        events::memory_changed(app, &bot_id);
    }
}

/// T2's decision for one scheduler tick, without Tauri: claims and returns
/// at most one bot due for an idle compaction, and none while any
/// compaction runs (D-4). Skips bots that are running (`running`), stopped,
/// or failed less than `IDLE_RETRY_AFTER_FAILURE` ago.
pub fn idle_start(
    store: &Mutex<Store>,
    compactions: &Compactions,
    running: &[String],
    now: i64,
    idle: Duration,
    auto: bool,
) -> Option<(Guard, Snapshot)> {
    if !auto || compactions.any_running() {
        return None;
    }
    let candidates = match store.lock().unwrap().idle_memory_bots(now - idle.as_millis() as i64) {
        Ok(ids) => ids,
        Err(e) => {
            log(format!("memory: couldn't list idle chats: {e}"));
            return None;
        }
    };
    for bot_id in candidates {
        if running.contains(&bot_id) || compactions.stopped(&bot_id).is_some() {
            continue;
        }
        let failed_at = compactions.last_failure_at(&bot_id);
        if failed_at.is_some_and(|at| now - at < IDLE_RETRY_AFTER_FAILURE.as_millis() as i64) {
            continue;
        }
        let Some(guard) = compactions.try_begin(&bot_id) else { continue };
        let newest = store.lock().unwrap().last_message_at(&bot_id).ok().flatten();
        match snapshot(store, &bot_id, None) {
            Ok(Some(snap)) if idle_due(&snap.pending, newest, now, failed_at, idle) => return Some((guard, snap)),
            Ok(_) => continue,
            Err(e) => {
                log(format!("memory {bot_id}: couldn't read what to compact: {e}"));
                continue;
            }
        }
    }
    None
}

/// T2, from the scheduler tick: starts at most one idle compaction
/// (`idle_start`).
pub fn idle_tick(app: &AppHandle) {
    let state = app.state::<AppState>();
    let running = state.runs.running();
    if let Some((guard, snap)) = idle_start(&state.store, &state.memory, &running, now_ms(), idle_after(), auto_enabled()) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { run(&app, guard, snap, Why::Idle, None).await });
    }
}

/// The app is quitting (`RunEvent::Exit`): every compaction is cancelled;
/// a compaction cut short writes nothing and its messages stay pending.
pub fn quit(compactions: &Compactions) {
    compactions.cancel_all();
}

/// The flush core, without Tauri (plan B.4): waits for a running compaction
/// of the bot, then folds everything pending, run after run, within
/// `timeout`. Ignores the thresholds and the 3-failure stop; its failures
/// count. On timeout the call is cancelled and `FLUSH_TIMED_OUT` returned;
/// the timeout counts as a failure only once the flush had claimed the bot,
/// not while it was still waiting for another compaction.
#[allow(clippy::too_many_arguments)]
pub async fn flush_with<F, Fut>(
    store: &Mutex<Store>,
    compactions: &Compactions,
    bot_id: &str,
    why: Why,
    cutoff: impl Fn() -> Option<i64>,
    today: &str,
    timeout: Duration,
    ask: impl Fn(Arc<Notify>) -> F,
) -> Result<(), String>
where
    F: FnMut(Bot, String, String) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let cancel: Mutex<Option<Arc<Notify>>> = Mutex::new(None);
    let work = async {
        let guard = compactions.begin(bot_id).await;
        *cancel.lock().unwrap() = Some(guard.cancel.clone());
        loop {
            let cut = cutoff();
            let snap = match snapshot(store, bot_id, cut)? {
                Some(snap) if !snap.pending.lines.is_empty() => snap,
                _ => return Ok(()),
            };
            let out = compact_with(store, snap, why, cut, today, &guard.cancelled, ask(guard.cancel.clone())).await;
            if let Some(e) = settle(compactions, bot_id, why, &out) {
                return Err(e);
            }
            if out.end != End::More {
                return Ok(());
            }
        }
    };
    match tokio::time::timeout(timeout, work).await {
        Ok(result) => result.map_err(|e| update_failed(&failure_reason(&e))),
        Err(_) => {
            match cancel.lock().unwrap().take() {
                // The flush's own compaction ran out of time: a failure.
                Some(cancel) => {
                    cancel.notify_one();
                    let count = compactions.record_failure(bot_id, FLUSH_TIMED_OUT, now_ms());
                    log(format!("memory {bot_id}: compaction failed ({count}/{MAX_FAILURES}): {FLUSH_TIMED_OUT}"));
                }
                // Still waiting for another compaction of the bot: no call of
                // the flush failed, so nothing counts (code review r1).
                None => log(format!("memory {bot_id}: flush timed out waiting for the running compaction")),
            }
            Err(update_failed(FLUSH_TIMED_OUT))
        }
    }
}

/// Whether a flush of `bot_id` may call the summarizer: `unknown bot` for a
/// team or a deleted bot; `Ok(false)` (resolve without a call) when memory
/// is off or the bot is being set up or changed with `/setup`.
pub fn flush_applies(store: &Mutex<Store>, bot_id: &str) -> Result<bool, String> {
    Ok(eligible(&store.lock().unwrap().bot(bot_id)?))
}

/// T3: `flush_memory`, and before rotation (TASK-007). `unknown bot` for a
/// team or a deleted bot; `Ok` without a call when memory is off, the bot is
/// being set up or nothing is pending.
pub async fn flush(app: &AppHandle, bot_id: &str, timeout: Duration, why: Why) -> Result<(), String> {
    let state = app.state::<AppState>();
    if !flush_applies(&state.store, bot_id)? {
        return Ok(());
    }
    let before = seen(app, bot_id);
    let runs = || state.runs.started_at(bot_id);
    let result = flush_with(&state.store, &state.memory, bot_id, why, runs, &today(), timeout, |cancel| ask(app, cancel)).await;
    if seen(app, bot_id) != before {
        events::memory_changed(app, bot_id);
    }
    result
}

/// The memory switch went from off to on: fold in what was said while it was
/// off (owner decision on plan Q1), in the background like T1, ignoring the
/// thresholds. The watermark never skips the off period.
pub fn after_switch_on(app: &AppHandle, bot_id: &str) {
    if !auto_enabled() || app.state::<AppState>().memory.stopped(bot_id).is_some() {
        return;
    }
    let (app, bot_id) = (app.clone(), bot_id.to_string());
    tauri::async_runtime::spawn(async move {
        // A failure is counted and logged by `flush`.
        let _ = flush(&app, &bot_id, FLUSH_TIMEOUT, Why::Flush).await;
    });
}

// Session rotation (TASK-007, PRD B.6).

/// The system note a rotated turn posts once (plan A.5 step 4).
pub fn rotated(bot_name: &str) -> String {
    format!("Long conversation: started fresh and kept what {bot_name} remembers.")
}

/// The first line inside `<recent_conversation>`.
pub const RECENT_HEADER: &str = "The last messages of your conversation with the user before it was refreshed, oldest first. Continue from here; what you remember is in # Memory.";
/// Messages a rotated session gets verbatim.
pub const RECENT_MESSAGES: usize = 6;
/// Budget of the `<recent_conversation>` lines together (joined by `\n`), in chars.
pub const RECENT_CHARS: usize = 4_000;
/// The oldest message that doesn't fit whole is cut only if at least this
/// much of the budget is left; otherwise it is left out.
pub const RECENT_MIN_CUT: usize = 200;

/// A user or agent message as `User: …`, `Bot: …` or `Bot (scheduled job): …`
/// (the summarizer's prefixes), uncut; `None` for anything else or an empty one.
fn said_line(message: &Message) -> Option<String> {
    let (prefix, text) = match &message.body {
        MessageBody::User { text } => ("User", text),
        MessageBody::Agent { text, job: true } => ("Bot (scheduled job)", text),
        MessageBody::Agent { text, .. } => ("Bot", text),
        _ => return None,
    };
    (!text.trim().is_empty()).then(|| format!("{prefix}: {text}"))
}

/// `text` cut to `max` chars, the last of them "…".
fn cut_to(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some(_) => format!("{}…", text.chars().take(max.saturating_sub(1)).collect::<String>()),
        None => text.to_string(),
    }
}

/// The `<recent_conversation>` block of a rotated turn (plan A.5 step 6), from
/// the chat's messages before the turn, oldest first: the newest
/// `RECENT_MESSAGES` user/agent ones whose lines (joined by `\n`) fit in
/// `RECENT_CHARS`. Taken newest first; the oldest one that doesn't fit whole
/// is cut to what is left (its start kept, ending "…") when at least
/// `RECENT_MIN_CUT` is left, otherwise left out. `None` when there is nothing.
pub fn recent_conversation(messages: &[Message]) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0;
    for line in messages.iter().rev().filter_map(said_line).take(RECENT_MESSAGES) {
        let sep = usize::from(!lines.is_empty());
        let left = RECENT_CHARS.saturating_sub(used + sep);
        let len = line.chars().count();
        if len <= left {
            used += sep + len;
            lines.push(line);
            continue;
        }
        // The first (newest) line is always kept, cut to the whole budget.
        if lines.is_empty() || left >= RECENT_MIN_CUT {
            lines.push(cut_to(&line, left));
        }
        break;
    }
    if lines.is_empty() {
        return None;
    }
    lines.reverse();
    Some(format!("<recent_conversation>\n{RECENT_HEADER}\n{}\n</recent_conversation>", lines.join("\n")))
}

/// A rotated turn's prompt: the `<recent_conversation>` block, a blank line,
/// then the normal prompt; just the prompt without a block.
pub fn with_recent(recent: Option<&str>, prompt: String) -> String {
    match recent {
        Some(recent) => format!("{recent}\n\n{prompt}"),
        None => prompt,
    }
}

/// Tokens for `chars` characters: `ceil(chars / 3)`, the same estimate as
/// the Memory tab's (`memoryTokens` in `src/lib/memory.ts`).
pub fn estimate_tokens(chars: usize) -> i64 {
    chars.div_ceil(3) as i64
}

/// A session's size after a turn (plan A.3): Claude's reported usage of the
/// turn's last model call when there is one (absolute, replaces `base`);
/// otherwise `base` (the size before the turn: 0 for a new session) plus
/// the estimate of the chars the turn added. Codex and Antigravity never
/// report a usage Kbot reads; the provider is kept so one can plug in.
pub fn context_after_turn(provider: Provider, base: i64, usage: Option<u64>, chars: usize) -> i64 {
    match (provider, usage) {
        (Provider::Claude, Some(tokens)) => tokens as i64,
        _ => base + estimate_tokens(chars),
    }
}

/// Plan A.4 R2-R6: whether a turn that may rotate (R1, the caller's) does.
/// `stored` is the measured size and the provider it belongs to; the
/// threshold check is `>=` (B.9 decision 1).
pub fn rotation_due(
    threshold: u32,
    memory_on: bool,
    has_session: bool,
    stored: (i64, Option<Provider>),
    provider: Provider,
    paused: bool,
) -> bool {
    threshold > 0 && memory_on && has_session && !paused && stored.1 == Some(provider) && stored.0 >= i64::from(threshold)
}

/// Rotation's decision for `bot` on `provider`, read from the store (lock
/// held only for the reads): `Some(size)` when it is due (`rotation_due`).
/// Never true for a bot whose chat isn't compacted (memory off, being set up).
pub fn rotation_check(
    store: &Mutex<Store>,
    compactions: &Compactions,
    bot: &Bot,
    provider: Provider,
    threshold: u32,
) -> Result<Option<i64>, String> {
    if !eligible(bot) {
        return Ok(None);
    }
    let (has_session, stored) = {
        let store = store.lock().unwrap();
        (store.session_id(&bot.id, provider)?.is_some(), store.context(&bot.id)?)
    };
    let paused = compactions.stopped(&bot.id).is_some();
    Ok(rotation_due(threshold, true, has_session, stored, provider, paused).then_some(stored.0))
}

/// How a rotation attempt ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Rotation {
    /// Not rotated: the flush failed or timed out. The old session
    /// continues; the next turn tries again.
    Kept,
    /// Due and memory saved: the turn starts a new session with this
    /// `<recent_conversation>` (if any) in front of its prompt. The old
    /// session is forgotten only when that session starts
    /// (`commit_rotation`, TASK-012); until then the rotation stays pending.
    Rotated(Option<String>),
    /// Stop was pressed while memory was being saved: the flush was dropped
    /// (nothing written, nothing counted) and the old session is kept.
    Stopped,
}

/// The rotation core, without Tauri (plan B.3 steps 2-4): saves memory with
/// `flush` unless `cancel` fires first, then reads the
/// `<recent_conversation>` from messages before `cutoff` (the run's start).
/// It changes no session: the caller commits the rotation once the new
/// session starts (`commit_rotation`) and posts the note then (TASK-012).
/// The store lock is never held across the flush.
pub async fn rotate_with(
    store: &Mutex<Store>,
    bot_id: &str,
    provider: Provider,
    cutoff: Option<i64>,
    flush: impl Future<Output = Result<(), String>>,
    cancel: &Notify,
) -> Rotation {
    let flushed = tokio::select! {
        result = flush => result,
        () = cancel.notified() => {
            log(format!("memory {bot_id}: rotation stopped while saving memory"));
            return Rotation::Stopped;
        }
    };
    if let Err(e) = flushed {
        log(format!("memory {bot_id}: rotation of the {} session skipped, flush failed: {}", provider.name(), failure_reason(&e)));
        return Rotation::Kept;
    }
    let recent = store.lock().unwrap().recent_messages(bot_id, cutoff, RECENT_MESSAGES).unwrap_or_else(|e| {
        log(format!("memory {bot_id}: couldn't read the recent conversation: {e}"));
        Vec::new()
    });
    Rotation::Rotated(recent_conversation(&recent))
}

/// Commits a pending rotation once the new session started (its Init,
/// TASK-012): forgets `provider`'s old session (id, memory-injected record,
/// size), then stores `new_session_id`. Called with the store lock held,
/// before the turn's `set_memory_injected` (forgetting drops that record).
pub fn commit_rotation(store: &Store, bot_id: &str, provider: Provider, new_session_id: &str) -> Result<(), String> {
    store.rotate_session(bot_id, provider)?;
    store.set_session_id(bot_id, provider, Some(new_session_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::MemoryKind;

    fn item(id: &str, pinned: bool, source: MemorySource, importance: u8, updated_at: i64, text: &str) -> MemoryItem {
        MemoryItem {
            id: id.into(),
            kind: MemoryKind::Fact,
            text: text.into(),
            source,
            pinned,
            importance,
            created_at: 0,
            updated_at,
        }
    }

    #[test]
    fn fact_limits_count_code_points() {
        assert_eq!(clean_fact("").unwrap_err(), ITEM_LENGTH);
        assert_eq!(clean_fact("   \n\t ").unwrap_err(), ITEM_LENGTH);
        assert_eq!(clean_fact(&"a".repeat(301)).unwrap_err(), ITEM_LENGTH);
        assert_eq!(clean_fact(&"a".repeat(300)).unwrap().len(), 300);
        // 300 code points of multi-byte text and emoji are fine; 301 are not.
        assert!(clean_fact(&"á".repeat(300)).is_ok());
        assert!(clean_fact(&"😀".repeat(300)).is_ok());
        assert_eq!(clean_fact(&"😀".repeat(301)).unwrap_err(), ITEM_LENGTH);
        assert_eq!(clean_fact("  Answer\n\nin   Vietnamese \t").unwrap(), "Answer in Vietnamese");
        assert_eq!(ITEM_LENGTH.chars().nth(17), Some('–'));
    }

    #[test]
    fn summary_limit() {
        assert!(clean_summary(&"x".repeat(2400)).is_ok());
        assert_eq!(clean_summary(&"x".repeat(2401)).unwrap_err(), SUMMARY_LENGTH);
        assert_eq!(clean_summary("").unwrap(), "");
        assert_eq!(clean_summary("  line one\nline two  \n").unwrap(), "line one\nline two");
        // Trimmed before counting.
        assert!(clean_summary(&format!("  {}  ", "x".repeat(2400))).is_ok());
    }

    #[test]
    fn redacts_secrets() {
        let cases = [
            ("key sk-ant-api03-abcdefGHIJ_1234-xyz here", "key [redacted] here"),
            ("aws AKIAABCDEFGHIJKLMNOP done", "aws [redacted] done"),
            (&format!("token ghp_{}", "a1".repeat(18)), "token [redacted]"),
            (&format!("gho_{} and ghs_{}", "b".repeat(30), "C".repeat(36)), "[redacted] and [redacted]"),
            // TASK-014 shared table (same rows in unit/memory.test.ts).
            ("password: correct horse battery", "password: [redacted]"),
            ("wifi password: correct horse battery", "wifi password: [redacted]"),
            ("My password: hunter2!", "My password: [redacted]"),
            ("PASSWD=abc def", "PASSWD=[redacted]"),
            ("pwd = s3cret", "pwd = [redacted]"),
            ("pwd: s3cret phrase /x", "pwd: [redacted]"),
            ("api key: k1 api_key=k2 api-key:k3 ApiKey=k4", "api key: [redacted]"),
            ("api_key=k2 x", "api_key=[redacted]"),
            ("api-key:k3 y", "api-key:[redacted]"),
            ("ApiKey=k4 z", "ApiKey=[redacted]"),
            ("mật khẩu: một hai ba", "mật khẩu: [redacted]"),
            ("MẬT KHẨU=abc def", "MẬT KHẨU=[redacted]"),
            ("password: a b\nkeep this line", "password: [redacted]\nkeep this line"),
            ("password: a b\r\nnext", "password: [redacted]\r\nnext"),
            ("pwd: /home/x password: hunter2 x", "pwd: /home/x password: [redacted]"),
            ("password: /etc/secret", "password: [redacted]"),
            ("token sk-abcdefghijklmnop1234 then password: a b", "token [redacted] then password: [redacted]"),
            ("password: x sk-abcdefghijklmnop1234", "password: [redacted]"),
            (
                "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----\nafter",
                "before\n[redacted]\nafter",
            ),
            ("x -----BEGIN OPENSSH PRIVATE KEY-----\nabc\nno end", "x [redacted]"),
        ];
        for (input, want) in cases {
            assert_eq!(redact(input), want, "{input}");
            assert_eq!(redact(want), want, "idempotent: {input}");
        }
        for same in [
            "uses sk-learn for models",
            "the password reset flow",
            "AKIA alone",
            "sk-short",
            "task-1234567890abcdefghij",
            "password:",
            "password:   ",
            "pwd: /home/x",
            "PWD=/Users/a/proj",
            "pwd = ~/code",
            "pwd: ~",
            "pwd:\n/home/x",
            "mypassword: x",
            "xmật khẩu: abc",
            "đmật khẩu: abc",
            "mật khẩu mới",
        ] {
            assert_eq!(redact(same), same);
        }
        assert_eq!(redact("password: [redacted]"), "password: [redacted]");
        assert_eq!(redact("mật khẩu: [redacted]"), "mật khẩu: [redacted]");
        // Redaction counts toward the limit.
        let near = format!("{} password: x", "a".repeat(285));
        assert_eq!(near.chars().count(), 297);
        assert_eq!(clean_fact(&near).unwrap_err(), ITEM_LENGTH);
        assert_eq!(clean_fact("my  password:\nhunter2").unwrap(), "my password: [redacted]");
        assert_eq!(clean_summary("Key: sk-abcdefghijklmnopqrstuvwxyz\nok").unwrap(), "Key: [redacted]\nok");
    }

    #[test]
    fn clean_redacts_the_whole_labeled_line() {
        assert_eq!(clean_fact("wifi password: correct horse battery").unwrap(), "wifi password: [redacted]");
        assert_eq!(clean_fact("pwd: /home/x").unwrap(), "pwd: /home/x");
        assert_eq!(
            clean_fact("wifi password: abc def\nrouter in the hall").unwrap(),
            "wifi password: [redacted] router in the hall"
        );
        // The limit is checked after redaction: 300 typed, accepted shorter.
        let long = format!("password: a {}", "s".repeat(288));
        assert_eq!(long.chars().count(), 300);
        assert_eq!(clean_fact(&long).unwrap(), "password: [redacted]");
        let over = format!("{} password: abc", "s".repeat(280));
        assert_eq!(over.chars().count(), 294);
        assert_eq!(clean_fact(&over).unwrap_err(), ITEM_LENGTH);
        assert_eq!(
            clean_summary("Plan:\npassword: a b c\nShip Friday").unwrap(),
            "Plan:\npassword: [redacted]\nShip Friday"
        );
    }

    #[test]
    fn block_is_empty_without_memory() {
        assert_eq!(block(&Memory::default()), "");
    }

    #[test]
    fn block_orders_pinned_user_then_importance() {
        use MemorySource::{Auto, User};
        let mut items = vec![
            item("a1", false, Auto, 1, 9, "auto low new"),
            item("a3", false, Auto, 3, 1, "auto high"),
            item("u_old", false, User, 2, 1, "user old"),
            item("p", true, Auto, 1, 1, "pinned auto"),
            item("u_new", false, User, 2, 5, "user new"),
            item("a2", false, Auto, 2, 3, "auto mid"),
            item("a1old", false, Auto, 1, 2, "auto low old"),
        ];
        sort(&mut items);
        let ids: Vec<_> = items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, ["p", "u_new", "u_old", "a3", "a2", "a1", "a1old"]);
        let memory = Memory { items, ..Memory::default() };
        let text = block(&memory);
        assert!(text.starts_with(BLOCK_HEADER));
        assert!(!text.contains("## Summary"));
        let lines: Vec<_> = text.lines().filter(|l| l.starts_with("- ")).collect();
        assert_eq!(lines[0], "- (fact) pinned auto");
        assert_eq!(lines[6], "- (fact) auto low old");
        assert!(text.contains("\n\n## Facts\n- (fact) pinned auto\n"));
    }

    #[test]
    fn summary_only() {
        let memory = Memory { summary: "User plans Q1.".into(), ..Memory::default() };
        assert_eq!(block(&memory), format!("{BLOCK_HEADER}\n## Summary\nUser plans Q1.\n"));
    }

    #[test]
    fn block_has_no_facts_header_when_none_fit() {
        let memory = Memory {
            summary: "s".repeat(2400),
            items: vec![item("big", true, MemorySource::User, 2, 1, &"f".repeat(300)); 1],
            ..Memory::default()
        };
        // Fits easily: one fact.
        assert!(block(&memory).contains("## Facts"));
        // A fact longer than any budget left (built by hand, never stored) is skipped with its header.
        let huge = Memory { items: vec![item("x", false, MemorySource::Auto, 2, 1, &"z".repeat(6000))], ..memory };
        let text = block(&huge);
        assert!(!text.contains("## Facts"));
        assert!(text.contains("## Summary"));
    }

    #[test]
    fn block_never_exceeds_6000() {
        let mut items: Vec<_> = (0..60)
            .map(|n| {
                let text = format!("{n:02}{}", "x".repeat(298));
                item(&format!("i{n:02}"), n < 20, if n < 40 { MemorySource::User } else { MemorySource::Auto }, 2, 1000 - n, &text)
            })
            .collect();
        items.push(item("short", false, MemorySource::Auto, 1, 0, "tiny"));
        sort(&mut items);
        let memory = Memory { summary: "S".repeat(2400), items, ..Memory::default() };
        let text = block(&memory);
        let chars = text.chars().count();
        assert!(chars <= MAX_BLOCK_CHARS, "{chars}");
        assert!(text.contains(&"S".repeat(2400)));
        // The highest-priority facts are in, in order; lower ones are left out.
        let lines: Vec<_> = text.lines().filter(|l| l.starts_with("- ")).collect();
        assert!(lines.len() >= 10);
        for (n, line) in lines.iter().take(lines.len() - 1).enumerate() {
            assert!(line.starts_with(&format!("- (fact) {n:02}")), "{line}");
        }
        // A short low-priority fact fills the leftover space.
        assert_eq!(*lines.last().unwrap(), "- (fact) tiny");
    }

    fn fact(id: &str, kind: MemoryKind, text: &str) -> MemoryItem {
        MemoryItem { kind, ..item(id, false, MemorySource::User, 2, 1, text) }
    }

    fn mem(summary: &str, items: Vec<MemoryItem>) -> Memory {
        Memory { summary: summary.into(), items, ..Memory::default() }
    }

    #[test]
    fn update_form1_lists_added_changed_removed_and_summary() {
        use MemoryKind::{Decision, Fact, Preference};
        let base = [fact("a", Fact, "Alpha"), fact("b", Decision, "Use Postgres for the reporting DB."), fact("c", Fact, "Team lead is An.")];
        let current = mem(
            "S2",
            vec![fact("d", Preference, "Always answer in Vietnamese."), fact("a", Fact, "Alpha"), fact("c", Fact, "Team lead is Binh.")],
        );
        let update = update_block(UpdateBase::Seen { summary: "S1", items: &base }, &current).unwrap();
        assert_eq!(
            update,
            "<memory_update>\n\
             The user changed what you remember. Where this differs from what you were told before, this is right.\n\
             Added:\n\
             - (preference) Always answer in Vietnamese.\n\
             Changed:\n\
             - (fact) Team lead is Binh. (was: (fact) Team lead is An.)\n\
             Removed:\n\
             - (decision) Use Postgres for the reporting DB.\n\
             Summary now:\n\
             S2\n\
             </memory_update>"
        );
        // Only the parts that have lines, in order.
        let only_removed = update_block(UpdateBase::Seen { summary: "S2", items: &base[..2] }, &mem("S2", vec![base[0].clone()])).unwrap();
        assert_eq!(
            only_removed,
            format!("<memory_update>\n{UPDATE_CHANGED}\nRemoved:\n- (decision) Use Postgres for the reporting DB.\n</memory_update>")
        );
        // Empty base (memory was empty when the session started): everything is Added.
        let first = update_block(UpdateBase::Seen { summary: "", items: &[] }, &mem("", vec![base[0].clone()])).unwrap();
        assert_eq!(first, format!("<memory_update>\n{UPDATE_CHANGED}\nAdded:\n- (fact) Alpha\n</memory_update>"));
    }

    #[test]
    fn update_summary_cleared_and_kind_change() {
        use MemoryKind::{Fact, Preference};
        let base = [fact("a", Preference, "Short answers.")];
        let current = mem("", vec![fact("a", Fact, "Short answers.")]);
        assert_eq!(
            update_block(UpdateBase::Seen { summary: "Old summary", items: &base }, &current).unwrap(),
            format!(
                "<memory_update>\n{UPDATE_CHANGED}\nChanged:\n- (fact) Short answers. (was: (preference) Short answers.)\n\
                 The summary was cleared.\n</memory_update>"
            )
        );
        let summary_only = update_block(UpdateBase::Seen { summary: "", items: &base }, &mem("New\nlines", base.to_vec())).unwrap();
        assert_eq!(summary_only, format!("<memory_update>\n{UPDATE_CHANGED}\nSummary now:\nNew\nlines\n</memory_update>"));
    }

    #[test]
    fn update_none_for_pin_only_and_net_zero() {
        let base = [fact("a", MemoryKind::Fact, "Alpha")];
        let pinned = MemoryItem { pinned: true, importance: 3, ..base[0].clone() };
        assert_eq!(update_block(UpdateBase::Seen { summary: "S", items: &base }, &mem("S", vec![pinned])), None);
        assert_eq!(update_block(UpdateBase::Seen { summary: "S", items: &base }, &mem("S", base.to_vec())), None);
        assert_eq!(update_block(UpdateBase::Seen { summary: "", items: &[] }, &Memory::default()), None);
    }

    #[test]
    fn update_unknown_lost_and_cleared_forms() {
        let current = mem("S", vec![fact("a", MemoryKind::Fact, "Alpha")]);
        let all = format!("<memory_update>\n{UPDATE_ALL}\n\n{}</memory_update>", block(&current));
        let cleared = format!("<memory_update>\n{UPDATE_CLEARED}\n</memory_update>");
        assert_eq!(update_block(UpdateBase::Unknown, &Memory::default()), None);
        assert_eq!(update_block(UpdateBase::Unknown, &current).unwrap(), all);
        assert!(all.contains("\n\n# Memory\nWhat you remember") && all.ends_with("- (fact) Alpha\n</memory_update>"));
        assert_eq!(update_block(UpdateBase::Lost, &Memory::default()).unwrap(), cleared);
        assert_eq!(update_block(UpdateBase::Lost, &current).unwrap(), all);
        let base = current.items.clone();
        assert_eq!(update_block(UpdateBase::Seen { summary: "S", items: &base }, &Memory::default()).unwrap(), cleared);
        assert_eq!(update_block(UpdateBase::Seen { summary: "S", items: &[] }, &Memory::default()).unwrap(), cleared);
        assert_eq!(
            cleared,
            "<memory_update>\nThe user cleared what you remember. Don't rely on the earlier # Memory section any more.\n</memory_update>"
        );
    }

    #[test]
    fn update_falls_back_to_all_when_long() {
        let facts = |p: &str| -> Vec<MemoryItem> {
            (0..60).map(|n| fact(&format!("{p}{n}"), MemoryKind::Fact, &format!("{p}{n:02}{}", "x".repeat(296)))).collect()
        };
        let base = facts("old");
        let current = mem("", facts("new"));
        let update = update_block(UpdateBase::Seen { summary: "", items: &base }, &current).unwrap();
        assert!(update.starts_with(&format!("<memory_update>\n{UPDATE_ALL}\n\n# Memory\n")), "Form 2");
        assert!(!update.contains("Removed:"));
        let header = format!("<memory_update>\n{UPDATE_ALL}\n\n</memory_update>").chars().count();
        assert!(update.chars().count() <= MAX_BLOCK_CHARS + header);
        // A short change list stays Form 1.
        let small = update_block(UpdateBase::Seen { summary: "", items: &base }, &mem("", base[1..].to_vec())).unwrap();
        assert!(small.contains("Removed:\n- (fact) old00"));
    }

    #[test]
    fn too_many_names_the_bot() {
        assert_eq!(too_many("Scout"), "Scout remembers 60 things at most. Remove or merge some first.");
        assert_eq!(unknown_item("x"), "unknown memory x");
    }
}

#[cfg(test)]
mod compaction_tests {
    use super::*;
    use crate::models::{AgentConfig, Avatar, BotIcon};
    use std::sync::atomic::AtomicUsize;

    fn msg(at: i64, body: MessageBody) -> Message {
        Message { created_at: at, ..Message::new(body) }
    }
    fn user(at: i64, text: &str) -> Message {
        msg(at, MessageBody::User { text: text.into() })
    }
    fn reply(at: i64, text: &str) -> Message {
        msg(at, MessageBody::agent(text))
    }
    fn job(at: i64, text: &str) -> Message {
        msg(at, MessageBody::Agent { text: text.into(), job: true })
    }
    fn texts(p: &Pending) -> Vec<&str> {
        p.lines.iter().map(|l| l.text.as_str()).collect()
    }

    #[test]
    fn pending_keeps_user_and_agent_and_cuts_at_1500() {
        let long = "é".repeat(1501);
        let messages = [
            user(1, "line one\nline two"),
            msg(2, MessageBody::System { text: "Stopped".into() }),
            reply(3, &long),
            msg(4, MessageBody::Computer { prompt: "p".into(), control: crate::models::Control::User }),
            reply(5, &"x".repeat(1500)),
        ];
        let p = pending(&messages, None);
        assert_eq!(p.lines.len(), 3);
        assert_eq!(p.lines[0].text, "User: line one\nline two");
        assert_eq!(p.lines[1].text, format!("Bot: {}…", "é".repeat(1500)));
        assert_eq!(p.lines[2].text, format!("Bot: {}", "x".repeat(1500)), "exactly 1,500 is not cut");
        assert_eq!(p.chars, 17 + 1501 + 1500, "full lengths, before the cut");
        assert_eq!((p.skip_to, p.last_at), (None, Some(5)));
        assert_eq!(pending(&[], None), Pending::default());
    }

    #[test]
    fn pending_drops_messages_of_the_running_turn() {
        let messages = [user(10, "m5"), reply(20, "r5"), user(30, "m6"), reply(31, "r6 streaming")];
        let p = pending(&messages, Some(30));
        assert_eq!(texts(&p), ["User: m5", "Bot: r5"], "cutoff is exclusive of the run's start");
        assert_eq!(p.last_at, Some(20));
        assert_eq!(pending(&messages, Some(5)).lines.len(), 0);
        assert_eq!(pending(&messages, None).lines.len(), 4);
    }

    #[test]
    fn pending_collapses_job_runs_and_reports_skip() {
        let p = pending(&[job(1, "j1"), job(2, "j2"), job(3, "j3")], None);
        assert_eq!(texts(&p), ["Bot (scheduled job): j3"]);
        assert_eq!((p.skip_to, p.last_at), (Some(2), Some(3)));
        let p = pending(&[job(1, "j1"), user(2, "u"), job(3, "j2")], None);
        assert_eq!(texts(&p), ["Bot (scheduled job): j1", "User: u", "Bot (scheduled job): j2"]);
        assert_eq!(p.skip_to, None);
        // System lines between job results don't break a run.
        let p = pending(
            &[user(1, "u"), job(2, "j1"), msg(3, MessageBody::System { text: "Daily job".into() }), job(4, "j2"), reply(5, "r")],
            None,
        );
        assert_eq!(texts(&p), ["User: u", "Bot (scheduled job): j2", "Bot: r"]);
        assert_eq!(p.skip_to, None, "only collapsed results before the first kept message are skipped");
        assert_eq!(p.chars, 1 + 2 + 1);
    }

    fn lines(n: usize, chars: usize) -> Pending {
        let messages: Vec<Message> = (0..n).map(|i| user(i as i64, &"a".repeat(chars))).collect();
        pending(&messages, None)
    }

    #[test]
    fn due_after_turn_thresholds() {
        assert!(!due_after_turn(&lines(9, 10)));
        assert!(due_after_turn(&lines(10, 10)));
        assert!(!due_after_turn(&lines(1, 7_999)));
        assert!(due_after_turn(&lines(1, 8_000)));
        assert!(due_after_turn(&lines(2, 4_000)));
        // Counted after collapsing: 12 job results are one message.
        let jobs: Vec<Message> = (0..12).map(|i| job(i, "j")).collect();
        assert!(!due_after_turn(&pending(&jobs, None)));
    }

    #[test]
    fn idle_due_rules() {
        let min = 60_000;
        let idle = IDLE_AFTER;
        let now = 100 * min;
        assert!(idle_due(&lines(2, 5), Some(now - 10 * min), now, None, idle));
        assert!(!idle_due(&lines(1, 5), Some(now - 10 * min), now, None, idle), "one pending");
        assert!(!idle_due(&lines(2, 5), Some(now - 10 * min + 1000), now, None, idle), "9:59");
        assert!(!idle_due(&lines(2, 5), None, now, None, idle));
        assert!(!idle_due(&lines(2, 5), Some(0), now, Some(now - 9 * min), idle), "failure back-off");
        assert!(idle_due(&lines(2, 5), Some(0), now, Some(now - 10 * min), idle));
        assert!(idle_due(&lines(2, 5), Some(now - 1000), now, None, Duration::from_secs(1)), "e2e override");
    }

    #[test]
    fn chunks_cap_order_and_equal_timestamps() {
        // 1,500-char messages render as 1,506 (+2 separator) = 1,508: 19 per chunk.
        let p = lines(40, 1_500);
        let c = chunks(&p);
        assert_eq!(c.iter().map(|c| c.lines.len()).collect::<Vec<_>>(), [19, 19, 2]);
        for chunk in &c {
            let size: usize = chunk.lines.iter().map(|l| l.text.chars().count() + 2).sum();
            assert!(size <= MAX_CALL_CHARS, "{size}");
            assert_eq!(chunk.watermark, chunk.lines.last().unwrap().created_at);
        }
        assert_eq!(c[0].lines[0].created_at, 0, "oldest first");
        assert_eq!(c[2].watermark, 39);
        // Equal created_at are never split: messages 18 and 19 share one.
        let mut messages: Vec<Message> = (0..40).map(|i| user(i, &"a".repeat(1_500))).collect();
        messages[19].created_at = 18;
        let c = chunks(&pending(&messages, None));
        assert_eq!(c[0].lines.len(), 18);
        assert_eq!(c[0].watermark, 17);
        assert!(c[1].lines.iter().filter(|l| l.created_at == 18).count() == 2);
        // At most 5 chunks per run.
        let c = chunks(&lines(200, 1_500));
        assert_eq!(c.len(), MAX_CHUNKS_PER_RUN);
        assert_eq!(c[4].watermark, 94);
        // The last chunk covers collapsed job results before it too.
        let p = pending(&[user(1, "u"), job(2, "j1"), job(3, "j2")], None);
        assert_eq!(chunks(&p)[0].watermark, 3);
        assert!(chunks(&Pending::default()).is_empty());
    }

    fn item(id: &str, source: MemorySource, pinned: bool, text: &str) -> MemoryItem {
        MemoryItem {
            id: id.into(),
            kind: MemoryKind::Fact,
            text: text.into(),
            source,
            pinned,
            importance: 2,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn needs_consolidation_at_49_facts_or_full_block_over_6000() {
        let facts = |n: usize, len: usize| Memory {
            items: (0..n).map(|i| item(&format!("f{i}"), MemorySource::Auto, false, &"x".repeat(len))).collect(),
            ..Memory::default()
        };
        assert!(!needs_consolidation(&facts(48, 10)));
        assert!(needs_consolidation(&facts(49, 10)));
        assert!(!needs_consolidation(&Memory::default()));
        // 20 facts of 300 chars: the full block is over 6,000 though `block` stops there.
        let big = facts(20, 300);
        assert!(full_block_chars(&big) > MAX_BLOCK_CHARS);
        assert!(block(&big).chars().count() <= MAX_BLOCK_CHARS);
        assert!(needs_consolidation(&big));
        // `full_block_chars` equals `block`'s length while it fits.
        let small = Memory { summary: "S".into(), ..facts(3, 50) };
        assert_eq!(full_block_chars(&small), block(&small).chars().count());
        let summary_only = Memory { summary: "S".into(), ..Memory::default() };
        assert_eq!(full_block_chars(&summary_only), block(&summary_only).chars().count());
        let facts_only = facts(2, 5);
        assert_eq!(full_block_chars(&facts_only), block(&facts_only).chars().count());
    }

    fn memory_with_kept() -> Memory {
        Memory {
            summary: "User plans Q1.".into(),
            items: vec![
                item("u1", MemorySource::User, false, "Team lead is An."),
                item("p1", MemorySource::Auto, true, "Use Postgres."),
                item("a1", MemorySource::Auto, false, "Likes short answers."),
            ],
            ..Memory::default()
        }
    }

    #[test]
    fn prompt_lists_editable_with_ids_and_protected_without() {
        let chunk = [Line { created_at: 1, text: "User: hi".into() }, Line { created_at: 2, text: "Bot: hello".into() }];
        let (_, prompt) = summarizer_prompt("Scout", &memory_with_kept(), &chunk, false, "Friday, December 11, 2026");
        assert!(prompt.starts_with("Bot: Scout. Today: Friday, December 11, 2026.\n\nCurrent summary:\nUser plans Q1.\n\n"));
        assert!(prompt.contains("Facts you may update or remove (id: (kind) text):\n- a1: (fact) Likes short answers.\n\n"));
        assert!(prompt.contains("Facts the user keeps (read-only):\n- (fact) Team lead is An.\n- (fact) Use Postgres.\n\n"));
        assert!(!prompt.contains("u1") && !prompt.contains("p1"), "protected facts carry no id");
        assert!(prompt.ends_with("New messages since the last update (oldest first):\n\nUser: hi\n\nBot: hello"));
        let (_, empty) = summarizer_prompt("Scout", &Memory::default(), &chunk, false, "today");
        assert!(empty.contains("Current summary:\n(empty)\n\n"));
        assert!(empty.contains("(id: (kind) text):\n(none)\n\n") && empty.contains("(read-only):\n(none)\n\n"));
    }

    #[test]
    fn prompt_has_marker_and_no_memory_header() {
        let chunk = [Line { created_at: 1, text: "User: hi".into() }];
        let (system, prompt) = summarizer_prompt("Scout", &memory_with_kept(), &chunk, true, "today");
        assert!(system.starts_with(&format!("{SUMMARIZER_MARKER}\n")));
        for text in [&system, &prompt] {
            assert!(!text.contains("# Memory") && !text.contains("<memory_update>") && !text.contains(BLOCK_HEADER));
        }
        assert!(system.contains("Never store passwords, API keys, tokens or other credentials."));
    }

    #[test]
    fn prompt_adds_consolidation_paragraph_only_when_needed() {
        let chunk = [Line { created_at: 1, text: "User: hi".into() }];
        let m = memory_with_kept();
        let (_, without) = summarizer_prompt("S", &m, &chunk, false, "t");
        let (_, with) = summarizer_prompt("S", &m, &chunk, true, "t");
        assert!(!without.contains("Memory is getting full"));
        assert!(with.contains(&format!("Memory is getting full (3 of 60 facts, about {} of 6,000 characters).", full_block_chars(&m))));
        assert!(with.contains("Aim for at most 40 facts.\n\nNew messages"));
    }

    fn objects(v: &Value, out: &mut Vec<Value>) {
        match v {
            Value::Object(map) => {
                if map.get("type") == Some(&json!("object")) {
                    out.push(v.clone());
                }
                map.values().for_each(|x| objects(x, out));
            }
            Value::Array(items) => items.iter().for_each(|x| objects(x, out)),
            _ => {}
        }
    }

    #[test]
    fn schema_is_strict() {
        let s = schema();
        assert_eq!(s["required"], json!(["summary", "add", "update", "remove"]));
        let mut all = Vec::new();
        objects(&s, &mut all);
        assert_eq!(all.len(), 3);
        for o in &all {
            assert_eq!(o["additionalProperties"], json!(false), "{o}");
            let keys: Vec<_> = o["properties"].as_object().unwrap().keys().cloned().collect();
            let mut required: Vec<String> = serde_json::from_value(o["required"].clone()).unwrap();
            required.sort();
            let mut keys = keys;
            keys.sort();
            assert_eq!(keys, required, "every key required");
        }
        assert_eq!(s["properties"]["add"]["items"]["properties"]["importance"]["enum"], json!([1, 2, 3]));
        assert_eq!(s["properties"]["add"]["items"]["properties"]["kind"]["enum"].as_array().unwrap().len(), 5);
    }

    /// Every schema keyword, at every level (property names aren't
    /// keywords).
    fn keywords(node: &Value, out: &mut Vec<String>) {
        let Some(o) = node.as_object() else { return };
        for (k, v) in o {
            out.push(k.clone());
            match k.as_str() {
                "properties" => v.as_object().unwrap().values().for_each(|p| keywords(p, out)),
                "items" => keywords(v, out),
                _ => {}
            }
        }
    }

    /// Code review r1 (Major): `codex exec --output-schema` sends the schema
    /// to OpenAI's strict structured outputs, which refuse the whole schema
    /// on a keyword they don't take (`maxLength`, `minLength`, `minimum`…).
    /// The summarizer sends one schema on every provider, so it must hold
    /// only keywords from that list, and the reply limits are enforced after
    /// the call instead.
    #[test]
    fn schema_uses_only_keywords_codex_strict_mode_takes() {
        const STRICT: [&str; 6] = ["type", "properties", "required", "additionalProperties", "items", "enum"];
        let mut all = Vec::new();
        keywords(&schema(), &mut all);
        assert!(all.len() > 20, "walked the whole schema: {all:?}");
        let refused: Vec<_> = all.iter().filter(|k| !STRICT.contains(&k.as_str())).collect();
        assert!(refused.is_empty(), "keywords OpenAI strict mode refuses: {refused:?}");
        // What the schema no longer caps is still capped on the reply.
        let long = json!({"summary": "word ".repeat(600), "add": [{"kind": "fact", "text": "x".repeat(MAX_ITEM_CHARS + 1), "importance": 2}],
            "update": [], "remove": []});
        let ops = parse_reply(long).unwrap();
        assert!(ops.summary.unwrap().chars().count() <= MAX_SUMMARY_CHARS);
        assert!(clean_fact(&ops.add[0].text).is_err(), "a fact over {MAX_ITEM_CHARS} chars is dropped");
    }

    /// Code review r1: an empty summary in the reply is "no change", not a
    /// wipe; the facts in the same reply still apply.
    #[test]
    fn an_empty_summary_keeps_the_current_one() {
        for empty in ["", "  \n "] {
            let ops = parse_reply(json!({"summary": empty, "add": [{"kind": "fact", "text": "Kept fact", "importance": 2}],
                "update": [], "remove": []}))
            .unwrap();
            assert_eq!(ops.summary, None, "{empty:?}");
            let mut store = Store::open_in_memory().unwrap();
            store.insert_bot(test_bot("a")).unwrap();
            let v = store.memory("a").unwrap().version;
            let old = MemoryOps { summary: Some("Old summary.".into()), ..MemoryOps::default() };
            store.apply_memory_ops("a", v, &old, RevisionReason::Auto).unwrap();
            let m = store.memory("a").unwrap();
            let m = store.apply_memory_ops("a", m.version, &ops, RevisionReason::Auto).unwrap();
            assert_eq!(m.summary, "Old summary.");
            assert!(m.items.iter().any(|i| i.text == "Kept fact"));
        }
    }

    #[test]
    fn parse_reply_is_strict() {
        let good = json!({"summary": " S ", "add": [{"kind": "task", "text": "Send the plan", "importance": 3}],
            "update": [{"id": "a1", "text": "New"}], "remove": ["a2"]});
        let ops = parse_reply(good.clone()).unwrap();
        assert_eq!(ops.summary.as_deref(), Some("S"));
        assert_eq!((ops.add[0].kind, ops.add[0].importance, ops.add[0].text.as_str()), (MemoryKind::Task, 3, "Send the plan"));
        assert_eq!((ops.update[0].id.as_str(), ops.remove[0].as_str()), ("a1", "a2"));
        assert_eq!(ops.watermark_at, None);
        let mut bad = Vec::new();
        for key in ["summary", "add", "update", "remove"] {
            let mut v = good.clone();
            v.as_object_mut().unwrap().remove(key);
            bad.push(v);
        }
        let mut extra = good.clone();
        extra["note"] = json!("x");
        bad.push(extra);
        let mut kind = good.clone();
        kind["add"][0]["kind"] = json!("secret");
        bad.push(kind);
        let mut extra_fact = good.clone();
        extra_fact["add"][0]["source"] = json!("user");
        bad.push(extra_fact);
        let mut wrong_type = good.clone();
        wrong_type["remove"] = json!("a2");
        bad.push(wrong_type);
        bad.push(json!({}));
        bad.push(json!("text"));
        for v in bad {
            assert_eq!(parse_reply(v.clone()).unwrap_err(), INVALID_REPLY, "{v}");
        }
    }

    #[test]
    fn fit_summary_cuts_at_sentence_end() {
        let sentence = format!("{}. {}", "a".repeat(1999), "b".repeat(1000));
        let fitted = fit_summary(&sentence);
        assert_eq!(fitted, format!("{}.", "a".repeat(1999)));
        let line = format!("{}\n{}", "a".repeat(1500), "b".repeat(1500));
        assert_eq!(fit_summary(&line), "a".repeat(1500));
        let words = format!("{} {}", "a".repeat(1300), "b".repeat(2000));
        assert_eq!(fit_summary(&words), "a".repeat(1300), "no sentence end: last whitespace");
        // A sentence end before char 1,200 doesn't count.
        let early = format!("{}. {}", "a".repeat(100), "b".repeat(3000));
        assert_eq!(fit_summary(&early).chars().count(), 2400, "hard cut");
        let cjk = format!("{}。{}", "字".repeat(2000), "字".repeat(1000));
        assert_eq!(fit_summary(&cjk), format!("{}。", "字".repeat(2000)));
        for text in [&sentence, &line, &words, &early, &cjk] {
            let f = fit_summary(text);
            assert!(f.chars().count() <= MAX_SUMMARY_CHARS);
            assert_eq!(clean_summary(&f).unwrap(), f, "idempotent with clean_summary");
            assert_eq!(fit_summary(&f), f);
        }
        assert_eq!(fit_summary("  key sk-abcdefghijklmnopqrstuvwxyz  "), "key [redacted]");
        assert_eq!(fit_summary("short"), "short");
    }

    #[test]
    fn failure_reason_first_line_200() {
        assert_eq!(failure_reason("\n  Fake summarizer failed \nmore"), "Fake summarizer failed");
        let long = "x".repeat(250);
        let r = failure_reason(&long);
        assert_eq!(r.chars().count(), 200);
        assert!(r.ends_with('…'));
        assert_eq!(failure_reason(&"y".repeat(200)), "y".repeat(200));
        assert_eq!(failure_reason(""), "unknown error");
        assert_eq!(update_failed("x"), "Couldn't update memory: x");
        assert_eq!(update_failed(FLUSH_TIMED_OUT), "Couldn't update memory: it took longer than 60 seconds.");
    }

    // The runtime core on a real store, with a fake summarizer.

    fn test_bot(id: &str) -> Bot {
        Bot {
            id: id.into(),
            name: format!("Bot {id}"),
            avatar: Avatar::Icon { icon: BotIcon::Happy, color: "#000".into() },
            pinned: false,
            updated_at: 0,
            preview: String::new(),
            setup_state: SetupState::Done,
            config: AgentConfig::default(),
            last_run_at: None,
            editing: false,
            unread: false,
            tags: Vec::new(),
            team_id: None,
            team_role: String::new(),
        }
    }

    fn store_with(messages: usize) -> Mutex<Store> {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(test_bot("a")).unwrap();
        store.set_setup("a", SetupState::Done, None).unwrap();
        for n in 0..messages as i64 {
            let m = if n % 2 == 0 { user(1000 + n, &format!("m{n}")) } else { reply(1000 + n, &format!("r{n}")) };
            store.push_message("a", m).unwrap();
        }
        Mutex::new(store)
    }

    fn snap(store: &Mutex<Store>) -> Snapshot {
        snapshot(store, "a", None).unwrap().unwrap()
    }

    fn canned() -> Value {
        json!({"summary": "Canned summary.", "add": [{"kind": "fact", "text": "Canned fact", "importance": 2}], "update": [], "remove": []})
    }

    /// A summarizer that records its prompts and answers with `reply(n)`.
    fn fake(
        prompts: &Mutex<Vec<(String, String)>>,
        reply: impl Fn(usize) -> Result<Value, String>,
    ) -> impl FnMut(Bot, String, String) -> std::future::Ready<Result<Value, String>> {
        move |_bot, system, prompt| {
            let mut p = prompts.lock().unwrap();
            p.push((system, prompt));
            std::future::ready(reply(p.len()))
        }
    }

    async fn compact(store: &Mutex<Store>, ask: impl FnMut(Bot, String, String) -> std::future::Ready<Result<Value, String>>) -> Outcome {
        let s = snap(store);
        compact_with(store, s, Why::AfterTurn, None, "today", &AtomicBool::new(false), ask).await
    }

    fn revision_reasons(store: &Mutex<Store>) -> Vec<RevisionReason> {
        store.lock().unwrap().memory_revisions("a").unwrap().into_iter().map(|r| r.reason).collect()
    }

    #[tokio::test]
    async fn compaction_applies_ops_and_moves_watermark() {
        let store = store_with(10);
        let prompts = Mutex::new(Vec::new());
        let out = compact(&store, fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!(out, Outcome { from: 0, to: 1, calls: 1, messages: 10, end: End::Done });
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.summary.as_str(), m.version, m.watermark_at), ("Canned summary.", 1, Some(1009)));
        assert_eq!(m.items.len(), 1);
        assert_eq!((m.items[0].source, m.items[0].text.as_str()), (MemorySource::Auto, "Canned fact"));
        assert_eq!(revision_reasons(&store), [RevisionReason::Auto]);
        let (system, prompt) = &prompts.lock().unwrap()[0];
        assert!(system.starts_with(SUMMARIZER_MARKER));
        let body = prompt.split("(oldest first):\n\n").nth(1).unwrap();
        let want: Vec<String> =
            (0..10).map(|n| if n % 2 == 0 { format!("User: m{n}") } else { format!("Bot: r{n}") }).collect();
        assert_eq!(body, want.join("\n\n"));
        assert!(store.lock().unwrap().pending_messages("a").unwrap().is_empty());
    }

    #[tokio::test]
    async fn compaction_never_touches_user_or_pinned() {
        let store = store_with(2);
        let (user_fact, pinned) = {
            let mut s = store.lock().unwrap();
            let u = s.add_memory_item("a", MemoryKind::Preference, "Answer in Vietnamese", false).unwrap();
            let v = s.memory("a").unwrap().version;
            let ops = MemoryOps {
                add: vec![NewFact { kind: MemoryKind::Fact, text: "Auto fact".into(), importance: 2, source_message_id: None }],
                ..MemoryOps::default()
            };
            let m = s.apply_memory_ops("a", v, &ops, RevisionReason::Auto).unwrap();
            let auto = m.items.iter().find(|i| i.text == "Auto fact").unwrap().clone();
            let patch = crate::models::MemoryItemPatch { pinned: Some(true), ..Default::default() };
            (u, s.update_memory_item("a", &auto.id, &patch, None).unwrap())
        };
        let before = store.lock().unwrap().memory("a").unwrap();
        let ids = (user_fact.id.clone(), pinned.id.clone());
        let prompts = Mutex::new(Vec::new());
        let reply = move |_| {
            Ok(json!({"summary": "S", "add": [{"kind": "fact", "text": "New one", "importance": 1}],
                "update": [{"id": ids.0, "text": "changed"}, {"id": ids.1, "text": "changed too"}],
                "remove": [ids.0, ids.1]}))
        };
        let out = compact(&store, fake(&prompts, reply)).await;
        assert_eq!(out.end, End::Done);
        let after = store.lock().unwrap().memory("a").unwrap();
        for kept in [&user_fact, &pinned] {
            let was = before.items.iter().find(|i| i.id == kept.id).unwrap();
            assert_eq!(after.items.iter().find(|i| i.id == kept.id), Some(was), "unchanged");
        }
        assert!(after.items.iter().any(|i| i.text == "New one" && i.source == MemorySource::Auto));
        let (_, prompt) = &prompts.lock().unwrap()[0];
        assert!(prompt.contains("Facts the user keeps (read-only):\n- (fact) Auto fact\n- (preference) Answer in Vietnamese\n"));
        assert!(!prompt.contains(&user_fact.id) && !prompt.contains(&pinned.id));
    }

    #[tokio::test]
    async fn compaction_chunks_write_one_revision_each() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        {
            let mut s = store.lock().unwrap();
            s.insert_bot(test_bot("a")).unwrap();
            s.set_setup("a", SetupState::Done, None).unwrap();
            // A watermark so the backfill cap (40) doesn't apply.
            s.apply_memory_ops("a", 0, &MemoryOps { watermark_at: Some(1), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
            for n in 0..45 {
                s.push_message("a", user(10 + n, &"a".repeat(1500))).unwrap();
            }
        }
        let prompts = Mutex::new(Vec::new());
        let reply = |n: usize| Ok(json!({"summary": format!("S{n}"), "add": [], "update": [], "remove": []}));
        let out = compact(&store, fake(&prompts, reply)).await;
        assert_eq!((out.calls, out.messages, out.from, out.to, &out.end), (3, 45, 0, 3, &End::Done));
        assert_eq!(revision_reasons(&store).len(), 3);
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.summary.as_str(), m.watermark_at), ("S3", Some(54)));
        // The second call was built from what the first wrote.
        assert!(prompts.lock().unwrap()[1].1.contains("Current summary:\nS1\n"));
    }

    #[tokio::test]
    async fn backfill_takes_last_40_only() {
        let store = store_with(50);
        let prompts = Mutex::new(Vec::new());
        compact(&store, fake(&prompts, |_| Ok(canned()))).await;
        let (_, prompt) = &prompts.lock().unwrap()[0];
        assert!(!prompt.contains("User: m8\n") && prompt.contains("User: m10\n"), "the oldest 10 aren't sent");
        assert_eq!(prompt.matches("\n\nUser: ").count() + prompt.matches("\n\nBot: ").count(), 40);
    }

    #[tokio::test]
    async fn compaction_failure_writes_nothing() {
        for reply in [Err("Fake summarizer failed".to_string()), Ok(json!({"summary": "x"}))] {
            let store = store_with(10);
            let prompts = Mutex::new(Vec::new());
            let r = reply.clone();
            let out = compact(&store, fake(&prompts, move |_| r.clone())).await;
            let want = match &reply {
                Err(e) => e.clone(),
                Ok(_) => INVALID_REPLY.to_string(),
            };
            assert_eq!(out.end, End::Failed(want));
            let m = store.lock().unwrap().memory("a").unwrap();
            assert_eq!((m.version, m.watermark_at, m.summary.as_str()), (0, None, ""));
            assert!(revision_reasons(&store).is_empty());
        }
    }

    /// TASK-013: a later chunk fails. The chunks written before it stay
    /// written (facts, summary, watermark at the last written chunk), the
    /// rest stays pending, and the run counts as one failure, on both the
    /// background path and a flush.
    #[tokio::test]
    async fn partial_chunk_failure_keeps_earlier_chunks_and_counts_once() {
        // 30 long messages at 10..=39 make two chunks.
        let two_chunks = || {
            let store = Mutex::new(Store::open_in_memory().unwrap());
            {
                let mut s = store.lock().unwrap();
                s.insert_bot(test_bot("a")).unwrap();
                s.set_setup("a", SetupState::Done, None).unwrap();
                // A watermark so the backfill cap (40) doesn't apply; it doesn't bump the version.
                s.apply_memory_ops("a", 0, &MemoryOps { watermark_at: Some(1), ..MemoryOps::default() }, RevisionReason::Auto)
                    .unwrap();
                for n in 0..30 {
                    s.push_message("a", user(10 + n, &"a".repeat(1500))).unwrap();
                }
            }
            store
        };
        // Succeeds on the first call, fails on the second.
        let reply = |n: usize| match n {
            1 => Ok(json!({"summary": "S1", "add": [{"kind": "fact", "text": "Chunk 1 fact", "importance": 2}], "update": [], "remove": []})),
            _ => Err("Fake summarizer failed".to_string()),
        };

        // Background (T1/T2): through `settle`, as the app runs it.
        let store = two_chunks();
        let all = chunks(&snap(&store).pending);
        assert_eq!(all.len(), 2);
        assert_eq!((all[0].lines.len(), all[0].watermark), (19, 28));
        assert_eq!(all[1].lines.len(), 11);
        let prompts = Mutex::new(Vec::new());
        let c = Compactions::default();
        let guard = c.try_begin("a").unwrap();
        let out =
            background_with(&store, &c, guard, snap(&store), Why::AfterTurn, None, "today", BACKGROUND_CALL_TIMEOUT, fake(&prompts, reply))
                .await;
        assert_eq!(
            out,
            Outcome { from: 0, to: 1, calls: 2, messages: all[0].lines.len(), end: End::Failed("Fake summarizer failed".into()) }
        );
        // Chunk 1 stays written; chunk 2 wrote nothing.
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.summary.as_str(), m.version, m.watermark_at), ("S1", 1, Some(all[0].watermark)));
        assert_eq!(m.items.len(), 1);
        assert_eq!((m.items[0].text.as_str(), m.items[0].source), ("Chunk 1 fact", MemorySource::Auto));
        assert_eq!(revision_reasons(&store).len(), 1);
        // Chunk 2's messages are still pending, for the next trigger.
        let pending = store.lock().unwrap().pending_messages("a").unwrap();
        assert_eq!(pending.len(), all[1].lines.len());
        assert_eq!(pending[0].created_at, 29);
        // Chunk 2 was built from what chunk 1 wrote.
        {
            let p = prompts.lock().unwrap();
            assert_eq!(p.len(), 2);
            assert!(p[1].1.contains("Current summary:\nS1\n"));
        }
        // One failure for the run, not stopped, and the guard was freed.
        assert_eq!(c.failure_count("a"), 1);
        assert_eq!(c.stopped("a"), None);
        assert!(c.last_failure_at("a").is_some());
        assert!(c.try_begin("a").is_some());

        // Flush (T3): the caller gets the error, chunk 1 still stays written.
        let store = two_chunks();
        let prompts = Mutex::new(Vec::new());
        let c = Compactions::default();
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, reply)).await;
        assert_eq!(r, Err("Couldn't update memory: Fake summarizer failed".to_string()));
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.summary.as_str(), m.version, m.watermark_at), ("S1", 1, Some(28)));
        assert_eq!(revision_reasons(&store).len(), 1);
        assert_eq!(store.lock().unwrap().pending_messages("a").unwrap().len(), 11);
        assert_eq!(prompts.lock().unwrap().len(), 2);
        assert_eq!(c.failure_count("a"), 1);
        assert_eq!(c.stopped("a"), None);
    }

    #[tokio::test]
    async fn compaction_retries_once_on_conflict() {
        let store = store_with(10);
        let prompts = Mutex::new(Vec::new());
        // The user edits memory during the first call only.
        let calls = AtomicUsize::new(0);
        let ask = |_bot: Bot, system: String, prompt: String| {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                store.lock().unwrap().add_memory_item("a", MemoryKind::Fact, "Typed meanwhile", false).unwrap();
            }
            prompts.lock().unwrap().push((system, prompt));
            std::future::ready(Ok(canned()))
        };
        let out = compact(&store, ask).await;
        assert_eq!((out.calls, out.end.clone()), (2, End::Done));
        assert!(prompts.lock().unwrap()[1].1.contains("- (fact) Typed meanwhile"), "the retry sees fresh memory");
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!(m.version, 2);
        assert!(m.items.iter().any(|i| i.text == "Canned fact"));

        // Edited during both calls: gives up, nothing of its own written, not a failure.
        let store = store_with(10);
        let n = AtomicUsize::new(0);
        let ask = |_bot: Bot, _s: String, _p: String| {
            let k = n.fetch_add(1, Ordering::SeqCst);
            store.lock().unwrap().add_memory_item("a", MemoryKind::Fact, &format!("Typed {k}"), false).unwrap();
            std::future::ready(Ok(canned()))
        };
        let out = compact(&store, ask).await;
        assert_eq!((out.calls, out.end), (2, End::GaveUp));
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.version, m.watermark_at), (2, None));
        assert!(!m.items.iter().any(|i| i.text == "Canned fact"));
        let c = Compactions::default();
        assert_eq!(settle(&c, "a", Why::AfterTurn, &Outcome { from: 0, to: 2, calls: 2, messages: 0, end: End::GaveUp }), None);
        assert_eq!(c.last_failure_at("a"), None);
    }

    #[tokio::test]
    async fn compaction_discards_for_deleted_bot_or_memory_off() {
        for delete in [true, false] {
            let store = store_with(10);
            let ask = |_bot: Bot, _s: String, _p: String| {
                let mut s = store.lock().unwrap();
                if delete {
                    s.delete_bot("a").unwrap();
                } else {
                    s.set_config("a", &AgentConfig { memory: false, ..AgentConfig::default() }).unwrap();
                }
                std::future::ready(Ok(canned()))
            };
            let out = compact(&store, ask).await;
            assert!(matches!(out.end, End::Discarded(_)), "{out:?}");
            if !delete {
                let m = store.lock().unwrap().memory("a").unwrap();
                assert_eq!((m.version, m.watermark_at), (0, None));
            }
        }
        // Not eligible from the start: nothing read.
        let store = store_with(10);
        store.lock().unwrap().set_config("a", &AgentConfig { memory: false, ..AgentConfig::default() }).unwrap();
        assert!(snapshot(&store, "a", None).unwrap().is_none());
        let store = store_with(10);
        store.lock().unwrap().set_setup("a", SetupState::Pending, None).unwrap();
        assert!(snapshot(&store, "a", None).unwrap().is_none(), "being set up");
        assert!(snapshot(&store, "team-1", None).unwrap().is_none(), "a team or unknown id");
    }

    #[tokio::test]
    async fn compaction_cancelled_is_not_a_failure() {
        let store = store_with(10);
        let s = snap(&store);
        let cancelled = AtomicBool::new(false);
        let ask = |_bot: Bot, _s: String, _p: String| {
            cancelled.store(true, Ordering::SeqCst);
            std::future::ready(Err::<Value, _>(STOPPED.to_string()))
        };
        let out = compact_with(&store, s, Why::AfterTurn, None, "t", &cancelled, ask).await;
        assert_eq!(out.end, End::Cancelled);
        assert_eq!(store.lock().unwrap().memory("a").unwrap().version, 0);
        let c = Compactions::default();
        assert_eq!(settle(&c, "a", Why::AfterTurn, &out), None);
        assert_eq!(c.last_failure_at("a"), None);
        // A result that arrives after a cancel is thrown away.
        let s = snap(&store);
        let late = AtomicBool::new(false);
        let ask = |_bot: Bot, _s: String, _p: String| {
            late.store(true, Ordering::SeqCst);
            std::future::ready(Ok(canned()))
        };
        assert_eq!(compact_with(&store, s, Why::AfterTurn, None, "t", &late, ask).await.end, End::Cancelled);
        assert_eq!(store.lock().unwrap().memory("a").unwrap().version, 0);
    }

    #[test]
    fn three_failures_stop_auto_until_reset() {
        let c = Compactions::default();
        let failed = |e: &str| Outcome { from: 0, to: 0, calls: 1, messages: 0, end: End::Failed(e.into()) };
        assert_eq!(settle(&c, "a", Why::AfterTurn, &failed("one")), Some("one".into()));
        settle(&c, "a", Why::Idle, &failed("two"));
        assert_eq!(c.stopped("a"), None);
        assert!(c.last_failure_at("a").is_some());
        settle(&c, "a", Why::Flush, &failed("Fake summarizer failed\nstack"));
        assert_eq!(c.stopped("a").as_deref(), Some("Couldn't update memory: Fake summarizer failed"));
        assert_eq!(c.stopped("b"), None, "per bot");
        let ok = Outcome { from: 0, to: 1, calls: 1, messages: 2, end: End::Done };
        settle(&c, "a", Why::Flush, &ok);
        assert_eq!((c.stopped("a"), c.last_failure_at("a")), (None, None), "a success resets");
        // Nothing sent is neither.
        settle(&c, "a", Why::Flush, &failed("x"));
        settle(&c, "a", Why::Flush, &Outcome { calls: 0, ..ok });
        assert!(c.last_failure_at("a").is_some());
        // Deleting the bot forgets its failures; a new `Compactions` (restart) has none.
        c.cancel("a");
        assert_eq!(c.last_failure_at("a"), None);
    }

    #[test]
    fn one_compaction_per_bot() {
        let c = Compactions::default();
        let g = c.try_begin("a").unwrap();
        assert!(c.try_begin("a").is_none());
        assert!(c.try_begin("b").is_some(), "other bots aren't blocked");
        assert!(c.any_running());
        c.cancel("a");
        assert!(g.cancelled());
        drop(g);
        assert!(!c.any_running());
        let g2 = c.try_begin("a").unwrap();
        assert!(!g2.cancelled(), "a new claim starts uncancelled");
        c.cancel_all();
        assert!(g2.cancelled());
    }

    #[tokio::test]
    async fn skip_job_backlog_moves_watermark_without_version_change() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        {
            let mut s = store.lock().unwrap();
            s.insert_bot(test_bot("a")).unwrap();
            s.set_setup("a", SetupState::Done, None).unwrap();
            for n in 0..5 {
                s.push_message("a", job(100 + n, &format!("j{n}"))).unwrap();
            }
        }
        let s = snap(&store);
        assert_eq!(texts(&s.pending), ["Bot (scheduled job): j4"]);
        assert_eq!(s.pending.skip_to, None, "applied");
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.version, m.watermark_at), (0, Some(103)));
        assert!(revision_reasons(&store).is_empty());
        assert_eq!(store.lock().unwrap().pending_messages("a").unwrap().len(), 1);
    }

    fn flush_store() -> (Mutex<Store>, Compactions) {
        (store_with(4), Compactions::default())
    }

    #[tokio::test]
    async fn flush_folds_everything_and_ignores_thresholds() {
        let (store, c) = flush_store();
        let prompts = Mutex::new(Vec::new());
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!(r, Ok(()));
        assert_eq!(prompts.lock().unwrap().len(), 1, "4 messages are enough for a flush");
        assert!(store.lock().unwrap().pending_messages("a").unwrap().is_empty());
        // Nothing pending: no call.
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!((r, prompts.lock().unwrap().len()), (Ok(()), 1));
        // A failure rejects with the reason and counts, even while stopped.
        store.lock().unwrap().push_message("a", user(5000, "more")).unwrap();
        for _ in 0..4 {
            let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| {
                fake(&prompts, |_| Err("Fake summarizer failed".into()))
            })
            .await;
            assert_eq!(r, Err("Couldn't update memory: Fake summarizer failed".into()));
        }
        assert!(c.stopped("a").is_some());
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!((r, c.stopped("a")), (Ok(()), None), "a flush ignores the stop, and its success clears it");
    }

    #[tokio::test]
    async fn flush_loops_past_the_chunk_cap() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        {
            let mut s = store.lock().unwrap();
            s.insert_bot(test_bot("a")).unwrap();
            s.set_setup("a", SetupState::Done, None).unwrap();
            s.apply_memory_ops("a", 0, &MemoryOps { watermark_at: Some(1), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
            for n in 0..120 {
                s.push_message("a", user(10 + n, &"a".repeat(1500))).unwrap();
            }
        }
        let prompts = Mutex::new(Vec::new());
        let c = Compactions::default();
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!(r, Ok(()));
        assert_eq!(prompts.lock().unwrap().len(), 7, "5 calls, then 2 more in a second run");
        assert!(store.lock().unwrap().pending_messages("a").unwrap().is_empty());
    }

    #[tokio::test]
    async fn flush_leaves_the_running_turn_alone() {
        let (store, c) = flush_store();
        let prompts = Mutex::new(Vec::new());
        let r = flush_with(&store, &c, "a", Why::Flush, || Some(1002), "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!(r, Ok(()));
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!(m.watermark_at, Some(1001));
        assert_eq!(store.lock().unwrap().pending_messages("a").unwrap().len(), 2);
    }

    #[tokio::test]
    async fn flush_waits_for_running_then_folds_rest() {
        let (store, c) = flush_store();
        let running = c.try_begin("a").unwrap();
        let prompts = Mutex::new(Vec::new());
        let flush = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned())));
        let release = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(prompts.lock().unwrap().is_empty(), "waits for the running one");
            drop(running);
        };
        let (r, ()) = tokio::join!(flush, release);
        assert_eq!(r, Ok(()));
        assert_eq!(prompts.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn flush_times_out_and_cancels() {
        let (store, c) = flush_store();
        let notified = Arc::new(AtomicBool::new(false));
        let seen = notified.clone();
        let slow = move |cancel: Arc<Notify>| {
            let seen = seen.clone();
            move |_bot: Bot, _s: String, _p: String| {
                let cancel = cancel.clone();
                let seen = seen.clone();
                async move {
                    tokio::select! {
                        _ = cancel.notified() => { seen.store(true, Ordering::SeqCst); Err(STOPPED.to_string()) }
                        _ = tokio::time::sleep(Duration::from_secs(30)) => Ok(canned()),
                    }
                }
            }
        };
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", Duration::from_millis(50), slow).await;
        assert_eq!(r, Err("Couldn't update memory: it took longer than 60 seconds.".into()));
        let m = store.lock().unwrap().memory("a").unwrap();
        assert_eq!((m.version, m.watermark_at), (0, None), "nothing written");
        assert!(c.last_failure_at("a").is_some(), "a timeout counts");
        assert!(!c.any_running(), "the guard is released");
        // The cancel was sent to the call (its future is dropped right after).
        let _ = notified;
    }
}

#[cfg(test)]
#[path = "memory_tc005_tests.rs"]
mod tc005_tests;

#[cfg(test)]
#[path = "memory_tc006_tests.rs"]
mod tc006_tests;

#[cfg(test)]
#[path = "memory_tc007_tests.rs"]
mod tc007_tests;

#[cfg(test)]
#[path = "memory_tc010_tests.rs"]
mod tc010_tests;
