//! TASK-007 (session rotation) unit tests: the pure rules (`rotation_due`,
//! `recent_conversation`, `with_recent`, `context_after_turn`, the note) and
//! the Tauri-free rotation core (`rotation_check`, `rotate_with` driven with
//! the real `flush_with` on an in-memory `Store` and a fake summarizer), and
//! TASK-012's pending rotation (`commit_rotation` on the new session's Init).

use super::*;
use crate::models::{AgentConfig, Avatar, BotIcon, Control, PermissionStatus};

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

fn store_of(ids: &[&str]) -> Mutex<Store> {
    let mut store = Store::open_in_memory().unwrap();
    for id in ids {
        store.insert_bot(test_bot(id)).unwrap();
        store.set_setup(id, SetupState::Done, None).unwrap();
    }
    Mutex::new(store)
}

fn push(store: &Mutex<Store>, bot_id: &str, messages: Vec<Message>) {
    let mut s = store.lock().unwrap();
    for m in messages {
        s.push_message(bot_id, m).unwrap();
    }
}

fn revisions(store: &Mutex<Store>, bot_id: &str) -> Vec<RevisionReason> {
    store.lock().unwrap().memory_revisions(bot_id).unwrap().into_iter().map(|r| r.reason).collect()
}

fn canned() -> Value {
    json!({"summary": "Rotated summary.", "add": [{"kind": "preference", "text": "Short answers", "importance": 2}], "update": [], "remove": []})
}

/// A summarizer that counts its calls and answers with `answer`.
fn fake<'a>(
    calls: &'a AtomicU64,
    answer: impl Fn() -> Result<Value, String> + 'a,
) -> impl FnMut(Bot, String, String) -> std::future::Ready<Result<Value, String>> + 'a {
    move |_bot, _system, _prompt| {
        calls.fetch_add(1, Ordering::SeqCst);
        std::future::ready(answer())
    }
}

/// A bot "a" with a Claude session at `tokens` and a Codex session kept aside.
fn long_session(store: &Mutex<Store>, tokens: i64) {
    let s = store.lock().unwrap();
    s.set_session_id("a", Provider::Claude, Some("old-claude")).unwrap();
    s.set_session_id("a", Provider::Codex, Some("old-codex")).unwrap();
    s.set_context("a", Provider::Claude, tokens).unwrap();
}

// Pure rules.

#[test]
fn rotation_due_rules() {
    let c = Provider::Claude;
    let at = |tokens: i64| (tokens, Some(Provider::Claude));
    // (threshold, memory_on, has_session, stored, provider, paused) → due
    type Row = (u32, bool, bool, (i64, Option<Provider>), Provider, bool, bool);
    let rows: [Row; 14] = [
        (100_000, true, true, at(110_000), c, false, true),
        (0, true, true, at(200_000), c, false, false),                              // Off
        (100_000, false, true, at(200_000), c, false, false),                       // memory off
        (100_000, true, false, at(200_000), c, false, false),                       // no session
        (100_000, true, true, at(200_000), c, true, false),                         // paused after 3 failures
        (100_000, true, true, (200_000, Some(Provider::Codex)), c, false, false),   // other provider's count
        (100_000, true, true, (200_000, None), c, false, false),                    // unknown provider
        (100_000, true, true, at(200_000), Provider::Codex, false, false),          // runs on Codex now
        (100_000, true, true, at(99_999), c, false, false),
        (100_000, true, true, at(100_000), c, false, true),                         // >=
        (100_000, true, true, at(100_001), c, false, true),
        (50_000, true, true, at(50_000), c, false, true),
        (150_000, true, true, at(149_999), c, false, false),
        (150_000, true, true, (150_000, Some(Provider::Antigravity)), Provider::Antigravity, false, true),
    ];
    for (n, (threshold, memory_on, has_session, stored, provider, paused, want)) in rows.into_iter().enumerate() {
        assert_eq!(rotation_due(threshold, memory_on, has_session, stored, provider, paused), want, "row {n}");
    }
}

