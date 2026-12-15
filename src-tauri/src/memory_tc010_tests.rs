//! TASK-010 (time out background memory updates) unit tests, U1 to U8 of
//! plan B.4. They drive the Tauri-free cores the app runs (`after_turn_start`,
//! `idle_start`, `background_with`, `flush_with`, `settle`) on a real
//! in-memory `Store`, with a fake summarizer and a paused tokio clock.

use super::tc005_tests::{canned, exchanges, memory, push, revisions, set_watermark, store_of, user};
use super::*;
use std::pin::Pin;
use tokio::time::Instant;

const MIN: i64 = 60_000;

type Call = Pin<Box<dyn Future<Output = Result<Value, String>>>>;

/// Sets its flag when dropped: proves a call's future was dropped, which is
/// what kills the CLI child (`kill_on_drop`).
struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// What the fake summarizer does on one call.
enum Answer {
    /// Never answers (a hung CLI).
    Hang,
    /// Answers `Ok(value)` after `secs` seconds.
    After(u64, Value),
}

/// A fake summarizer that does `plan(call number from 1)`. `dropped` is set
/// once a hung call's future is dropped.
fn summarizer(dropped: Arc<AtomicBool>, plan: impl Fn(usize) -> Answer) -> impl FnMut(Bot, String, String) -> Call {
    let mut n = 0;
    move |_bot, _system, _prompt| {
        n += 1;
        match plan(n) {
            Answer::Hang => {
                let flag = DropFlag(dropped.clone());
                Box::pin(async move {
                    let _flag = flag;
                    std::future::pending::<Result<Value, String>>().await
                }) as Call
            }
            Answer::After(secs, value) => Box::pin(async move {
                tokio::time::sleep(Duration::from_secs(secs)).await;
                Ok(value)
            }) as Call,
        }
    }
}

fn hang(dropped: &Arc<AtomicBool>) -> impl FnMut(Bot, String, String) -> Call {
    summarizer(dropped.clone(), |_| Answer::Hang)
}

fn answers(secs: u64) -> impl FnMut(Bot, String, String) -> Call {
    summarizer(flag(), move |_| Answer::After(secs, canned()))
}

fn flag() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

/// Runs a started background compaction as `run` does, with the real
/// 120 s limit.
async fn background<F, Fut>(store: &Mutex<Store>, c: &Compactions, started: (Guard, Snapshot), why: Why, ask: F) -> Outcome
where
    F: FnMut(Bot, String, String) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let (guard, snap) = started;
    background_with(store, c, guard, snap, why, None, "today", BACKGROUND_CALL_TIMEOUT, ask).await
}

fn timed_out() -> End {
    End::Failed(BACKGROUND_TIMED_OUT.to_string())
}

fn pending_count(store: &Mutex<Store>, bot_id: &str) -> usize {
    pending(&store.lock().unwrap().pending_messages(bot_id).unwrap(), None).lines.len()
}

fn assert_logged(log: &[String], want: &str) {
    assert!(log.iter().any(|l| l == want), "missing log line {want:?} in {log:#?}");
}

// U1 (AC-1, AC-3).
#[tokio::test(start_paused = true)]
async fn tc_010_01_hung_after_turn_call_times_out_and_frees_the_slot() {
    crate::store::take_memory_log();
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(1_000, 10));
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).expect("due after a turn");
    let before = memory(&store, "a");
    let dropped = flag();

    let t0 = Instant::now();
    let out = background(&store, &c, started, Why::AfterTurn, hang(&dropped)).await;

    assert_eq!(t0.elapsed(), BACKGROUND_CALL_TIMEOUT, "ended at exactly 120 s");
    assert_eq!(out.calls, 1);
    assert_eq!(out.end, timed_out());
    assert!(dropped.load(Ordering::SeqCst), "the call was dropped (kill_on_drop stops the CLI)");
    assert_eq!(memory(&store, "a"), before, "summary, facts, version and watermark unchanged");
    assert_eq!(revisions(&store, "a"), 0, "no undo revision");
    assert_eq!(c.failure_count("a"), 1);
    assert_eq!(c.stopped("a"), None);
    assert!(!c.any_running(), "the slot is free");
    assert!(c.try_begin("a").is_some(), "the bot can be claimed again");
    let log = crate::store::take_memory_log();
    assert_logged(&log, "memory a: summarizer call timed out after 120 s");
    assert_logged(&log, "memory a: compaction failed (1/3): it took too long.");
}

