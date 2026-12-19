//! TASK-005 E2E cases that run as Rust unit tests (`e2e-cases.md`, "Runs in:
//! Rust unit test only"). One test (or more) per TC row that E2E run r1
//! marked NOT VERIFIED or FAIL, named `tc_005_<nn>_…`. They drive the same
//! cores the app runs (`after_turn_start`, `idle_start`, `compact_with`,
//! `flush_with`, `settle`, `quit`) on a real in-memory `Store` with a fake
//! summarizer.

use super::*;
use crate::models::{AgentConfig, Avatar, BotIcon, Control, MemoryItemPatch, PermissionStatus};
use std::sync::atomic::AtomicUsize;

const MIN: i64 = 60_000;
const NOW: i64 = 1_000 * MIN;

pub(super) fn msg(at: i64, body: MessageBody) -> Message {
    Message { created_at: at, ..Message::new(body) }
}
pub(super) fn user(at: i64, text: &str) -> Message {
    msg(at, MessageBody::User { text: text.into() })
}
fn reply(at: i64, text: &str) -> Message {
    msg(at, MessageBody::agent(text))
}
fn job(at: i64, text: &str) -> Message {
    msg(at, MessageBody::Agent { text: text.into(), job: true })
}

pub(super) fn test_bot(id: &str) -> Bot {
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

/// A store with set-up chat bots `ids` and no messages.
pub(super) fn store_of(ids: &[&str]) -> Mutex<Store> {
    let mut store = Store::open_in_memory().unwrap();
    for id in ids {
        store.insert_bot(test_bot(id)).unwrap();
        store.set_setup(id, SetupState::Done, None).unwrap();
    }
    Mutex::new(store)
}

pub(super) fn push(store: &Mutex<Store>, bot_id: &str, messages: Vec<Message>) {
    let mut s = store.lock().unwrap();
    for m in messages {
        s.push_message(bot_id, m).unwrap();
    }
}

/// `n` messages (user, bot, user, …) at `from`, `from + 1`, …
pub(super) fn exchanges(from: i64, n: usize) -> Vec<Message> {
    (0..n as i64).map(|k| if k % 2 == 0 { user(from + k, &format!("m{k}")) } else { reply(from + k, &format!("r{k}")) }).collect()
}

/// Moves the watermark so the backfill cap of 40 doesn't apply.
pub(super) fn set_watermark(store: &Mutex<Store>, bot_id: &str, at: i64) {
    let mut s = store.lock().unwrap();
    let v = s.memory(bot_id).unwrap().version;
    s.apply_memory_ops(bot_id, v, &MemoryOps { watermark_at: Some(at), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
}

pub(super) fn memory(store: &Mutex<Store>, bot_id: &str) -> Memory {
    store.lock().unwrap().memory(bot_id).unwrap()
}

pub(super) fn revisions(store: &Mutex<Store>, bot_id: &str) -> usize {
    store.lock().unwrap().memory_revisions(bot_id).unwrap().len()
}

pub(super) fn reply_json(summary: &str) -> Value {
    json!({"summary": summary, "add": [], "update": [], "remove": []})
}

pub(super) fn canned() -> Value {
    json!({"summary": "Canned summary.", "add": [{"kind": "fact", "text": "Canned fact", "importance": 2}], "update": [], "remove": []})
}

/// A summarizer that records each prompt and answers with `answer(call number from 1)`.
fn fake<'a>(
    prompts: &'a Mutex<Vec<(String, String)>>,
    answer: impl Fn(usize) -> Result<Value, String> + 'a,
) -> impl FnMut(Bot, String, String) -> std::future::Ready<Result<Value, String>> + 'a {
    move |_bot, system, prompt| {
        let mut p = prompts.lock().unwrap();
        p.push((system, prompt));
        std::future::ready(answer(p.len()))
    }
}

/// The messages section of a summarizer prompt (MSGSEC).
fn msgsec(prompt: &str) -> &str {
    prompt.split("New messages since the last update (oldest first):\n\n").nth(1).unwrap()
}

/// Runs a started compaction to its end with `answer`, then counts it as
/// the app does. Returns the outcome.
async fn finish(
    store: &Mutex<Store>,
    c: &Compactions,
    started: (Guard, Snapshot),
    why: Why,
    prompts: &Mutex<Vec<(String, String)>>,
    answer: impl Fn(usize) -> Result<Value, String>,
) -> Outcome {
    let (guard, snap) = started;
    let bot_id = guard.bot_id.clone();
    let out = compact_with(store, snap, why, None, "today", &guard.cancelled, fake(prompts, answer)).await;
    drop(guard);
    settle(c, &bot_id, why, &out);
    out
}

/// One after-turn trigger for bot "a", answered with `answer`: `None` when
/// it made no call.
async fn after_turn_a(
    store: &Mutex<Store>,
    c: &Compactions,
    answer: impl Fn(usize) -> Result<Value, String>,
) -> Option<Outcome> {
    let started = after_turn_start(store, c, "a", None, true)?;
    let prompts = Mutex::new(Vec::new());
    Some(finish(store, c, started, Why::AfterTurn, &prompts, answer).await)
}

// TC-005-03: after-turn thresholds, turn outcome and the stop.

#[test]
fn tc_005_03_rows_6_7_only_a_finished_turn_compacts() {
    use crate::agent::{Outcome as Turn, compacts_after};
    assert!(compacts_after(&Ok(Turn::default())), "finished");
    assert!(!compacts_after(&Ok(Turn { stopped: true, ..Turn::default() })), "row 6: stopped");
    assert!(!compacts_after(&Ok(Turn { failed: true, ..Turn::default() })), "row 7: failed");
    assert!(!compacts_after(&Err("couldn't start".into())), "row 7: failed to run");
}

#[tokio::test]
async fn tc_005_03_after_turn_rows() {
    // (pending messages, compaction?)
    let rows: Vec<(&str, Vec<Message>, bool)> = vec![
        ("9 / 7,999", (0..9).map(|k| user(100 + k, &"a".repeat(if k == 8 { 799 } else { 900 }))).collect(), false),
        ("10 / 100", (0..10).map(|k| user(100 + k, &"a".repeat(10))).collect(), true),
        ("9 / 8,000", (0..9).map(|k| user(100 + k, &"a".repeat(if k == 8 { 800 } else { 900 }))).collect(), true),
        ("7,000 + 1,000", vec![user(100, &"a".repeat(7_000)), reply(101, &"b".repeat(1_000))], true),
        (
            "4 exchanges + 4 job results (12 rows, counted as 9)",
            exchanges(100, 8).into_iter().chain((0..4).map(|k| job(200 + k, "j"))).collect(),
            false,
        ),
    ];
    for (name, messages, due) in rows {
        let store = store_of(&["a"]);
        push(&store, "a", messages);
        let c = Compactions::default();
        let before = memory(&store, "a");
        let out = after_turn_a(&store, &c, |_| Ok(canned())).await;
        assert_eq!(out.as_ref().map(|o| o.calls), due.then_some(1), "{name}");
        if !due {
            assert_eq!(memory(&store, "a"), before, "{name}: memory unchanged without a call");
            assert!(!c.any_running(), "{name}: the bot is not left claimed");
        }
    }
    // Row 8: 10 pending, 8,000 chars, auto stopped (3 failures): no call.
    let store = store_of(&["a"]);
    push(&store, "a", (0..10).map(|k| user(100 + k, &"a".repeat(800))).collect());
    let c = Compactions::default();
    for _ in 0..MAX_FAILURES {
        c.record_failure("a", "Fake summarizer failed", NOW);
    }
    let before = memory(&store, "a");
    assert!(after_turn_a(&store, &c, |_| Ok(canned())).await.is_none(), "row 8: stopped");
    assert_eq!(memory(&store, "a"), before);
    // Auto compaction off (e2e `KBOT_MEMORY_AUTO=0`): no call either.
    assert!(after_turn_start(&store, &Compactions::default(), "a", None, false).is_none());
}

// TC-005-07 / 08: idle flush.

/// Bot "a" with `pending` user/agent messages ending `ago` ms before NOW.
fn idle_store(pending: usize, ago: i64) -> Mutex<Store> {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(NOW - ago - pending as i64 + 1, pending));
    store
}