#[test]
fn recent_conversation_rules() {
    assert_eq!(recent_conversation(&[]), None);
    let wrap = |lines: &str| format!("<recent_conversation>\n{RECENT_HEADER}\n{lines}\n</recent_conversation>");

    // 8 messages → the last 6, oldest first, with the summarizer's prefixes.
    let eight = vec![
        user(1, "u1"),
        reply(2, "b2"),
        user(3, "u3"),
        reply(4, "b4"),
        user(5, "u5"),
        job(6, "j6"),
        user(7, "u7"),
        reply(8, "b8"),
    ];
    assert_eq!(
        recent_conversation(&eight).unwrap(),
        wrap("User: u3\nBot: b4\nUser: u5\nBot (scheduled job): j6\nUser: u7\nBot: b8")
    );

    // System lines, permission / computer cards and empty bubbles are ignored.
    let mixed = vec![
        user(1, "hello"),
        msg(2, MessageBody::System { text: "Long conversation: started fresh and kept what Bot remembers.".into() }),
        msg(3, MessageBody::Permission {
            request_id: "r".into(),
            tool: "Bash".into(),
            summary: String::new(),
            detail: String::new(),
            input: Value::Null,
            questions: Vec::new(),
            status: PermissionStatus::Pending,
            answers: Default::default(),
            origin: Default::default(),
        }),
        msg(4, MessageBody::Computer { prompt: "Open the page".into(), control: Control::User }),
        reply(5, "  "),
        reply(6, "hi"),
    ];
    assert_eq!(recent_conversation(&mixed).unwrap(), wrap("User: hello\nBot: hi"));
    let only_system = vec![msg(1, MessageBody::System { text: "Daily job · 08:00".into() })];
    assert_eq!(recent_conversation(&only_system), None);

    // The 4,000 budget counts the lines joined by "\n" (chars, not bytes).
    let line_of = |prefix: &str, len: usize| format!("{prefix}: {}", "x".repeat(len - prefix.len() - 2));
    let body = |line: &str, prefix: &str| line[prefix.len() + 2..].to_string();
    // Exact fit: 1,999 + 1 + 2,000 = 4,000.
    let a = line_of("User", 1_999);
    let b = line_of("Bot", 2_000);
    let fit = recent_conversation(&[user(1, &body(&a, "User")), reply(2, &body(&b, "Bot"))]).unwrap();
    assert_eq!(fit, wrap(&format!("{a}\n{b}")));

    // Cut with "…" when ≥ 200 left: newest 3,000 + "\n" leaves 999 for the older one.
    let newest = line_of("Bot", 3_000);
    let older = line_of("User", 2_000);
    let cut = recent_conversation(&[user(0, "dropped, budget used up"), user(1, &body(&older, "User")), reply(2, &body(&newest, "Bot"))]).unwrap();
    let lines: Vec<&str> = cut.lines().skip(2).take_while(|l| *l != "</recent_conversation>").collect();
    assert_eq!(lines.len(), 2, "stops after the cut one");
    assert_eq!(lines[0].chars().count(), 999);
    assert!(lines[0].starts_with("User: xxx") && lines[0].ends_with('…'));
    assert_eq!(lines[1], newest);
    assert_eq!(lines.join("\n").chars().count(), RECENT_CHARS);

    // Dropped when < 200 left: newest 3,850 + "\n" leaves 149.
    let newest = line_of("Bot", 3_850);
    let dropped = recent_conversation(&[user(1, &"o".repeat(500)), reply(2, &body(&newest, "Bot"))]).unwrap();
    assert_eq!(dropped, wrap(&newest));
    // Exactly 200 left is enough: newest 3,799 + "\n".
    let newest = line_of("Bot", 3_799);
    let kept = recent_conversation(&[user(1, &"y".repeat(500)), reply(2, &body(&newest, "Bot"))]).unwrap();
    let first = kept.lines().nth(2).unwrap();
    assert_eq!(first.chars().count(), 200);
    assert!(first.starts_with("User: yyy") && first.ends_with('…'));

    // One newest message over 4,000 is cut to 4,000.
    let huge = recent_conversation(&[user(1, "older"), reply(2, &"z".repeat(5_000))]).unwrap();
    let only: Vec<&str> = huge.lines().skip(2).take_while(|l| *l != "</recent_conversation>").collect();
    assert_eq!(only.len(), 1);
    assert_eq!(only[0].chars().count(), RECENT_CHARS);
    assert!(only[0].starts_with("Bot: zzz") && only[0].ends_with('…'));

    // Vietnamese text is counted in chars: 1,000 "ă" (2 bytes each) fit whole.
    let vi = "ă".repeat(1_000);
    let block = recent_conversation(&[user(1, &vi), reply(2, &vi), user(3, &vi)]).unwrap();
    assert_eq!(block, wrap(&format!("User: {vi}\nBot: {vi}\nUser: {vi}")));
}