// U2 (AC-1, AC-5).
#[tokio::test(start_paused = true)]
async fn tc_010_02_hung_idle_call_times_out_and_idle_backs_off() {
    let now = now_ms();
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(now - 20 * MIN, 2));
    let c = Compactions::default();
    let started = idle_start(&store, &c, &[], now, IDLE_AFTER, true).expect("idle due");
    let before = memory(&store, "a");
    let dropped = flag();

    let t0 = Instant::now();
    let out = background(&store, &c, started, Why::Idle, hang(&dropped)).await;
    assert_eq!(t0.elapsed(), BACKGROUND_CALL_TIMEOUT);
    assert_eq!((out.calls, out.end), (1, timed_out()));
    assert!(dropped.load(Ordering::SeqCst));
    assert!(!c.any_running());
    assert_eq!(memory(&store, "a"), before);
    assert_eq!(c.failure_count("a"), 1);

    // Idle waits 10 min after the failure, then picks the bot again.
    let failed_at = c.last_failure_at("a").expect("failure time recorded");
    assert!(idle_start(&store, &c, &[], failed_at + 5 * MIN, IDLE_AFTER, true).is_none(), "backoff at 5 min");
    let started = idle_start(&store, &c, &[], failed_at + 10 * MIN + 1, IDLE_AFTER, true).expect("retried after 10 min");
    assert_eq!(started.1.bot.id, "a");
    let out = background(&store, &c, started, Why::Idle, answers(0)).await;
    assert_eq!(out.end, End::Done);
    let after = memory(&store, "a");
    assert!(after.version > before.version, "memory written on the retry");
    assert_eq!(after.summary, "Canned summary.");
    assert_eq!(c.failure_count("a"), 0, "a success clears the count");
}

// U3 (AC-2).
#[tokio::test(start_paused = true)]
async fn tc_010_03_another_bots_idle_runs_once_the_hung_one_times_out() {
    let now = now_ms();
    let store = store_of(&["a", "b"]);
    // A is the quietest, so idle picks it first; B is idle-due and has 10
    // pending (also due after a turn).
    push(&store, "a", exchanges(now - 30 * MIN, 2));
    push(&store, "b", exchanges(now - 20 * MIN, 10));
    let c = Compactions::default();
    let started = idle_start(&store, &c, &[], now, IDLE_AFTER, true).expect("one idle start");
    assert_eq!(started.1.bot.id, "a");
    let (a_before, b_before) = (memory(&store, "a"), memory(&store, "b"));
    let dropped = flag();

    let t0 = Instant::now();
    let hung = background(&store, &c, started, Why::Idle, hang(&dropped));
    let control = async {
        tokio::time::sleep(Duration::from_secs(119)).await;
        assert!(idle_start(&store, &c, &[], now + 119_000, IDLE_AFTER, true).is_none(), "gate held while A hangs");
        let b_turn = after_turn_start(&store, &c, "b", None, true);
        assert!(b_turn.is_some(), "B's after-turn update is not blocked by A");
        drop(b_turn);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(!c.any_running(), "A's slot is free at 121 s");
        let started = idle_start(&store, &c, &[], now + 121_000, IDLE_AFTER, true).expect("B starts once A timed out");
        assert_eq!(started.1.bot.id, "b");
        background(&store, &c, started, Why::Idle, answers(0)).await
    };
    let (a_out, b_out) = tokio::join!(hung, control);

    assert_eq!(a_out.end, timed_out());
    assert_eq!(b_out.end, End::Done);
    assert_eq!(t0.elapsed(), Duration::from_secs(121));
    assert!(dropped.load(Ordering::SeqCst));
    assert_eq!(memory(&store, "a"), a_before, "A unchanged");
    assert_eq!(c.failure_count("a"), 1, "A's failure counted");
    assert!(memory(&store, "b").version > b_before.version, "B's memory written");
    assert_eq!(c.failure_count("b"), 0);
    assert!(!c.any_running());
}

