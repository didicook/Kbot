//! TASK-006: `/remember` (`remember_with`) and Clear History with "Also
//! forget" while a compaction is in flight. Real in-memory `Store`, fake
//! summarizer.

use super::*;
use crate::models::{AgentConfig, Avatar, BotIcon};

fn test_bot(id: &str, memory: bool) -> Bot {
    Bot {
        id: id.into(),
        name: format!("Bot {id}"),
        avatar: Avatar::Icon { icon: BotIcon::Happy, color: "#000".into() },
        pinned: false,
        updated_at: 0,
        preview: String::new(),
        setup_state: SetupState::Done,
        config: AgentConfig { memory, ..AgentConfig::default() },
        last_run_at: None,
        editing: false,
        unread: false,
        tags: Vec::new(),
        team_id: None,
        team_role: String::new(),
    }
}

fn store_with(bots: &[(&str, bool)]) -> Store {
    let mut store = Store::open_in_memory().unwrap();
    for (id, memory) in bots {
        store.insert_bot(test_bot(id, *memory)).unwrap();
        store.set_setup(id, SetupState::Done, None).unwrap();
    }
    store
}

#[test]
fn remember_rules() {
    let mut store = store_with(&[("a", true), ("off", false)]);
    let item = remember_with(&mut store, "a", "  My manager is Lan,\n report   every Friday ").unwrap();
    assert_eq!(item.text, "My manager is Lan, report every Friday", "whitespace collapsed");
    assert_eq!((item.kind, item.source, item.pinned, item.importance), (MemoryKind::Fact, MemorySource::User, false, 2));
    assert_eq!(remembered(&item.text), "Remembered: My manager is Lan, report every Friday");
    let m = store.memory("a").unwrap();
    assert_eq!(m.items, vec![item]);
    assert!(m.can_undo, "a `user` revision was saved");
    assert_eq!(store.memory_revisions("a").unwrap()[0].reason, RevisionReason::User);

    // Memory off (saved config).
    assert_eq!(remember_with(&mut store, "off", "x").unwrap_err(), "Bot off has memory turned off. Turn it on in Edit › Memory.");
    assert_eq!(memory_off("Memo"), "Memo has memory turned off. Turn it on in Edit › Memory.");
    assert!(store.memory("off").unwrap().items.is_empty());
    // Unknown id.
    assert_eq!(remember_with(&mut store, "missing", "x").unwrap_err(), "unknown bot missing");

    // Lengths: 300 ok, 301 and blank refused.
    assert_eq!(remember_with(&mut store, "a", &"é".repeat(300)).unwrap().text.chars().count(), 300);
    assert_eq!(remember_with(&mut store, "a", &"x".repeat(301)).unwrap_err(), ITEM_LENGTH);
    assert_eq!(remember_with(&mut store, "a", "   \n ").unwrap_err(), ITEM_LENGTH);

    // Secrets: stored and returned redacted, so the note shows the stored text.
    let secret = remember_with(&mut store, "a", "my password: hunter2 for the wiki").unwrap();
    assert_eq!(secret.text, "my password: [redacted] for the wiki");
    assert_eq!(remembered(&secret.text), "Remembered: my password: [redacted] for the wiki");

    // 60 reached.
    let have = store.memory("a").unwrap().items.len();
    for k in have..MAX_ACTIVE {
        remember_with(&mut store, "a", &format!("F{k}")).unwrap();
    }
    assert_eq!(remember_with(&mut store, "a", "one more").unwrap_err(), too_many("Bot a"));
    assert_eq!(store.memory("a").unwrap().items.len(), MAX_ACTIVE);
}

/// Plan B.8.1 / R-3: Clear History with "Also forget" (clear, then forget)
/// while an after-turn compaction is waiting on the summarizer. The stale
/// write is refused on version, the re-run finds nothing pending, and the
/// memory stays empty.
#[tokio::test]
async fn clear_then_forget_while_a_compaction_runs_ends_empty() {
    let store = Mutex::new(store_with(&[("a", true)]));
    {
        let mut s = store.lock().unwrap();
        s.add_memory_item("a", MemoryKind::Fact, "Kept so far", false).unwrap();
        for k in 0..12 {
            let body = if k % 2 == 0 { MessageBody::User { text: format!("m{k}") } } else { MessageBody::agent(format!("r{k}")) };
            s.push_message("a", Message { created_at: 100 + k, ..Message::new(body) }).unwrap();
        }
    }
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let ask = |_b: Bot, _s: String, _p: String| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            // While the summarizer "runs": the user clears the chat and forgets.
            let mut s = store.lock().unwrap();
            s.clear_messages("a").unwrap();
            s.forget_memory("a").unwrap();
        }
        std::future::ready(Ok::<Value, String>(
            json!({"summary": "Learned from the cleared chat", "add": [{"kind": "fact", "text": "Stale fact", "importance": 2}], "update": [], "remove": []}),
        ))
    };
    let c = Compactions::default();
    let guard = c.try_begin("a").unwrap();
    let snap = snapshot(&store, "a", None).unwrap().unwrap();
    assert_eq!(snap.pending.lines.len(), 12);
    let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, ask).await;
    drop(guard);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the re-run had nothing pending, so no second call");
    assert_eq!(out.end, End::Done);
    let s = store.lock().unwrap();
    let m = s.memory("a").unwrap();
    assert_eq!((m.summary.as_str(), m.items.len(), m.can_undo), ("", 0, false), "memory stays empty");
    assert!(s.memory_revisions("a").unwrap().is_empty(), "no revision either");
    assert!(s.pending_messages("a").unwrap().is_empty());
}