#[test]
fn with_recent_and_note_texts() {
    let prompt = "[Friday, December 11, 2026, 14:05 (UTC+07:00)]\n\nhi".to_string();
    assert_eq!(with_recent(None, prompt.clone()), prompt);
    let block = "<recent_conversation>\nX\nUser: a\n</recent_conversation>";
    assert_eq!(with_recent(Some(block), prompt.clone()), format!("{block}\n\n{prompt}"));
    assert_eq!(rotated("Memo"), "Long conversation: started fresh and kept what Memo remembers.");
    assert_eq!(
        RECENT_HEADER,
        "The last messages of your conversation with the user before it was refreshed, oldest first. Continue from here; what you remember is in # Memory."
    );
    assert_eq!((RECENT_MESSAGES, RECENT_CHARS, RECENT_MIN_CUT), (6, 4_000, 200));
}

#[test]
fn context_after_turn_rules() {
    assert_eq!([0, 1, 3, 4, 6, 7].map(estimate_tokens), [0, 1, 1, 2, 2, 3]);
    // Claude's usage replaces the base.
    assert_eq!(context_after_turn(Provider::Claude, 90_000, Some(3_875), 50_000), 3_875);
    // Claude without usage: base + ceil(chars / 3).
    assert_eq!(context_after_turn(Provider::Claude, 1_000, None, 10), 1_004);
    // Codex and Antigravity ignore a usage and estimate.
    assert_eq!(context_after_turn(Provider::Codex, 500, Some(99_999), 9), 503);
    assert_eq!(context_after_turn(Provider::Antigravity, 0, Some(99_999), 300), 100);
    assert_eq!(context_after_turn(Provider::Antigravity, 0, None, 0), 0);
}

// The rotation core.

#[test]
fn rotation_check_reads_the_store() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    let bot = test_bot("a");
    let check = |bot: &Bot, provider, threshold| rotation_check(&store, &c, bot, provider, threshold).unwrap();
    // No session yet.
    store.lock().unwrap().set_context("a", Provider::Claude, 120_000).unwrap();
    assert_eq!(check(&bot, Provider::Claude, 100_000), None, "no saved session: a new one starts anyway");
    long_session(&store, 120_000);
    assert_eq!(check(&bot, Provider::Claude, 100_000), Some(120_000));
    assert_eq!(check(&bot, Provider::Claude, 0), None, "Off");
    assert_eq!(check(&bot, Provider::Claude, 150_000), None);
    assert_eq!(check(&bot, Provider::Codex, 100_000), None, "the count is Claude's");
    // Memory off, being set up, or editing with /setup: never.
    let off = Bot { config: AgentConfig { memory: false, ..AgentConfig::default() }, ..test_bot("a") };
    assert_eq!(check(&off, Provider::Claude, 100_000), None);
    assert_eq!(check(&Bot { setup_state: SetupState::Pending, ..test_bot("a") }, Provider::Claude, 100_000), None);
    assert_eq!(check(&Bot { editing: true, ..test_bot("a") }, Provider::Claude, 100_000), None);
    // Paused after 3 failures in a row.
    for _ in 0..MAX_FAILURES {
        c.record_failure("a", "boom", 0);
    }
    assert_eq!(check(&bot, Provider::Claude, 100_000), None);
    c.record_success("a");
    assert_eq!(check(&bot, Provider::Claude, 100_000), Some(120_000));
}