fn idle_a(store: &Mutex<Store>, c: &Compactions, running: &[String]) -> bool {
    match idle_start(store, c, running, NOW, IDLE_AFTER, true) {
        Some((guard, snap)) => {
            assert_eq!(snap.bot.id, "a");
            drop(guard);
            true
        }
        None => false,
    }
}

#[test]
fn tc_005_07_idle_rows() {
    let none = Compactions::default;
    let sec = 1_000;
    // Row 1: 2 pending, newest 10:00 ago → yes.
    assert!(idle_a(&idle_store(2, 10 * MIN), &none(), &[]), "row 1");
    // Row 2: 1 pending, 60:00 ago → no.
    assert!(!idle_a(&idle_store(1, 60 * MIN), &none(), &[]), "row 2");
    // Row 3: 2 pending, 9:59 ago → no.
    assert!(!idle_a(&idle_store(2, 10 * MIN - sec), &none(), &[]), "row 3");
    // Row 4: 2 user/agent 20 min ago, a System message 5:00 ago → no.
    let store = idle_store(2, 20 * MIN);
    push(&store, "a", vec![msg(NOW - 5 * MIN, MessageBody::System { text: "Daily job".into() })]);
    assert!(!idle_a(&store, &none(), &[]), "row 4");
    // Row 5: the bot is running → no.
    assert!(!idle_a(&idle_store(2, 10 * MIN), &none(), &["a".to_string()]), "row 5");
    // Row 6: last failure 9:59 ago → no.
    let c = none();
    c.record_failure("a", "x", NOW - 10 * MIN + sec);
    assert!(!idle_a(&idle_store(2, 10 * MIN), &c, &[]), "row 6");
    // Row 7: last failure 10:00 ago → yes.
    let c = none();
    c.record_failure("a", "x", NOW - 10 * MIN);
    assert!(idle_a(&idle_store(2, 10 * MIN), &c, &[]), "row 7");
    // Row 8: auto stopped (3 failures, the last long ago) → no.
    let c = none();
    for _ in 0..MAX_FAILURES {
        c.record_failure("a", "x", NOW - 60 * MIN);
    }
    assert!(!idle_a(&idle_store(2, 10 * MIN), &c, &[]), "row 8");
    // No row writes anything when no compaction starts.
    let store = idle_store(2, 10 * MIN - sec);
    let before = memory(&store, "a");
    assert!(!idle_a(&store, &none(), &[]));
    assert_eq!(memory(&store, "a"), before);
    // Off in e2e builds with `KBOT_MEMORY_AUTO=0`.
    assert!(idle_start(&idle_store(2, 10 * MIN), &none(), &[], NOW, IDLE_AFTER, false).is_none());
}

#[tokio::test]
async fn tc_005_08_one_idle_compaction_per_tick_and_none_while_any_runs() {
    let store = store_of(&["x", "y", "z", "w"]);
    for id in ["x", "y", "z"] {
        push(&store, id, exchanges(NOW - 20 * MIN, 2));
    }
    // W is not due for idle (its chat is recent) but has 10 pending.
    push(&store, "w", exchanges(NOW - 1_000, 10));
    let c = Compactions::default();
    let tick = || idle_start(&store, &c, &[], NOW, IDLE_AFTER, true);
    let calls = AtomicUsize::new(0);
    let release = Notify::new();

    // Tick 1: exactly one compaction starts; its call is held.
    let (guard, snap) = tick().expect("tick 1 starts one");
    let first = snap.bot.id.clone();
    assert!(tick().is_none(), "the claim alone blocks another start");
    let held = |_b: Bot, _s: String, _p: String| {
        calls.fetch_add(1, Ordering::SeqCst);
        let release = &release;
        async move {
            release.notified().await;
            Ok::<Value, String>(canned())
        }
    };
    let run = async {
        let out = compact_with(&store, snap, Why::Idle, None, "t", &guard.cancelled, held).await;
        drop(guard);
        out
    };
    let ticks = async {
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1, "tick 1: one summarizer call");
        // Tick 2 while that call is held: nothing new.
        assert!(tick().is_none(), "tick 2");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        release.notify_one();
    };
    let (out, ()) = tokio::join!(run, ticks);
    assert_eq!((out.calls, out.end), (1, End::Done));

    // Tick 3: exactly one more, for one of the two not done yet.
    let (guard, snap) = tick().expect("tick 3 starts one more");
    assert!(snap.bot.id != first && ["x", "y", "z"].contains(&snap.bot.id.as_str()), "{}", snap.bot.id);
    drop(guard);

    // W starts an after-turn compaction and is held: tick 4 starts nothing.
    let held_w = after_turn_start(&store, &c, "w", None, true).expect("W is due after a turn");
    assert!(tick().is_none(), "tick 4");
    drop(held_w);
    assert!(tick().is_some(), "free again once W's compaction ends");
}

// TC-005-11 / 12: flush timeout and a flush during a running compaction.

#[tokio::test(start_paused = true)]
async fn tc_005_11_flush_timeout_cancels_the_call_and_the_late_reply_never_lands() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(100, 2));
    let c = Compactions::default();
    let before = memory(&store, "a");
    let cancels: Mutex<Vec<Arc<Notify>>> = Mutex::new(Vec::new());
    // A valid reply after 61 s, which ignores the cancel (a late reply).
    let slow = |cancel: Arc<Notify>| {
        cancels.lock().unwrap().push(cancel);
        |_b: Bot, _s: String, _p: String| async {
            tokio::time::sleep(Duration::from_secs(61)).await;
            Ok::<Value, String>(canned())
        }
    };
    let started = tokio::time::Instant::now();
    let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, slow).await;
    assert_eq!(r, Err("Couldn't update memory: it took longer than 60 seconds.".into()), "TIMEOUT");
    assert_eq!(started.elapsed(), FLUSH_TIMEOUT, "at 60 s");
    // The summarizer call was told to stop (its cancel was notified).
    let cancel = cancels.lock().unwrap()[0].clone();
    assert!(tokio::time::timeout(Duration::from_millis(1), cancel.notified()).await.is_ok(), "cancel sent");
    // After the 61 s mark nothing was applied.
    tokio::time::sleep(Duration::from_secs(5)).await;
    let after = memory(&store, "a");
    assert_eq!(after, before, "summary, items, version and watermark unchanged");
    assert_eq!(revisions(&store, "a"), 0);
    assert_eq!(c.failure_count("a"), 1, "counts as 1 failure");
    assert!(!c.any_running());
}