// U4 (AC-4, AC-5).
#[tokio::test(start_paused = true)]
async fn tc_010_04_three_timeouts_stop_auto_with_the_reason() {
    let now = now_ms();
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(now - 20 * MIN, 10));
    let c = Compactions::default();
    let before = memory(&store, "a");

    for n in 1..=MAX_FAILURES {
        let started = after_turn_start(&store, &c, "a", None, true).unwrap_or_else(|| panic!("after-turn retries, try {n}"));
        let out = background(&store, &c, started, Why::AfterTurn, hang(&flag())).await;
        assert_eq!(out.end, timed_out(), "try {n}");
        assert_eq!(c.failure_count("a"), n);
        if n < MAX_FAILURES {
            assert_eq!(c.stopped("a"), None, "not stopped after {n}");
        }
    }
    assert_eq!(c.stopped("a"), Some("Couldn't update memory: it took too long.".to_string()));
    assert_eq!(memory(&store, "a"), before, "three timeouts wrote nothing");
    // T1 and T2 skip a stopped bot.
    assert!(after_turn_start(&store, &c, "a", None, true).is_none(), "after-turn skips");
    let failed_at = c.last_failure_at("a").unwrap();
    assert!(idle_start(&store, &c, &[], failed_at + 60 * MIN, IDLE_AFTER, true).is_none(), "idle skips");

    // Update now still works, and its success clears the stop.
    let r = flush_with(&store, &c, "a", Why::Flush, || None, "t", FLUSH_TIMEOUT, |_| answers(0)).await;
    assert_eq!(r, Ok(()));
    assert_eq!(c.stopped("a"), None);
    assert_eq!(c.failure_count("a"), 0);
    assert!(after_turn_start(&store, &c, "a", None, true).is_none(), "nothing pending any more");
}

// U5 (AC-6).
#[tokio::test(start_paused = true)]
async fn tc_010_05_a_call_under_the_limit_is_unaffected() {
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(1_000, 10));
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).expect("due");
    let before = memory(&store, "a");

    let t0 = Instant::now();
    let out = background(&store, &c, started, Why::AfterTurn, answers(119)).await;
    assert_eq!(t0.elapsed(), Duration::from_secs(119));
    assert_eq!((out.calls, out.end.clone()), (1, End::Done));
    let after = memory(&store, "a");
    assert_eq!(after.version, before.version + 1);
    assert_eq!(after.summary, "Canned summary.");
    assert_eq!(after.watermark_at, Some(1_009), "watermark moved to the last message");
    assert_eq!(c.failure_count("a"), 0);
    assert!(!c.any_running());
}