#[tokio::test]
async fn rotation_flush_failure_keeps_the_session() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    push(&store, "a", vec![user(1_000, "I like short answers"), reply(1_001, "Noted.")]);
    long_session(&store, 110_000);
    // The message being answered was posted after the run started (cutoff 2,000).
    push(&store, "a", vec![user(2_000, "What's next?")]);
    let calls = AtomicU64::new(0);
    let notify = Notify::new();

    // The summarizer fails: no rotation, nothing changed, the failure counts.
    let flush = flush_with(&store, &c, "a", Why::Rotate, || Some(2_000), "t", FLUSH_TIMEOUT, |_| {
        fake(&calls, || Err("summarizer crashed".into()))
    });
    let r = rotate_with(&store, "a", Provider::Claude, Some(2_000), flush, &notify).await;
    assert_eq!(r, Rotation::Kept);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    {
        let s = store.lock().unwrap();
        assert_eq!(s.session_id("a", Provider::Claude).unwrap().as_deref(), Some("old-claude"));
        assert_eq!(s.context("a").unwrap(), (110_000, Some(Provider::Claude)), "size unchanged");
    }
    assert!(revisions(&store, "a").is_empty(), "no rotate revision");
    assert_eq!(c.failure_count("a"), 1);
    // Still due on the next turn.
    assert_eq!(rotation_check(&store, &c, &test_bot("a"), Provider::Claude, 100_000).unwrap(), Some(110_000));

    // The next turn's flush works: rotate revision and the block. The session
    // is forgotten only when the new one starts (TASK-012), so nothing changed yet.
    let flush = flush_with(&store, &c, "a", Why::Rotate, || Some(2_000), "t", FLUSH_TIMEOUT, |_| fake(&calls, || Ok(canned())));
    let r = rotate_with(&store, "a", Provider::Claude, Some(2_000), flush, &notify).await;
    let recent = format!("<recent_conversation>\n{RECENT_HEADER}\nUser: I like short answers\nBot: Noted.\n</recent_conversation>");
    assert_eq!(r, Rotation::Rotated(Some(recent)), "the message being answered isn't in it");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(revisions(&store, "a"), [RevisionReason::Rotate]);
    assert_eq!(c.failure_count("a"), 0);
    let s = store.lock().unwrap();
    let m = s.memory("a").unwrap();
    assert_eq!((m.summary.as_str(), m.watermark_at), ("Rotated summary.", Some(1_001)), "folded only what came before the turn");
    assert_eq!(s.session_id("a", Provider::Claude).unwrap().as_deref(), Some("old-claude"), "pending until Init");
    assert_eq!(s.session_id("a", Provider::Codex).unwrap().as_deref(), Some("old-codex"));
    assert_eq!(s.context("a").unwrap(), (110_000, Some(Provider::Claude)), "old size kept until Init");
    drop(s);
    assert_eq!(rotation_check(&store, &c, &test_bot("a"), Provider::Claude, 100_000).unwrap(), Some(110_000));
}

#[tokio::test]
async fn rotation_with_nothing_pending_makes_no_call_and_no_revision() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    long_session(&store, 100_000);
    let calls = AtomicU64::new(0);
    let flush = flush_with(&store, &c, "a", Why::Rotate, || Some(5_000), "t", FLUSH_TIMEOUT, |_| fake(&calls, || Ok(canned())));
    let r = rotate_with(&store, "a", Provider::Claude, Some(5_000), flush, &Notify::new()).await;
    assert_eq!(r, Rotation::Rotated(None), "no messages: no block");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(revisions(&store, "a").is_empty());
    assert_eq!(
        store.lock().unwrap().session_id("a", Provider::Claude).unwrap().as_deref(),
        Some("old-claude"),
        "forgotten only when the new session starts (TASK-012)"
    );
}

#[tokio::test(start_paused = true)]
async fn rotation_flush_timeout_keeps_the_session() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    push(&store, "a", vec![user(1_000, "hi"), reply(1_001, "hello")]);
    long_session(&store, 120_000);
    let ask = |_cancel: Arc<Notify>| |_b: Bot, _s: String, _p: String| std::future::pending::<Result<Value, String>>();
    let flush = flush_with(&store, &c, "a", Why::Rotate, || None, "t", FLUSH_TIMEOUT, ask);
    let started = tokio::time::Instant::now();
    let r = rotate_with(&store, "a", Provider::Claude, None, flush, &Notify::new()).await;
    assert_eq!(r, Rotation::Kept);
    assert_eq!(started.elapsed(), FLUSH_TIMEOUT);
    assert_eq!(store.lock().unwrap().session_id("a", Provider::Claude).unwrap().as_deref(), Some("old-claude"));
    assert_eq!(c.failure_count("a"), 1);
}