// Paused clock: if the flush got stuck it would reach its 60 s timeout
// (the clock jumps ahead while every task waits) and return TIMEOUT.
#[tokio::test(start_paused = true)]
async fn tc_005_12_flush_waits_for_the_running_compaction_then_folds_the_rest() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(1_000, 10)); // m1 … r5
    let c = Compactions::default();
    let (guard, snap) = after_turn_start(&store, &c, "a", None, true).expect("due after the 5th reply");
    // m6 and r6 come after it started.
    push(&store, "a", vec![user(2_000, "m6"), reply(2_001, "r6")]);
    let prompts: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let release = Notify::new();
    let held = |_b: Bot, _s: String, p: String| {
        prompts.lock().unwrap().push(p);
        let release = &release;
        async move {
            release.notified().await;
            Ok::<Value, String>(canned())
        }
    };
    let first = async {
        let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, held).await;
        drop(guard);
        settle(&c, "a", Why::AfterTurn, &out);
        out
    };
    let ask = |_cancel: Arc<Notify>| {
        |_b: Bot, _s: String, p: String| {
            prompts.lock().unwrap().push(p);
            std::future::ready(Ok::<Value, String>(reply_json("After flush.")))
        }
    };
    let started = tokio::time::Instant::now();
    let flush = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, ask);
    let control = async {
        for _ in 0..5 {
            tokio::task::yield_now().await;
        }
        assert_eq!(prompts.lock().unwrap().len(), 1, "no second call while the first runs");
        release.notify_one();
    };
    let (out, r, ()) = tokio::join!(first, flush, control);
    assert_eq!((out.calls, out.end), (1, End::Done));
    assert_eq!(r, Ok(()));
    let prompts = prompts.into_inner().unwrap();
    assert_eq!(prompts.len(), 2, "2 calls in total");
    assert_eq!(msgsec(&prompts[1]), "User: m6\n\nBot: r6", "the flush's input is RENDER(m6, r6)");
    let m = memory(&store, "a");
    assert_eq!((m.watermark_at, m.version, m.summary.as_str()), (Some(2_001), 2, "After flush."));
    assert!(started.elapsed() < FLUSH_TIMEOUT, "{:?}", started.elapsed());
}

/// Code review r1: a flush that times out while still waiting for another
/// compaction of the bot made no call, so it isn't a failure. A flush that
/// times out in its own call still is (TC-005-11).
#[tokio::test(start_paused = true)]
async fn flush_timeout_while_waiting_for_another_compaction_is_not_a_failure() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(100, 2));
    let c = Compactions::default();
    crate::store::take_memory_log();
    // Another compaction holds the bot for the whole 60 s.
    let held = c.try_begin("a").unwrap();
    let calls = AtomicUsize::new(0);
    let ask = |_cancel: Arc<Notify>| {
        |_b: Bot, _s: String, _p: String| {
            calls.fetch_add(1, Ordering::SeqCst);
            std::future::ready(Ok::<Value, String>(canned()))
        }
    };
    let started = tokio::time::Instant::now();
    let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, ask).await;
    assert_eq!(r, Err("Couldn't update memory: it took longer than 60 seconds.".into()));
    assert_eq!(started.elapsed(), FLUSH_TIMEOUT);
    assert_eq!(calls.load(Ordering::SeqCst), 0, "no call was made");
    assert_eq!(c.failure_count("a"), 0, "not a failure");
    assert_eq!(c.stopped("a"), None);
    let log = crate::store::take_memory_log();
    assert!(log.contains(&"memory a: flush timed out waiting for the running compaction".to_string()), "{log:#?}");
    drop(held);

    // The other compaction ends at 30 s; the flush's own call then runs past
    // the 60 s mark: that counts as 1 failure.
    let c = Compactions::default();
    let held = c.try_begin("a").unwrap();
    let slow = |_cancel: Arc<Notify>| {
        |_b: Bot, _s: String, _p: String| async {
            tokio::time::sleep(Duration::from_secs(40)).await;
            Ok::<Value, String>(canned())
        }
    };
    let release = async {
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(held);
    };
    let started = tokio::time::Instant::now();
    let (r, ()) = tokio::join!(flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, slow), release);
    assert_eq!(r, Err("Couldn't update memory: it took longer than 60 seconds.".into()));
    assert_eq!(started.elapsed(), FLUSH_TIMEOUT);
    assert_eq!(c.failure_count("a"), 1, "its own call timed out");
    assert_eq!(memory(&store, "a").version, 0, "nothing written");
}

// TC-005-13 / 14: what is rendered.

#[test]
fn tc_005_13_only_user_and_bot_messages_in_the_exact_block_format() {
    let store = store_of(&["a"]);
    let permission = MessageBody::Permission {
        request_id: "r".into(),
        tool: "Bash".into(),
        summary: "PERMTEXT".into(),
        detail: "PERMTEXT".into(),
        input: json!({}),
        questions: Vec::new(),
        status: PermissionStatus::Approved,
        answers: Default::default(),
        origin: Default::default(),
    };
    push(
        &store,
        "a",
        vec![
            user(1, "Hi\nthere"),
            msg(2, MessageBody::System { text: "SYSTEXT".into() }),
            reply(3, "Hello"),
            msg(4, permission),
            msg(5, MessageBody::SetupChoice { step: "s".into(), question: "SETUPTEXT".into(), options: vec![], selected: None }),
            msg(6, MessageBody::Computer { prompt: "COMPTEXT".into(), control: Control::User }),
            msg(7, MessageBody::Member { bot_id: "m".into(), name: "M".into(), text: "MEMBERTEXT".into() }),
            msg(8, MessageBody::Brief { from: "O".into(), to: "M".into(), text: "BRIEFTEXT".into(), review: false }),
            job(9, "Daily report"),
            user(10, &"a".repeat(1_500)),
            reply(11, &"b".repeat(1_501)),
        ],
    );
    let snap = snapshot(&store, "a", None).unwrap().unwrap();
    let (_, prompt) = summarizer_prompt("Bot a", &snap.memory, &chunks(&snap.pending)[0].lines, false, "today");
    let want = format!(
        "User: Hi\nthere\n\nBot: Hello\n\nBot (scheduled job): Daily report\n\nUser: {}\n\nBot: {}…",
        "a".repeat(1_500),
        "b".repeat(1_500)
    );
    assert_eq!(msgsec(&prompt), want);
    assert!(!prompt.contains(&format!("{}…", "a".repeat(1_500))), "1,500 chars are not cut");
    for hidden in ["SYSTEXT", "PERMTEXT", "SETUPTEXT", "COMPTEXT", "MEMBERTEXT", "BRIEFTEXT"] {
        assert!(!prompt.contains(hidden), "{hidden}");
    }
}

