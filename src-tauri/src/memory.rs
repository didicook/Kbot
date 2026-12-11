//! Per-bot memory rules (TASK-003, PRD Part B): limits, error texts, secret
//! redaction, fact order and the `# Memory` block. Pure functions, no I/O;
//! `Store` applies them and `src/lib/memory.ts` mirrors them for the browser
//! mock. All lengths are Unicode code points (`chars()`), the same as
//! SQLite's `length()` on text and `[...text].length` in TS.

use std::cmp::Reverse;
use std::sync::LazyLock;

use regex::Regex;

use crate::models::{Memory, MemoryItem, MemorySource};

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

/// `forget_memory` keeps one undo snapshot (reason `clear`) of what it
/// forgot, so TASK-006 can offer Undo. Set to `false` to make Forget
/// irreversible: it then also deletes the bot's revisions (plan risk R-5).
pub const FORGET_KEEPS_UNDO: bool = true;

pub const ITEM_LENGTH: &str = "A memory can be 1–300 characters.";
pub const PIN_LIMIT: &str = "You can pin up to 20 memories.";
pub const SUMMARY_LENGTH: &str = "The summary can be up to 2,400 characters.";
/// An `expected_version` that is no longer current. Same text in TS.
pub const MEMORY_CHANGED: &str = "Memory changed while you were editing. Your edit was not saved.";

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
static LABELED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(password|passwd|pwd|api[ _-]?key)(\s*[:=]\s*)\S+").unwrap());

/// R10: replaces credentials with `[redacted]`. A labeled secret
/// (`password: x`) keeps its label.
pub fn redact(text: &str) -> String {
    let text = PEM.replace_all(text, REDACTED);
    let text = API_KEY.replace_all(&text, REDACTED);
    let text = AWS_KEY.replace_all(&text, REDACTED);
    let text = GITHUB_TOKEN.replace_all(&text, REDACTED);
    LABELED.replace_all(&text, "${1}${2}[redacted]").into_owned()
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
            ("My password: hunter2!", "My password: [redacted]"),
            ("PASSWD=abc def", "PASSWD=[redacted] def"),
            ("pwd = s3cret", "pwd = [redacted]"),
            ("api key: k1 api_key=k2 api-key:k3 ApiKey=k4", "api key: [redacted] api_key=[redacted] api-key:[redacted] ApiKey=[redacted]"),
            (
                "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----\nafter",
                "before\n[redacted]\nafter",
            ),
            ("x -----BEGIN OPENSSH PRIVATE KEY-----\nabc\nno end", "x [redacted]"),
        ];
        for (input, want) in cases {
            assert_eq!(redact(input), want, "{input}");
        }
        for same in ["uses sk-learn for models", "the password reset flow", "AKIA alone", "sk-short", "task-1234567890abcdefghij", "password:"] {
            assert_eq!(redact(same), same);
        }
        assert_eq!(redact("password: [redacted]"), "password: [redacted]");
        // Redaction counts toward the limit.
        let near = format!("{} password: x", "a".repeat(285));
        assert_eq!(near.chars().count(), 297);
        assert_eq!(clean_fact(&near).unwrap_err(), ITEM_LENGTH);
        assert_eq!(clean_fact("my  password:\nhunter2").unwrap(), "my password: [redacted]");
        assert_eq!(clean_summary("Key: sk-abcdefghijklmnopqrstuvwxyz\nok").unwrap(), "Key: [redacted]\nok");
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