#[tokio::test]
async fn dropped_rotation_flush_releases_the_bot() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    push(&store, "a", vec![user(1_000, "hi"), reply(1_001, "hello")]);
    long_session(&store, 120_000);
    let started = Notify::new();
    let ask = |_cancel: Arc<Notify>| {
        let started = &started;
        move |_b: Bot, _s: String, _p: String| async move {
            started.notify_one();
            std::future::pending::<Result<Value, String>>().await
        }
    };
    let stop = Arc::new(Notify::new());
    let flush = flush_with(&store, &c, "a", Why::Rotate, || None, "t", FLUSH_TIMEOUT, ask);
    let press_stop = async {
        started.notified().await;
        assert!(c.try_begin("a").is_none(), "the flush holds the bot while it runs");
        stop.notify_one();
    };
    let (r, ()) = tokio::join!(rotate_with(&store, "a", Provider::Claude, None, flush, &stop), press_stop);
    assert_eq!(r, Rotation::Stopped);
    // The flush future was dropped: the bot is free at once, nothing counted or written.
    assert!(c.try_begin("a").is_some(), "a later flush can claim the bot");
    assert_eq!(c.failure_count("a"), 0);
    assert!(revisions(&store, "a").is_empty());
    let s = store.lock().unwrap();
    assert_eq!(s.session_id("a", Provider::Claude).unwrap().as_deref(), Some("old-claude"), "old session kept");
    assert_eq!(s.context("a").unwrap(), (120_000, Some(Provider::Claude)));
}

#[tokio::test]
async fn stop_pressed_before_the_rotation_still_stops_it() {
    // `Runs::cancel` stores a permit: a Stop that came before the flush started counts.
    let store = store_of(&["a"]);
    let c = Compactions::default();
    push(&store, "a", vec![user(1_000, "hi")]);
    long_session(&store, 120_000);
    let stop = Notify::new();
    stop.notify_one();
    let ask = |_cancel: Arc<Notify>| |_b: Bot, _s: String, _p: String| std::future::pending::<Result<Value, String>>();
    let flush = flush_with(&store, &c, "a", Why::Rotate, || None, "t", FLUSH_TIMEOUT, ask);
    assert_eq!(rotate_with(&store, "a", Provider::Claude, None, flush, &stop).await, Rotation::Stopped);
    assert!(c.try_begin("a").is_some());
}

// TASK-012: a rotation stays pending until the new session starts.

/// U1: a rotated turn whose CLI failed before Init commits nothing, so the
/// next turn is still due and rotates again, its block ending with the
/// failed turn's message.
#[tokio::test]
async fn rotation_stays_pending_until_the_new_session_starts() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    push(&store, "a", vec![user(1_000, "I like short answers"), reply(1_001, "Noted.")]);
    long_session(&store, 110_000);
    let calls = AtomicU64::new(0);
    let notify = Notify::new();

    // mA's turn: memory saved, the block read, then the CLI fails before Init
    // (no `commit_rotation`).
    let flush = flush_with(&store, &c, "a", Why::Rotate, || Some(2_000), "t", FLUSH_TIMEOUT, |_| fake(&calls, || Ok(canned())));
    let r = rotate_with(&store, "a", Provider::Claude, Some(2_000), flush, &notify).await;
    assert!(matches!(r, Rotation::Rotated(Some(_))), "{r:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(rotation_check(&store, &c, &test_bot("a"), Provider::Claude, 100_000).unwrap(), Some(110_000), "still due");

    // mB's turn: mA is pending, so the flush folds it and the block ends with it.
    push(&store, "a", vec![user(2_000, "mA")]);
    let flush = flush_with(&store, &c, "a", Why::Rotate, || Some(3_000), "t", FLUSH_TIMEOUT, |_| fake(&calls, || Ok(canned())));
    let r = rotate_with(&store, "a", Provider::Claude, Some(3_000), flush, &notify).await;
    let Rotation::Rotated(Some(block)) = r else { panic!("{r:?}") };
    let lines: Vec<&str> = block.lines().collect();
    assert_eq!(lines[lines.len() - 2], "User: mA", "{block}");
    assert_eq!(lines.last(), Some(&"</recent_conversation>"));
    assert!(block.contains("User: I like short answers\nBot: Noted.\nUser: mA"), "{block}");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "the second flush folded mA");
    assert_eq!(store.lock().unwrap().memory("a").unwrap().watermark_at, Some(2_000));
}

/// U2: committing forgets only that provider's old session and its size,
/// and stores the new session id; the rotation is then no longer due.
#[test]
fn commit_rotation_forgets_the_old_session_and_stores_the_new() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    long_session(&store, 120_000);
    commit_rotation(&store.lock().unwrap(), "a", Provider::Claude, "new-1").unwrap();
    {
        let s = store.lock().unwrap();
        assert_eq!(s.session_id("a", Provider::Claude).unwrap().as_deref(), Some("new-1"));
        assert_eq!(s.session_id("a", Provider::Codex).unwrap().as_deref(), Some("old-codex"));
        assert_eq!(s.context("a").unwrap(), (0, None));
    }
    assert_eq!(rotation_check(&store, &c, &test_bot("a"), Provider::Claude, 100_000).unwrap(), None);
}