#[tokio::test]
async fn tc_005_14_job_runs_collapse_and_a_job_only_start_is_skipped() {
    // (pending, blocks sent, watermark = created_at of)
    let rows: Vec<(&str, Vec<Message>, Vec<&str>, i64)> = vec![
        ("U1,J1,J2,J3", vec![user(1, "U1"), job(2, "J1"), job(3, "J2"), job(4, "J3")], vec!["User: U1", "Bot (scheduled job): J3"], 4),
        ("J1,U1,J2", vec![job(1, "J1"), user(2, "U1"), job(3, "J2")], vec!["Bot (scheduled job): J1", "User: U1", "Bot (scheduled job): J2"], 3),
        (
            "U1,J1,A1,J2",
            vec![user(1, "U1"), job(2, "J1"), reply(3, "A1"), job(4, "J2")],
            vec!["User: U1", "Bot (scheduled job): J1", "Bot: A1", "Bot (scheduled job): J2"],
            4,
        ),
        ("J1,J2,U1,A1", vec![job(1, "J1"), job(2, "J2"), user(3, "U1"), reply(4, "A1")], vec!["Bot (scheduled job): J2", "User: U1", "Bot: A1"], 4),
        ("J1,J2,J3 (flush)", vec![job(1, "J1"), job(2, "J2"), job(3, "J3")], vec!["Bot (scheduled job): J3"], 3),
    ];
    for (name, messages, blocks, watermark) in rows {
        let store = store_of(&["a"]);
        push(&store, "a", messages);
        let prompts = Mutex::new(Vec::new());
        let c = Compactions::default();
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |_| Ok(canned()))).await;
        assert_eq!(r, Ok(()), "{name}");
        let prompts = prompts.into_inner().unwrap();
        assert_eq!(prompts.len(), 1, "{name}: 1 call");
        assert_eq!(msgsec(&prompts[0].1), blocks.join("\n\n"), "{name}");
        assert_eq!(memory(&store, "a").watermark_at, Some(watermark), "{name}");
    }
    // Row 5: a job-only backlog on an idle tick: no call; watermark = J2,
    // version unchanged, no revision, pending = [J3]. No compaction starts,
    // so `run` (the only place that emits `kbot://memory`) never runs: no event.
    let store = store_of(&["a"]);
    push(&store, "a", vec![job(NOW - 30 * MIN, "J1"), job(NOW - 29 * MIN, "J2"), job(NOW - 28 * MIN, "J3")]);
    let c = Compactions::default();
    assert!(idle_start(&store, &c, &[], NOW, IDLE_AFTER, true).is_none());
    let m = memory(&store, "a");
    assert_eq!((m.version, m.watermark_at), (0, Some(NOW - 29 * MIN)));
    assert_eq!(revisions(&store, "a"), 0);
    let pending: Vec<_> = store.lock().unwrap().pending_messages("a").unwrap().iter().map(|m| m.created_at).collect();
    assert_eq!(pending, [NOW - 28 * MIN]);
    assert!(!c.any_running());
}

// TC-005-15: chunks of 30,000 rendered chars, at most 5 per run.

/// 20 user messages: 19 render as 1,500 chars ("User: " + 1,494), the last
/// as `last` chars. Joined with "\n\n": 28,538 + `last`.
fn backlog(last: usize) -> Vec<Message> {
    let mut out: Vec<Message> = (0..19).map(|k| user(10 + k, &"a".repeat(1_494))).collect();
    out.push(user(29, &"z".repeat(last - "User: ".len())));
    out
}

async fn flush_prompts(store: &Mutex<Store>) -> Vec<String> {
    let prompts = Mutex::new(Vec::new());
    let c = Compactions::default();
    let r =
        flush_with(store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, |n| Ok(reply_json(&format!("C{n}"))))).await;
    assert_eq!(r, Ok(()));
    prompts.into_inner().unwrap().into_iter().map(|(_, p)| p).collect()
}

#[tokio::test]
async fn tc_005_15_row_1_exactly_30000_is_one_call() {
    let store = store_of(&["a"]);
    set_watermark(&store, "a", 1);
    push(&store, "a", backlog(1_462));
    let prompts = flush_prompts(&store).await;
    assert_eq!(prompts.len(), 1, "exactly 30,000 rendered chars: 1 call");
    assert_eq!(msgsec(&prompts[0]).chars().count(), 30_000);
    assert_eq!(msgsec(&prompts[0]).matches("User: ").count(), 20, "all messages");
}

#[tokio::test]
async fn tc_005_15_row_2_30001_is_two_calls() {
    let store = store_of(&["a"]);
    set_watermark(&store, "a", 1);
    push(&store, "a", backlog(1_463));
    let prompts = flush_prompts(&store).await;
    assert_eq!(prompts.len(), 2);
    assert_eq!(msgsec(&prompts[0]).matches("User: ").count(), 19, "call 1: the oldest that fit");
    assert_eq!(msgsec(&prompts[0]).chars().count(), 28_536);
    assert_eq!(msgsec(&prompts[1]), format!("User: {}", "z".repeat(1_457)), "call 2: the rest");
    assert!(prompts[1].contains("Current summary:\nC1\n"));
}

#[tokio::test]
async fn tc_005_15_row_3_equal_timestamps_are_never_split() {
    let store = store_of(&["a"]);
    set_watermark(&store, "a", 1);
    let mut messages = backlog(1_463);
    // Messages k (19th) and k+1 (20th, ends past 30,000) share created_at.
    messages[19].created_at = messages[18].created_at;
    push(&store, "a", messages);
    let prompts = flush_prompts(&store).await;
    assert_eq!(prompts.len(), 2);
    assert_eq!(msgsec(&prompts[0]).matches("User: ").count(), 18, "call 1 ends before k");
    assert_eq!(msgsec(&prompts[1]).matches("User: ").count(), 2, "k and k+1 both in call 2");
    assert!(msgsec(&prompts[1]).ends_with(&"z".repeat(1_457)));
}

/// 120 messages of 1,500 chars: 19 per chunk, 7 chunks (6 × 19 + 6).
fn seven_chunks() -> Mutex<Store> {
    let store = store_of(&["a"]);
    set_watermark(&store, "a", 1);
    push(&store, "a", (0..120).map(|k| user(10 + k, &"a".repeat(1_500))).collect());
    store
}

fn check_chunk_calls(store: &Mutex<Store>, prompts: &[String], first_watermarks: &[i64]) {
    for (n, p) in prompts.iter().enumerate() {
        assert!(msgsec(p).chars().count() <= MAX_CALL_CHARS, "call {}", n + 1);
        if n > 0 {
            assert!(p.contains(&format!("Current summary:\nC{n}\n")), "call {} sees C{n}", n + 1);
        }
    }
    let revs = store.lock().unwrap().memory_revisions("a").unwrap();
    // One revision per call (plus none for the watermark set up front).
    assert_eq!(revs.len(), prompts.len());
    assert_eq!(first_watermarks.len(), prompts.len());
}

#[tokio::test]
async fn tc_005_15_row_4_after_turn_sends_5_chunks_and_leaves_2_pending() {
    let store = seven_chunks();
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).expect("due");
    let prompts = Mutex::new(Vec::new());
    let watermarks: Mutex<Vec<i64>> = Mutex::new(Vec::new());
    let (guard, snap) = started;
    let ask = |_b: Bot, _s: String, p: String| {
        let mut ps = prompts.lock().unwrap();
        ps.push(p);
        // The watermark the previous call wrote.
        watermarks.lock().unwrap().push(store.lock().unwrap().memory("a").unwrap().watermark_at.unwrap());
        std::future::ready(Ok::<Value, String>(reply_json(&format!("C{}", ps.len()))))
    };
    let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, ask).await;
    assert_eq!((out.calls, out.end.clone()), (5, End::More), "exactly 5 calls");
    let prompts = prompts.into_inner().unwrap();
    // After call n the watermark is the newest message of chunk n (19 each).
    let mut seen = watermarks.into_inner().unwrap();
    seen.push(memory(&store, "a").watermark_at.unwrap());
    assert_eq!(seen, [1, 10 + 18, 10 + 37, 10 + 56, 10 + 75, 10 + 94]);
    check_chunk_calls(&store, &prompts, &seen[1..]);
    assert_eq!(store.lock().unwrap().pending_messages("a").unwrap().len(), 25, "chunks 6 and 7 stay pending");
}

#[tokio::test]
async fn tc_005_15_row_5_flush_sends_all_7_chunks() {
    let store = seven_chunks();
    let prompts = flush_prompts(&store).await;
    assert_eq!(prompts.len(), 7);
    check_chunk_calls(&store, &prompts, &[0; 7]);
    assert!(store.lock().unwrap().pending_messages("a").unwrap().is_empty());
    let m = memory(&store, "a");
    assert_eq!((m.summary.as_str(), m.watermark_at), ("C7", Some(129)));
}

// TC-005-16: backfill.