// U6 (AC-6, E1).
#[tokio::test(start_paused = true)]
async fn tc_010_06_cancel_during_a_hung_call_is_not_a_failure() {
    // (a) A CLI that obeys the cancel: the bot is deleted at 10 s.
    crate::store::take_memory_log();
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(1_000, 10));
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).expect("due");
    let cancel = started.0.cancel.clone();
    let obeys = move |_b: Bot, _s: String, _p: String| {
        let cancel = cancel.clone();
        Box::pin(async move {
            cancel.notified().await;
            Err::<Value, String>(STOPPED.to_string())
        }) as Call
    };
    let before = memory(&store, "a");
    let t0 = Instant::now();
    let run = background(&store, &c, started, Why::AfterTurn, obeys);
    let delete = async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        c.cancel("a");
    };
    let (out, ()) = tokio::join!(run, delete);
    assert_eq!(out.end, End::Cancelled);
    assert_eq!(t0.elapsed(), Duration::from_secs(10), "ends at the cancel, not at 120 s");
    assert_eq!(c.failure_count("a"), 0);
    assert!(!c.any_running());
    assert_eq!(memory(&store, "a"), before);
    let log = crate::store::take_memory_log();
    assert_logged(&log, "memory a: compaction cancelled");
    assert!(!log.iter().any(|l| l.contains("compaction failed")), "{log:#?}");

    // (b) A CLI that ignores the cancel: the app quits at 10 s, the limit
    // ends the call at 120 s, and it is still a cancel.
    let store = store_of(&["a"]);
    push(&store, "a", exchanges(1_000, 10));
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).expect("due");
    let dropped = flag();
    let t0 = Instant::now();
    let run = background(&store, &c, started, Why::AfterTurn, hang(&dropped));
    let quit_at_10 = async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        quit(&c);
    };
    let (out, ()) = tokio::join!(run, quit_at_10);
    assert_eq!(out.end, End::Cancelled);
    assert_eq!(t0.elapsed(), BACKGROUND_CALL_TIMEOUT);
    assert!(dropped.load(Ordering::SeqCst));
    assert_eq!(c.failure_count("a"), 0, "a cancel is never counted");
    assert!(!c.any_running());
    assert_eq!(revisions(&store, "a"), 0);
}

// U7 (AC-3, E2).
#[tokio::test(start_paused = true)]
async fn tc_010_07_timeout_on_a_later_chunk_keeps_earlier_chunks() {
    let store = store_of(&["a"]);
    set_watermark(&store, "a", 1);
    // 21 messages of 1,500 rendered chars: 19 fit one call, 2 are left.
    push(&store, "a", (0..21).map(|k| user(10 + k, &"a".repeat(1_494))).collect());
    let revs_before = revisions(&store, "a");
    let c = Compactions::default();
    let started = after_turn_start(&store, &c, "a", None, true).expect("due");
    let dropped = flag();
    let ask = summarizer(dropped.clone(), |n| if n == 1 { Answer::After(0, canned()) } else { Answer::Hang });

    let t0 = Instant::now();
    let out = background(&store, &c, started, Why::AfterTurn, ask).await;
    assert_eq!(t0.elapsed(), BACKGROUND_CALL_TIMEOUT);
    assert_eq!(out.calls, 2);
    assert_eq!(out.end, timed_out());
    assert_eq!(out.to, out.from + 1, "only chunk 1 was written");
    assert!(dropped.load(Ordering::SeqCst));
    let after = memory(&store, "a");
    assert_eq!(after.watermark_at, Some(28), "watermark at chunk 1's last message");
    assert_eq!(after.summary, "Canned summary.");
    assert_eq!(revisions(&store, "a"), revs_before + 1);
    assert_eq!(pending_count(&store, "a"), 2, "chunk 2 still pending");
    assert_eq!(c.failure_count("a"), 1);
    assert!(!c.any_running());
}

// U8 (AC-4, AC-6).
#[test]
fn tc_010_08_texts_and_limits() {
    assert_eq!(BACKGROUND_CALL_TIMEOUT, Duration::from_secs(120));
    assert_eq!(FLUSH_TIMEOUT, Duration::from_secs(60), "flush unchanged");
    assert_eq!(update_failed(BACKGROUND_TIMED_OUT), "Couldn't update memory: it took too long.");
    assert_eq!(failure_reason(BACKGROUND_TIMED_OUT), BACKGROUND_TIMED_OUT);
    if std::env::var("KBOT_MEMORY_CALL_SECS").is_err() {
        assert_eq!(call_timeout(), BACKGROUND_CALL_TIMEOUT);
    }
}