/// U3: Init commits first, then records what the new session saw, so the
/// new record survives; other providers' records are untouched.
#[test]
fn commit_then_injected_keeps_the_new_record() {
    let store = store_of(&["a"]);
    long_session(&store, 120_000);
    let s = store.lock().unwrap();
    s.set_memory_injected("a", Provider::Claude, 3).unwrap();
    s.set_memory_injected("a", Provider::Codex, 4).unwrap();
    commit_rotation(&s, "a", Provider::Claude, "new-1").unwrap();
    s.set_memory_injected("a", Provider::Claude, 5).unwrap();
    let injected = s.memory_injected("a").unwrap();
    assert_eq!(injected.get("claude"), Some(&5));
    assert_eq!(injected.get("codex"), Some(&4));
    assert!(commit_rotation(&s, "nope", Provider::Claude, "new-2").is_err(), "unknown bot");
}

/// U4: a prepared rotation keeps the old session id, so `run` starts a new
/// session only because the turn rotates, never by reading `None`.
#[tokio::test]
async fn pending_rotation_keeps_the_old_session_id() {
    let store = store_of(&["a"]);
    let c = Compactions::default();
    push(&store, "a", vec![user(1_000, "hi"), reply(1_001, "hello")]);
    long_session(&store, 120_000);
    let calls = AtomicU64::new(0);
    let flush = flush_with(&store, &c, "a", Why::Rotate, || None, "t", FLUSH_TIMEOUT, |_| fake(&calls, || Ok(canned())));
    let r = rotate_with(&store, "a", Provider::Claude, None, flush, &Notify::new()).await;
    assert!(matches!(r, Rotation::Rotated(Some(_))), "{r:?}");
    let s = store.lock().unwrap();
    assert_eq!(s.session_id("a", Provider::Claude).unwrap().as_deref(), Some("old-claude"));
    assert_eq!(s.context("a").unwrap(), (120_000, Some(Provider::Claude)));
}

/// U6: the note is posted only on the new session's Init, once, and the
/// rotation core forgets no session (TASK-012).
#[test]
fn source_guard_rotation_commits_on_init() {
    let agent = include_str!("agent.rs");
    assert_eq!(agent.matches("memory::rotated(").count(), 1, "posted in one place");
    let init = agent.split("Event::Init { session_id, api_key_source } => {").nth(1).unwrap();
    let init = init.split("Event::TextStart").next().unwrap();
    assert!(init.contains("memory::rotated("), "{init}");
    assert!(init.contains("std::mem::take(&mut self.rotation_pending)"), "cleared on the first Init");
    let commit = init.find("commit_rotation(").unwrap();
    assert!(commit < init.find("set_memory_injected(").unwrap(), "commit before recording what the session saw");
    assert!(init.find("memory::rotated(").unwrap() > init.find("committed\n                };").unwrap(), "store guard dropped before posting");
    let rotate_if_due = agent.split("async fn rotate_if_due(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(!rotate_if_due.contains("rotated(") && !rotate_if_due.contains("post("), "{rotate_if_due}");
    assert_eq!(agent.matches("rotate_if_due(").count(), 2, "defined once, called once");
    let memory = include_str!("memory.rs");
    let rotate_with = memory.split("pub async fn rotate_with(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(!rotate_with.contains("rotate_session(") && !rotate_with.contains("set_session_id("), "{rotate_with}");
}

/// Regression guard on the source text (plan B.7.1): team turns
/// (`run_turn`) never rotate; `spawn` lets only a user message or a job
/// rotate, never a Computer handback.
#[test]
fn source_guard_only_own_chat_messages_and_jobs_rotate() {
    let agent = include_str!("agent.rs");
    let run_turn = agent.split("pub async fn run_turn(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(run_turn.contains("run(app, ticket, trigger, false)"), "{run_turn}");
    let spawn = agent.split("pub fn spawn(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(spawn.contains("let may_rotate = matches!(trigger, Trigger::UserMessage(_) | Trigger::Job { .. });"));
    assert!(spawn.contains("run(&app, &ticket, trigger, may_rotate)"));
    assert!(!spawn.contains("ComputerHandback"));
    assert_eq!(agent.matches("rotate_if_due(").count(), 2, "defined once, called once");
    let teams = include_str!("teams.rs");
    assert!(!teams.contains("rotate_if_due") && !teams.contains("may_rotate"));
}