#[tokio::test]
async fn tc_005_16_backfill_folds_m11_to_m50_and_moves_the_watermark_to_m50() {
    let store = store_of(&["a"]);
    push(&store, "a", (1..=50).map(|k| user(1_000 + k, &format!("M{k}"))).collect());
    let prompts = flush_prompts(&store).await;
    assert_eq!(prompts.len(), 1);
    let want: Vec<String> = (11..=50).map(|k| format!("User: M{k}")).collect();
    assert_eq!(msgsec(&prompts[0]), want.join("\n\n"), "M11 … M50 in order, none of M1 … M10");
    assert_eq!(memory(&store, "a").watermark_at, Some(1_050), "M50");
}

// TC-005-17: memory sent, and the consolidation ask.

#[test]
fn tc_005_17_part_1_memory_sent() {
    let store = store_of(&["a", "b"]);
    push(&store, "a", exchanges(10, 2));
    push(&store, "b", exchanges(10, 2));
    // Bot 1: empty.
    let snap = snapshot(&store, "a", None).unwrap().unwrap();
    let (_, prompt) = summarizer_prompt("Bot a", &snap.memory, &snap.pending.lines, false, "t");
    assert!(prompt.contains("Current summary:\n(empty)\n"));
    // Bot 2: summary S, auto F, user U, pinned auto P, archived X.
    let (f, u, p, x) = {
        let mut s = store.lock().unwrap();
        s.set_memory_summary("b", "S", None).unwrap();
        let u = s.add_memory_item("b", MemoryKind::Preference, "U answer in Vietnamese", false).unwrap();
        let v = s.memory("b").unwrap().version;
        let add = |t: &str| NewFact { kind: MemoryKind::Fact, text: t.into(), importance: 2, source_message_id: None };
        let ops = MemoryOps { add: vec![add("F ships Friday"), add("P uses Postgres"), add("X old codename")], ..MemoryOps::default() };
        let m = s.apply_memory_ops("b", v, &ops, RevisionReason::Auto).unwrap();
        let find = |t: &str| m.items.iter().find(|i| i.text == t).unwrap().clone();
        let (f, p, x) = (find("F ships Friday"), find("P uses Postgres"), find("X old codename"));
        let p = s.update_memory_item("b", &p.id, &MemoryItemPatch { pinned: Some(true), ..Default::default() }, None).unwrap();
        let v = s.memory("b").unwrap().version;
        s.apply_memory_ops("b", v, &MemoryOps { remove: vec![x.id.clone()], ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
        (f, u, p, x)
    };
    let snap = snapshot(&store, "b", None).unwrap().unwrap();
    let (_, prompt) = summarizer_prompt("Bot b", &snap.memory, &snap.pending.lines, false, "t");
    assert!(prompt.contains("Current summary:\nS\n"));
    assert!(prompt.contains(&format!("- {}: (fact) F ships Friday\n", f.id)));
    assert!(prompt.contains(
        "Facts the user keeps (read-only):\n- (fact) P uses Postgres\n- (preference) U answer in Vietnamese\n"
    ));
    for id in [&u.id, &p.id, &x.id] {
        assert!(!prompt.contains(id.as_str()), "{id}");
    }
    assert!(!prompt.contains("X old codename"), "archived X is not sent");
}

#[test]
fn tc_005_17_part_2_consolidation_at_48_49_facts_and_6000_6001_chars() {
    const ASK: &str = "Memory is getting full";
    let fact = |n: usize, source: MemorySource, len: usize| MemoryItem {
        id: format!("f{n}"),
        kind: MemoryKind::Fact,
        text: "x".repeat(len),
        source,
        pinned: false,
        importance: 2,
        created_at: 0,
        updated_at: 0,
    };
    let mixed = |n: usize, len: usize| -> Vec<MemoryItem> {
        (0..n).map(|k| fact(k, if k % 2 == 0 { MemorySource::User } else { MemorySource::Auto }, len)).collect()
    };
    let asks = |m: &Memory| summarizer_prompt("B", m, &[], needs_consolidation(m), "t").1.contains(ASK);
    let m48 = Memory { items: mixed(48, 20), ..Memory::default() };
    assert!(full_block_chars(&m48) <= MAX_BLOCK_CHARS);
    assert!(!asks(&m48), "48 facts: absent");
    let m49 = Memory { items: mixed(49, 20), ..Memory::default() };
    assert!(full_block_chars(&m49) <= MAX_BLOCK_CHARS);
    assert!(asks(&m49), "49 facts: present");
    // 10 facts with the full block at exactly 6,000 and at 6,001 chars. Ten
    // facts of up to 300 chars plus a 2,400-char summary stay under 6,000,
    // so the summary here is longer than a stored one could be.
    let with_block = |target: usize| {
        let mut m = Memory { summary: "s".into(), items: mixed(10, 300), ..Memory::default() };
        let base = full_block_chars(&m);
        m.summary = "s".repeat(1 + target - base);
        assert_eq!(full_block_chars(&m), target);
        m
    };
    assert!(!asks(&with_block(6_000)), "exactly 6,000: absent");
    assert!(asks(&with_block(6_001)), "6,001: present");
}

// TC-005-18: the call never touches the bot's session or memory block.

#[tokio::test]
async fn tc_005_18_compaction_keeps_the_session_and_sends_no_memory_block() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(10, 10));
    {
        let mut s = store.lock().unwrap();
        s.set_session_id("a", Provider::Claude, Some("S")).unwrap();
        s.add_memory_item("a", MemoryKind::Preference, "Answer briefly", false).unwrap();
    }
    let prompts = Mutex::new(Vec::new());
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).unwrap();
    let out = finish(&store, &c, started, Why::AfterTurn, &prompts, |_| Ok(canned())).await;
    assert_eq!(out.end, End::Done);
    let (system, prompt) = &prompts.lock().unwrap()[0];
    assert!(system.starts_with(SUMMARIZER_MARKER));
    for text in [system, prompt] {
        assert!(!text.contains("# Memory") && !text.contains(BLOCK_HEADER.lines().nth(1).unwrap()) && !text.contains("<memory_update>"));
    }
    assert_eq!(store.lock().unwrap().session_id("a", Provider::Claude).unwrap().as_deref(), Some("S"), "still S");
    // Model and effort per provider: `agent::tests::tc_005_18_summarizer_model_per_provider`.
    assert_eq!(summarizer_options(Provider::Claude).model.as_deref(), Some(SUMMARIZER_MODEL));
    assert_eq!(summarizer_options(Provider::Codex).model, None);
    assert_eq!(summarizer_options(Provider::Antigravity).model, None);
    for p in [Provider::Claude, Provider::Codex, Provider::Antigravity] {
        assert_eq!(summarizer_options(p).effort, Some(Effort::Low));
    }
}

// TC-005-19: over-limit parts, secrets and malformed replies.

#[tokio::test]
async fn tc_005_19_reply_rows() {
    let base = |extra: Value| {
        let mut r = json!({"summary": "New", "add": [], "update": [], "remove": []});
        for (k, v) in extra.as_object().unwrap() {
            r[k] = v.clone();
        }
        r
    };
    let fact = |text: &str, importance: u8| json!({"kind": "fact", "text": text, "importance": importance});
    let a = |n: usize| "a".repeat(n);
    let b = |n: usize| "b".repeat(n);
    // (reply, saved summary, saved fact texts with importance)
    type Saved = (&'static str, Value, String, Vec<(String, u8)>);
    let saved: Vec<Saved> = vec![
        ("row 1", base(json!({"summary": format!("{}.{}", a(1_799), b(601))})), format!("{}.", a(1_799)), vec![]),
        ("row 2", base(json!({"summary": format!("{}.{}", a(1_000), b(1_400))})), format!("{}.{}", a(1_000), b(1_399)), vec![]),
        ("row 3", base(json!({"summary": format!("{}\n{}", a(1_500), b(900))})), a(1_500), vec![]),
        ("row 4", base(json!({"summary": format!("{}x", "word ".repeat(480))})), format!("{}word", "word ".repeat(479)), vec![]),
        (
            "row 5",
            base(json!({"add": [fact(&"f".repeat(301), 2), fact(&"g".repeat(300), 2)]})),
            "New".into(),
            vec![("g".repeat(300), 2)],
        ),
        (
            "row 6",
            base(json!({"summary": "password: hunter2", "add": [fact("My key is sk-abc123def456ghi789", 2)]})),
            "password: [redacted]".into(),
            vec![("My key is [redacted]".into(), 2)],
        ),
        ("row 7", base(json!({"add": [fact("Five", 5)]})), "New".into(), vec![("Five".into(), 3)]),
        (
            "row 8",
            base(json!({"update": [{"id": "no-such-id", "text": "x"}], "add": [fact("Valid add", 2)]})),
            "New".into(),
            vec![("Valid add".into(), 2)],
        ),
    ];
    let setup = || {
        let store = store_of(&["a"]);
        store.lock().unwrap().set_memory_summary("a", "Old", None).unwrap();
        push(&store, "a", exchanges(10, 2));
        store
    };
    for (name, answer, summary, facts) in saved {
        let store = setup();
        let v = memory(&store, "a").version;
        let revs = revisions(&store, "a");
        let c = Compactions::default();
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| {
            let answer = answer.clone();
            move |_b: Bot, _s: String, _p: String| std::future::ready(Ok::<Value, String>(answer.clone()))
        })
        .await;
        assert_eq!(r, Ok(()), "{name}");
        let m = memory(&store, "a");
        assert_eq!(m.summary, summary, "{name}");
        let mut got: Vec<(String, u8)> = m.items.iter().map(|i| (i.text.clone(), i.importance)).collect();
        got.sort();
        assert_eq!(got, facts, "{name}");
        assert_eq!((m.version, m.watermark_at), (v + 1, Some(11)), "{name}: v + 1, watermark = newest pending");
        assert_eq!(revisions(&store, "a"), revs + 1, "{name}: one revision");
        assert_eq!(store.lock().unwrap().memory_revisions("a").unwrap()[0].reason, RevisionReason::Auto);
        let stored = format!("{m:?}");
        assert!(!stored.contains("hunter2") && !stored.contains("sk-abc123"), "{name}: no secret stored");
    }
    let failures = [
        ("row 9: no remove", json!({"summary": "New", "add": [], "update": []})),
        ("row 10: extra key", json!({"summary": "New", "add": [], "update": [], "remove": [], "notes": "x"})),
        ("row 11: kind goal", json!({"summary": "New", "add": [{"kind": "goal", "text": "t", "importance": 2}], "update": [], "remove": []})),
        ("row 12: {}", json!({})),
    ];
    for (name, answer) in failures {
        let store = setup();
        let before = memory(&store, "a");
        let revs = revisions(&store, "a");
        let c = Compactions::default();
        let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| {
            let answer = answer.clone();
            move |_b: Bot, _s: String, _p: String| std::future::ready(Ok::<Value, String>(answer.clone()))
        })
        .await;
        assert_eq!(r, Err(update_failed(INVALID_REPLY)), "{name}");
        let m = memory(&store, "a");
        assert_eq!((m.summary.as_str(), m.version, m.watermark_at), ("Old", before.version, before.watermark_at), "{name}");
        assert_eq!(revisions(&store, "a"), revs, "{name}: no revision");
        assert_eq!(c.failure_count("a"), 1, "{name}: failure count + 1");
    }
}

// TC-005-20: version conflicts.

#[tokio::test]
async fn tc_005_20_row_1_conflict_once_reruns_and_keeps_the_users_edit() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(10, 2));
    let prompts = Mutex::new(Vec::new());
    let calls = AtomicUsize::new(0);
    let user_version = AtomicUsize::new(0);
    let ask = |_b: Bot, _s: String, p: String| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            let mut s = store.lock().unwrap();
            s.add_memory_item("a", MemoryKind::Fact, "Typed meanwhile", false).unwrap();
            user_version.store(s.memory("a").unwrap().version as usize, Ordering::SeqCst);
        }
        prompts.lock().unwrap().push(p);
        std::future::ready(Ok::<Value, String>(json!({"summary": "Second", "add": [], "update": [], "remove": []})))
    };
    let c = Compactions::default();
    // 2 pending is under the after-turn thresholds: started the way a flush does.
    let (guard, snap) = (c.try_begin("a").unwrap(), snapshot(&store, "a", None).unwrap().unwrap());
    let out = compact_with(&store, snap, Why::Flush, None, "t", &guard.cancelled, ask).await;
    drop(guard);
    settle(&c, "a", Why::Flush, &out);
    assert_eq!((out.calls, out.end), (2, End::Done));
    assert!(prompts.lock().unwrap()[1].contains("Facts the user keeps (read-only):\n- (fact) Typed meanwhile\n"), "re-read");
    let m = memory(&store, "a");
    assert_eq!(m.summary, "Second", "the 2nd reply is written");
    assert!(m.items.iter().any(|i| i.text == "Typed meanwhile" && i.source == MemorySource::User), "the user's edit is kept");
    assert_eq!(m.version as usize, user_version.load(Ordering::SeqCst) + 1);
    assert_eq!((c.failure_count("a"), c.stopped("a")), (0, None), "0 failures, no error");
}

#[tokio::test]
async fn tc_005_20_row_2_conflict_twice_gives_up_quietly() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(10, 2));
    let n = AtomicUsize::new(0);
    let ask = |_b: Bot, _s: String, _p: String| {
        let k = n.fetch_add(1, Ordering::SeqCst);
        store.lock().unwrap().add_memory_item("a", MemoryKind::Fact, &format!("Typed {k}"), false).unwrap();
        std::future::ready(Ok::<Value, String>(canned()))
    };
    let c = Compactions::default();
    let guard = c.try_begin("a").unwrap();
    let snap = snapshot(&store, "a", None).unwrap().unwrap();
    let out = compact_with(&store, snap, Why::Flush, None, "t", &guard.cancelled, ask).await;
    drop(guard);
    assert_eq!(settle(&c, "a", Why::Flush, &out), None);
    assert_eq!((out.calls, out.end), (2, End::GaveUp));
    let m = memory(&store, "a");
    assert_eq!((m.version, m.watermark_at), (2, None), "the user's last version; watermark unchanged");
    assert!(!m.items.iter().any(|i| i.text == "Canned fact"));
    assert_eq!((c.failure_count("a"), c.stopped("a")), (0, None));
}

// TC-005-22: failure counting, and logs without memory text.

const ZQX: &str = "ZQXMARK7";
const FACT9: &str = "FACTMARK9";

/// Bot "a" with 10 pending messages that contain ZQXMARK7 and the auto
/// fact "FACTMARK9 is the codename.".
fn marked_store() -> Mutex<Store> {
    let store = store_of(&["a"]);
    {
        let mut s = store.lock().unwrap();
        let ops = MemoryOps {
            add: vec![NewFact { kind: MemoryKind::Fact, text: format!("{FACT9} is the codename."), importance: 2, source_message_id: None }],
            ..MemoryOps::default()
        };
        s.apply_memory_ops("a", 0, &ops, RevisionReason::Auto).unwrap();
    }
    more_marked(&store, 100);
    store
}

fn more_marked(store: &Mutex<Store>, from: i64) {
    push(store, "a", (0..10).map(|k| user(from + k, &format!("{ZQX} message {k}"))).collect());
}

/// Every successful reply also adds "FACTMARK9 follow-up.".
fn ok_reply(_: usize) -> Result<Value, String> {
    Ok(json!({"summary": "S", "add": [{"kind": "fact", "text": format!("{FACT9} follow-up."), "importance": 2}], "update": [], "remove": []}))
}

fn fail_reply(_: usize) -> Result<Value, String> {
    Err("Fake summarizer failed".into())
}

/// No captured memory log line carries message or fact text, and every
/// `expected` line was logged (so the capture itself works).
fn assert_clean_log(expected: &[&str]) {
    let log = crate::store::take_memory_log();
    for line in &log {
        assert!(!line.contains(ZQX) && !line.contains(FACT9), "memory text in a log line: {line}");
    }
    for want in expected {
        assert!(log.iter().any(|l| l == want), "missing log line {want:?} in {log:#?}");
    }
}

#[tokio::test]
async fn tc_005_22_rows_1_2_fail_fail_then_success_or_flush_failure() {
    crate::store::take_memory_log();
    // Row 1: fail, fail, success (after-turn) → count 0; the next after-turn calls.
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..2 {
        assert_eq!(after_turn_a(&store, &c, fail_reply).await.map(|o| o.calls), Some(1));
    }
    assert_eq!(c.failure_count("a"), 2);
    assert_eq!(after_turn_a(&store, &c, ok_reply).await.map(|o| o.end), Some(End::Done));
    assert_eq!((c.failure_count("a"), c.stopped("a")), (0, None));
    more_marked(&store, 200);
    // The second success re-adds "FACTMARK9 follow-up." (a dropped duplicate, logged without its text).
    assert_eq!(after_turn_a(&store, &c, ok_reply).await.map(|o| o.calls), Some(1), "the next after-turn trigger calls");
    // Row 2: fail, fail, flush fails → stopped, error set.
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..2 {
        after_turn_a(&store, &c, fail_reply).await.unwrap();
    }
    let prompts = Mutex::new(Vec::new());
    let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, fail_reply)).await;
    assert_eq!(r, Err("Couldn't update memory: Fake summarizer failed".into()));
    assert_eq!(c.stopped("a").as_deref(), Some("Couldn't update memory: Fake summarizer failed"), "flush failures count");
    assert_clean_log(&[
        "memory a: compaction failed (1/3): Fake summarizer failed",
        "memory a: compaction failed (2/3): Fake summarizer failed",
        "memory a: dropped add #1 (fact): duplicate",
        "memory a: compaction failed (3/3): Fake summarizer failed",
        "memory a: auto compaction stopped until restart",
    ]);
}

#[tokio::test]
async fn tc_005_22_rows_3_4_recovery_by_flush_or_restart() {
    crate::store::take_memory_log();
    // Row 3: fail × 3, then a flush succeeds.
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..3 {
        after_turn_a(&store, &c, fail_reply).await.unwrap();
    }
    assert!(after_turn_a(&store, &c, ok_reply).await.is_none(), "stopped: after-turn makes no call");
    let before = (memory(&store, "a").version, c.stopped("a"));
    let prompts = Mutex::new(Vec::new());
    let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| fake(&prompts, ok_reply)).await;
    assert_eq!(r, Ok(()));
    assert_eq!(prompts.lock().unwrap().len(), 1, "the flush ignores the stop");
    let after = (memory(&store, "a").version, c.stopped("a"));
    assert_eq!(after.1, None, "error cleared");
    // `flush` emits `kbot://memory` once when (version, stop) changed.
    assert!(after != before && after.0 == before.0 + 1);
    more_marked(&store, 200);
    assert_eq!(after_turn_a(&store, &c, ok_reply).await.map(|o| o.calls), Some(1), "after-turn calls resume");
    // Row 4: fail × 3, then a restart (new app state).
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..3 {
        after_turn_a(&store, &c, fail_reply).await.unwrap();
    }
    assert!(c.stopped("a").is_some());
    let restarted = Compactions::default();
    assert_eq!(restarted.stopped("a"), None, "not stopped, no error");
    assert_eq!(after_turn_a(&store, &restarted, ok_reply).await.map(|o| o.calls), Some(1));
    assert_clean_log(&["memory a: compaction failed (3/3): Fake summarizer failed", "memory a: auto compaction stopped until restart"]);
}

#[tokio::test]
async fn tc_005_22_rows_5_6_cancel_and_conflict_dont_count() {
    crate::store::take_memory_log();
    // Row 5: fail, fail, cancelled → count stays 2.
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..2 {
        after_turn_a(&store, &c, fail_reply).await.unwrap();
    }
    let (guard, snap) = after_turn_start(&store, &c, "a", None, true).unwrap();
    let cancel_during = |_b: Bot, _s: String, _p: String| {
        c.cancel_all();
        std::future::ready(Err::<Value, String>(STOPPED.into()))
    };
    let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, cancel_during).await;
    drop(guard);
    assert_eq!(out.end, End::Cancelled);
    settle(&c, "a", Why::AfterTurn, &out);
    assert_eq!((c.failure_count("a"), c.stopped("a")), (2, None));
    // Row 6: fail, a version conflict twice, fail → count 2.
    let store = marked_store();
    let c = Compactions::default();
    after_turn_a(&store, &c, fail_reply).await.unwrap();
    let (guard, snap) = after_turn_start(&store, &c, "a", None, true).unwrap();
    let n = AtomicUsize::new(0);
    let conflict = |_b: Bot, _s: String, _p: String| {
        let k = n.fetch_add(1, Ordering::SeqCst);
        store.lock().unwrap().add_memory_item("a", MemoryKind::Fact, &format!("Typed {k}"), false).unwrap();
        std::future::ready(ok_reply(0))
    };
    let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, conflict).await;
    drop(guard);
    assert_eq!(out.end, End::GaveUp);
    settle(&c, "a", Why::AfterTurn, &out);
    after_turn_a(&store, &c, fail_reply).await.unwrap();
    assert_eq!((c.failure_count("a"), c.stopped("a")), (2, None));
    assert_clean_log(&[
        "memory a: compaction cancelled",
        "memory a: memory changed during the call, reading it again",
        "memory a: memory changed during the call again, trying at the next trigger",
    ]);
}

#[tokio::test]
async fn tc_005_22_rows_7_8_the_reason_text() {
    crate::store::take_memory_log();
    // Row 7: "usage limit reached\nretry later" × 3.
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..3 {
        after_turn_a(&store, &c, |_| Err("usage limit reached\nretry later".into())).await.unwrap();
    }
    assert_eq!(c.stopped("a").as_deref(), Some("Couldn't update memory: usage limit reached"));
    // Row 8: a 250-char one-line error E.
    let e: String = (0..250).map(|k| char::from(b'a' + (k % 26) as u8)).collect();
    let store = marked_store();
    let c = Compactions::default();
    for _ in 0..3 {
        let e = e.clone();
        after_turn_a(&store, &c, move |_| Err(e.clone())).await.unwrap();
    }
    let error = c.stopped("a").unwrap();
    let reason = error.strip_prefix("Couldn't update memory: ").expect("prefix");
    assert!(!error.contains('\n'));
    assert!(reason.chars().count() <= 200, "{}", reason.chars().count());
    assert!(reason.starts_with(&e[..199]));
    assert!(reason == format!("{}…", &e[..199]) || reason == &e[..199]);
    assert_clean_log(&["memory a: compaction failed (3/3): usage limit reached", "memory a: auto compaction stopped until restart"]);
}

// TC-005-23: one compaction per bot; delete, memory off and quit write nothing.

#[tokio::test]
async fn tc_005_23_rows_1_2_one_compaction_per_bot() {
    let store = store_of(&["x", "y"]);
    push(&store, "x", exchanges(10, 10));
    push(&store, "y", exchanges(10, 10));
    let c = Compactions::default();
    let held = after_turn_start(&store, &c, "x", None, true).expect("X starts");
    assert!(after_turn_start(&store, &c, "x", None, true).is_none(), "row 1: X again is skipped");
    let y = after_turn_start(&store, &c, "y", None, true).expect("row 2: Y runs too");
    let prompts = Mutex::new(Vec::new());
    let out = finish(&store, &c, held, Why::AfterTurn, &prompts, |_| Ok(canned())).await;
    assert_eq!(out.calls, 1, "1 summarizer call in total for X");
    drop(y);
}

#[tokio::test]
async fn tc_005_23_row_3_compaction_takes_no_runs_ticket() {
    // A real `Runs` (what `running_bots` lists and the typing indicator
    // follows) with Y busy, so the check below can fail. X's compaction is
    // held mid-call: X is never listed as running and has no run start
    // (so a flush has no cutoff). Desktop TC-005-04 checks the UI.
    let runs = crate::runs::Runs::default();
    runs.mark_running("y", 5);
    let store = store_of(&["x"]);
    push(&store, "x", exchanges(10, 10));
    let c = Compactions::default();
    let (guard, snap) = after_turn_start(&store, &c, "x", runs.started_at("x"), true).expect("X starts");
    let during: Mutex<Option<(Vec<String>, Option<i64>)>> = Mutex::new(None);
    let ask = |_b: Bot, _s: String, _p: String| {
        *during.lock().unwrap() = Some((runs.running(), runs.started_at("x")));
        std::future::ready(Ok::<Value, String>(canned()))
    };
    let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, ask).await;
    assert_eq!(out.calls, 1);
    assert_eq!(during.into_inner().unwrap(), Some((vec!["y".to_string()], None)), "X isn't running during its compaction");
    drop(guard);
}

/// Regression guard on the source text (not behaviour): the compaction code
/// never starts a run.
#[test]
fn tc_005_23_row_3_source_guard_memory_never_starts_a_run() {
    let src = include_str!("memory.rs");
    for needle in [["runs", ".start("].concat(), ["Runs", "::start"].concat()] {
        assert!(!src.contains(&needle), "{needle}");
    }
}

#[tokio::test]
async fn tc_005_23_rows_4_5_delete_or_memory_off_during_the_call() {
    for delete in [true, false] {
        let store = store_of(&["x"]);
        push(&store, "x", exchanges(10, 10));
        let c = Compactions::default();
        let (guard, snap) = after_turn_start(&store, &c, "x", None, true).unwrap();
        let ask = |_b: Bot, _s: String, _p: String| {
            let mut s = store.lock().unwrap();
            if delete {
                s.delete_bot("x").unwrap();
                c.cancel("x");
            } else {
                s.set_config("x", &AgentConfig { memory: false, ..AgentConfig::default() }).unwrap();
            }
            std::future::ready(Ok::<Value, String>(canned()))
        };
        let out = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, ask).await;
        drop(guard);
        assert!(matches!(out.end, End::Discarded(_) | End::Cancelled), "{out:?}");
        assert_eq!(settle(&c, "x", Why::AfterTurn, &out), None, "no error");
        assert_eq!((c.failure_count("x"), c.stopped("x")), (0, None), "not a failure");
        if delete {
            assert!(store.lock().unwrap().memory("x").is_err(), "no memory for a deleted bot");
        } else {
            let m = memory(&store, "x");
            assert_eq!((m.version, m.watermark_at, m.items.len()), (0, None, 0), "nothing written");
        }
    }
}

#[tokio::test]
async fn tc_005_23_row_6_quit_cancels_and_writes_nothing() {
    let store = store_of(&["x"]);
    push(&store, "x", exchanges(10, 10));
    let c = Compactions::default();
    let (guard, snap) = after_turn_start(&store, &c, "x", None, true).unwrap();
    let cancel = guard.cancel.clone();
    let ask = |_b: Bot, _s: String, _p: String| {
        let cancel = cancel.clone();
        async move {
            // The CLI call returns "stopped" once cancelled.
            cancel.notified().await;
            Err::<Value, String>(STOPPED.into())
        }
    };
    let run = compact_with(&store, snap, Why::AfterTurn, None, "t", &guard.cancelled, ask);
    let quitting = async {
        tokio::task::yield_now().await;
        quit(&c); // RunEvent::Exit
    };
    let (out, ()) = tokio::join!(run, quitting);
    drop(guard);
    assert_eq!(out.end, End::Cancelled, "the call is cancelled");
    assert_eq!(settle(&c, "x", Why::AfterTurn, &out), None);
    assert_eq!(c.failure_count("x"), 0, "not a failure");
    let m = memory(&store, "x");
    assert_eq!((m.version, m.watermark_at), (0, None), "nothing written");
    assert_eq!(store.lock().unwrap().pending_messages("x").unwrap().len(), 10, "still pending");
}

// TC-005-26: memory off, setup, /setup and team members. Team chats and a
// member's own chat: `store::tests::tc_005_26_team_chat_never_compacts_and_members_follow_idle_rules`.

#[tokio::test]
async fn tc_005_26_ineligible_bots_never_call() {
    for state in ["memory off", "setup pending", "editing"] {
        let store = store_of(&["a"]);
        push(&store, "a", (0..10).map(|k| user(NOW - 30 * MIN + k, &"a".repeat(800))).collect());
        {
            let s = store.lock().unwrap();
            match state {
                "memory off" => s.set_config("a", &AgentConfig { memory: false, ..AgentConfig::default() }).unwrap(),
                "setup pending" => s.set_setup("a", SetupState::Pending, None).unwrap(),
                _ => s.set_setup("a", SetupState::Done, Some(&crate::setup::Step::Description)).unwrap(),
            }
        }
        let c = Compactions::default();
        let before = memory(&store, "a");
        assert!(after_turn_start(&store, &c, "a", None, true).is_none(), "{state}: after-turn");
        assert!(idle_start(&store, &c, &[], NOW, IDLE_AFTER, true).is_none(), "{state}: idle tick");
        assert_eq!(flush_applies(&store, "a"), Ok(false), "{state}: flush resolves without a call");
        assert_eq!(memory(&store, "a"), before, "{state}: unchanged");
    }
}

#[test]
fn tc_005_26_source_guard_team_member_turns_never_start_an_after_turn_compaction() {
    // Regression guard on the source text (not behaviour): a member's turn
    // as a team task or an @mention runs through `agent::run_turn`, which
    // has no after-turn hook; only `agent::spawn`
    // (a bot's own chat turn) calls it, and only for a finished turn.
    let agent = include_str!("agent.rs");
    let teams = include_str!("teams.rs");
    let hook = ["memory::", "after_turn("].concat();
    assert_eq!(agent.matches(&hook).count(), 1);
    let spawn = agent.split("pub fn spawn(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(spawn.contains(&hook) && spawn.contains("compacts_after(&result)"));
    let run_turn = agent.split("pub async fn run_turn(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(!run_turn.contains("after_turn"));
    assert!(!teams.contains("after_turn") && !teams.contains("compacts_after") && !teams.contains("agent::spawn("));
    assert!(teams.contains("agent::run_turn("));
}
