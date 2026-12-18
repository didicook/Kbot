//! Emails in scheduled jobs (TASK-021): what a job with a Gmail feed reads
//! before each run, and the texts it shows.
//!
//! The reading itself is TASK-020's `Gmail::recent`, passed in as a closure so
//! the decision (`fetch`) is unit tested without a network. `agent::run` calls
//! it before the job's header line, then runs, skips or posts the error line.

use std::future::Future;

use crate::gmail::{self, Email, EmailBatch, GmailError};
use crate::models::{GmailFeed, Message, MessageBody};
use crate::store::Store;

/// Characters of the whole `<emails>` block a run's prompt may carry (A3 rule 2).
pub const MAX_JOB_EMAIL_CHARS: usize = 120_000;
/// "Since the last run" before any search counted: the last 24 hours.
pub const FIRST_RUN_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

/// A5: Gmail isn't connected (also Sign-in expired, or refused during the read).
pub const NOT_CONNECTED_LINE: &str = "Couldn't read Gmail: connect it again in Kbot Settings \u{203a} Connectors.";
/// A5: no connection, DNS failure or timeout.
pub const OFFLINE_LINE: &str = "Couldn't read Gmail: no internet connection.";
/// A3 rule 3: "Run now" found no emails (scheduled runs stay silent).
pub const NO_EMAILS: &str = "No emails matched, so the job didn't run.";

/// The system line for a read that failed (A5). No text ever holds a token,
/// a client secret or an email's content (`GmailError`'s own rule).
pub fn error_line(e: &GmailError) -> String {
    match e {
        GmailError::NotConnected => NOT_CONNECTED_LINE.into(),
        GmailError::Offline => OFFLINE_LINE.into(),
        other => format!("Couldn't read Gmail: {other}"),
    }
}

/// "1 email" or "12 emails".
pub fn count_text(n: usize) -> String {
    match n {
        1 => "1 email".into(),
        n => format!("{n} emails"),
    }
}

/// "1 more email was left out." or "3 more emails were left out."
pub fn left_out_line(n: usize) -> String {
    match n {
        1 => "1 more email was left out.".into(),
        n => format!("{n} more emails were left out."),
    }
}

/// The search text for one run; `now_ms` is when it is sent. "Since the last
/// run" adds `after:<seconds>` of the last search that counted
/// (`bots.gmail_after`), or of 24 hours ago when there is none.
pub fn query(feed: &GmailFeed, gmail_after: Option<i64>, now_ms: i64) -> String {
    let text = feed.query.trim();
    if !feed.since_last_run {
        return text.to_string();
    }
    let after_ms = gmail_after.unwrap_or(now_ms - FIRST_RUN_WINDOW_MS);
    format!("{text} after:{}", after_ms.div_euclid(1000)).trim().to_string()
}

/// Where "since the last run" searches from for this attempt (A3 rule 4):
/// `bots.gmail_after`, or, when the job never searched, 24 hours before this
/// first attempt, saved before the search. So a first attempt that ends in a
/// Gmail error, a failed or stopped run, or an app restart is retried from
/// the same time, not from 24 hours before the retry. Only a run that got its
/// emails and answered, or a search that matched nothing, moves it on.
/// Other feeds don't search from it, so nothing is saved for them. A read
/// error counts as never searched and saves nothing (logged).
pub fn window_start(store: &Store, bot_id: &str, feed: &GmailFeed, now_ms: i64) -> Option<i64> {
    let saved = match store.gmail_after(bot_id) {
        Ok(saved) => saved,
        Err(e) => {
            eprintln!("gmail {bot_id}: couldn't read when the job last searched: {e}");
            return None;
        }
    };
    if saved.is_some() || !feed.since_last_run {
        return saved;
    }
    let start = now_ms - FIRST_RUN_WINDOW_MS;
    if let Err(e) = store.set_gmail_after(bot_id, Some(start)) {
        eprintln!("gmail {bot_id}: saving where the first search starts failed: {e}");
    }
    Some(start)
}

/// Keeps the newest emails (the input is newest first) whose rendered
/// `<emails>` block stays within `MAX_JOB_EMAIL_CHARS` chars, always at least
/// one (decision J13). Returns them, in order, and how many were left out.
pub fn fit(mut emails: Vec<Email>) -> (Vec<Email>, usize) {
    let total = emails.len();
    if total <= 1 {
        return (emails, 0);
    }
    // The block is its frame plus each email's part, so each part is measured once.
    let frame = chars(&gmail::render_emails(&[])) - chars("(no emails)\n");
    let mut size = frame;
    let mut keep = 0;
    for email in &emails {
        let part = chars(&gmail::render_emails(std::slice::from_ref(email))) - frame;
        if keep > 0 && size + part > MAX_JOB_EMAIL_CHARS {
            break;
        }
        size += part;
        keep += 1;
    }
    emails.truncate(keep);
    // The real render is the rule; trim further if it ever disagrees.
    while emails.len() > 1 && chars(&gmail::render_emails(&emails)) > MAX_JOB_EMAIL_CHARS {
        emails.pop();
    }
    let left_out = total - emails.len();
    (emails, left_out)
}

fn chars(s: &str) -> usize {
    s.chars().count()
}

/// What goes after the job's task in its prompt: the search, the `<emails>`
/// block (which starts with the untrusted-email notice), then what was left out.
pub fn prompt_part(query: &str, kept: &[Email], left_out: usize, more: bool, max: u32) -> String {
    let mut part = format!("Emails for this run, newest first (Gmail search: {query}):\n\n{}", gmail::render_emails(kept));
    if left_out > 0 {
        part += &format!("\n{}", left_out_line(left_out));
    }
    if more {
        part += &format!("\nMore emails matched; this job reads at most {max}.");
    }
    part
}

/// One run's emails, decided before anything is posted.
#[derive(Debug, Clone, PartialEq)]
pub enum JobEmails {
    /// Run with this prompt part; `count` for the system line; `searched_at`
    /// becomes the watermark once the run finishes.
    Ready { part: String, count: usize, searched_at: i64 },
    /// Nothing matched: don't run; `searched_at` becomes the watermark.
    Empty { searched_at: i64 },
    /// Don't run; post this line (A5).
    Failed(String),
}

/// Reads one run's emails. `recent` is `Gmail::recent` bound to the app's
/// `Access` (a stub in tests); it gets the search text and the clamped `max`.
pub async fn fetch<F, Fut>(feed: &GmailFeed, gmail_after: Option<i64>, now_ms: i64, recent: F) -> JobEmails
where
    F: FnOnce(String, u32) -> Fut,
    Fut: Future<Output = Result<EmailBatch, GmailError>>,
{
    let q = query(feed, gmail_after, now_ms);
    let max = feed.max.clamp(1, gmail::MAX_RESULTS);
    match recent(q.clone(), max).await {
        Err(e) => JobEmails::Failed(error_line(&e)),
        Ok(batch) if batch.emails.is_empty() => JobEmails::Empty { searched_at: now_ms },
        Ok(batch) => {
            let (kept, left_out) = fit(batch.emails);
            JobEmails::Ready { part: prompt_part(&q, &kept, left_out, batch.more, max), count: kept.len(), searched_at: now_ms }
        }
    }
}

/// Whether `line` is already the bot's latest chat message, so posting it
/// again would only repeat it (decision J2).
pub fn is_repeat(last: Option<&Message>, line: &str) -> bool {
    matches!(last.map(|m| &m.body), Some(MessageBody::System { text }) if text == line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn email(id: &str, text: &str) -> Email {
        Email {
            id: id.into(),
            thread_id: format!("t-{id}"),
            from: "Alice <alice@example.com>".into(),
            to: "me@example.com".into(),
            subject: format!("Subject {id}"),
            date: "2026-12-19 08:00 UTC".into(),
            internal_date_ms: 0,
            label_ids: vec!["INBOX".into(), "UNREAD".into()],
            text: text.into(),
            cut_chars: 0,
            attachments: Vec::new(),
        }
    }

    fn feed(query: &str, since_last_run: bool, max: u32) -> GmailFeed {
        GmailFeed { query: query.into(), since_last_run, max }
    }

    /// U3.
    #[test]
    fn query_for_each_choice() {
        let now = 1_734_600_000_000;
        let unread = GmailFeed::default();
        assert_eq!(query(&unread, Some(1_734_500_000_123), now), "is:unread after:1734500000");
        assert_eq!(query(&unread, None, now), format!("is:unread after:{}", (now - FIRST_RUN_WINDOW_MS) / 1000));
        assert_eq!(query(&unread, None, now), "is:unread after:1734513600");
        assert_eq!(query(&feed("newer_than:1d", false, 25), Some(1), now), "newer_than:1d", "the watermark only counts with since");
        assert_eq!(query(&feed("  from:a  ", false, 25), None, now), "from:a");
        assert_eq!(query(&feed("", true, 25), Some(1_734_500_000_999), now), "after:1734500000");
        assert_eq!(query(&feed("  is:unread ", true, 25), Some(2_000), now), "is:unread after:2");
    }

    /// U4.
    #[test]
    fn fit_keeps_newest_within_120k() {
        let big: Vec<Email> = (0..100).map(|i| email(&format!("m{i}"), &"x".repeat(8_000))).collect();
        let (kept, left_out) = fit(big.clone());
        let n = kept.len();
        assert!(n > 1 && n < 100, "{n}");
        assert_eq!(left_out, 100 - n);
        assert!(chars(&gmail::render_emails(&kept)) <= MAX_JOB_EMAIL_CHARS);
        assert!(chars(&gmail::render_emails(&big[..n + 1])) > MAX_JOB_EMAIL_CHARS, "the largest prefix that fits");
        let ids: Vec<_> = kept.iter().map(|e| e.id.clone()).collect();
        let newest: Vec<_> = (0..n).map(|i| format!("m{i}")).collect();
        assert_eq!(ids, newest, "the newest, in order");

        let small = vec![email("a", "hi"), email("b", "there"), email("c", "!")];
        let (kept, left_out) = fit(small);
        assert_eq!((kept.len(), left_out), (3, 0));

        // One email always stays, even if it were over the limit.
        let (kept, left_out) = fit(vec![email("huge", &"y".repeat(MAX_JOB_EMAIL_CHARS + 10))]);
        assert_eq!((kept.len(), left_out), (1, 0));
        let (kept, left_out) = fit(vec![email("huge", &"y".repeat(MAX_JOB_EMAIL_CHARS + 10)), email("b", "b")]);
        assert_eq!((kept.len(), left_out, kept[0].id.as_str()), (1, 1, "huge"));
        assert_eq!(fit(Vec::new()).0.len(), 0);

        // Non-ASCII text counts characters, not bytes.
        let wide: Vec<Email> = (0..20).map(|i| email(&format!("w{i}"), &"é".repeat(7_000))).collect();
        let (kept, _) = fit(wide.clone());
        assert!(chars(&gmail::render_emails(&kept)) <= MAX_JOB_EMAIL_CHARS);
        assert!(chars(&gmail::render_emails(&wide[..kept.len() + 1])) > MAX_JOB_EMAIL_CHARS);
    }

    /// U5.
    #[test]
    fn prompt_part_texts() {
        let kept = vec![email("a", "Hello")];
        let part = prompt_part("is:unread after:1734500000", &kept, 0, false, 25);
        let head = format!(
            "Emails for this run, newest first (Gmail search: is:unread after:1734500000):\n\n<emails>\n{}\n",
            gmail::UNTRUSTED_NOTICE
        );
        assert!(part.starts_with(&head), "{part}");
        assert!(part.ends_with("</emails>"), "nothing after the block: {part}");
        assert!(part.contains("subject=\"Subject a\"") && part.contains("Hello"));

        let one = prompt_part("q", &kept, 1, false, 25);
        assert!(one.ends_with("</emails>\n1 more email was left out."), "{one}");
        let many = prompt_part("q", &kept, 7, false, 25);
        assert!(many.ends_with("</emails>\n7 more emails were left out."), "{many}");
        let more = prompt_part("q", &kept, 0, true, 50);
        assert!(more.ends_with("</emails>\nMore emails matched; this job reads at most 50."), "{more}");
        let both = prompt_part("q", &kept, 2, true, 10);
        assert!(both.ends_with("\n2 more emails were left out.\nMore emails matched; this job reads at most 10."), "{both}");

        assert_eq!(count_text(1), "1 email");
        assert_eq!(count_text(12), "12 emails");
        assert_eq!(left_out_line(1), "1 more email was left out.");
        assert_eq!(left_out_line(3), "3 more emails were left out.");
    }

    /// U6.
    #[test]
    fn error_lines_exact() {
        let rows = [
            (GmailError::NotConnected, "Couldn't read Gmail: connect it again in Kbot Settings \u{203a} Connectors.".to_string()),
            (GmailError::Offline, "Couldn't read Gmail: no internet connection.".to_string()),
            (
                GmailError::ApiDisabled("my-kbot-123".into()),
                "Couldn't read Gmail: Turn on the Gmail API in your Google Cloud project: \
                 https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=my-kbot-123"
                    .to_string(),
            ),
            (
                GmailError::BadQuery("Invalid query".into()),
                "Couldn't read Gmail: Gmail didn't accept the search: Invalid query".to_string(),
            ),
            (GmailError::RateLimited, "Couldn't read Gmail: Gmail is busy right now. Try again in a minute.".to_string()),
            (GmailError::Google("HTTP 503".into()), "Couldn't read Gmail: Google returned an error: HTTP 503".to_string()),
            (
                GmailError::Google("PERMISSION_DENIED".into()),
                "Couldn't read Gmail: Google returned an error: PERMISSION_DENIED".to_string(),
            ),
            (
                GmailError::Other("Google doesn't recognize this client. Import the JSON again.".into()),
                "Couldn't read Gmail: Google doesn't recognize this client. Import the JSON again.".to_string(),
            ),
        ];
        for (e, want) in rows {
            assert_eq!(error_line(&e), want, "{e:?}");
            assert!(!error_line(&e).contains('\n'));
        }
        assert_eq!(NOT_CONNECTED_LINE, "Couldn't read Gmail: connect it again in Kbot Settings › Connectors.");
        assert_eq!(NO_EMAILS, "No emails matched, so the job didn't run.");
    }

    /// U7.
    #[test]
    fn fetch_decides() {
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let now = 1_734_600_000_000;
        let asked = RefCell::new(Vec::<(String, u32)>::new());
        let stub = |result: Result<EmailBatch, GmailError>| {
            let asked = &asked;
            move |q: String, max: u32| {
                asked.borrow_mut().push((q, max));
                std::future::ready(result)
            }
        };
        let unread = GmailFeed::default();

        let failed = rt.block_on(fetch(&unread, Some(1_734_500_000_000), now, stub(Err(GmailError::Offline))));
        assert_eq!(failed, JobEmails::Failed(OFFLINE_LINE.into()));
        assert_eq!(asked.borrow()[0], ("is:unread after:1734500000".to_string(), 25));

        let empty = rt.block_on(fetch(&unread, None, now, stub(Ok(EmailBatch { emails: Vec::new(), more: false }))));
        assert_eq!(empty, JobEmails::Empty { searched_at: now });

        let batch = EmailBatch { emails: vec![email("b", "newer"), email("a", "older")], more: true };
        let custom = feed("from:boss", false, 10);
        let JobEmails::Ready { part, count, searched_at } = rt.block_on(fetch(&custom, Some(5), now, stub(Ok(batch)))) else {
            panic!("expected Ready")
        };
        assert_eq!((count, searched_at), (2, now));
        assert!(part.starts_with("Emails for this run, newest first (Gmail search: from:boss):\n\n<emails>\n"));
        assert!(part.find("Subject b").unwrap() < part.find("Subject a").unwrap(), "newest first");
        assert!(part.ends_with("More emails matched; this job reads at most 10."));
        assert_eq!(asked.borrow()[2], ("from:boss".to_string(), 10));

        // `max` is clamped to what the reader asks for.
        let _ = rt.block_on(fetch(&feed("x", false, 500), None, now, stub(Err(GmailError::RateLimited))));
        let _ = rt.block_on(fetch(&feed("x", false, 0), None, now, stub(Err(GmailError::NotConnected))));
        assert_eq!(asked.borrow()[3].1, 100);
        assert_eq!(asked.borrow()[4].1, 1);
    }

    fn job_bot(id: &str) -> crate::models::Bot {
        use crate::models::{AgentConfig, Avatar, Bot, BotIcon, Schedule, SetupState};
        let schedule = Schedule { gmail: Some(GmailFeed::default()), ..Schedule::default() };
        Bot {
            id: id.into(),
            name: format!("Bot {id}"),
            avatar: Avatar::Icon { icon: BotIcon::Happy, color: "#ff8800".into() },
            pinned: false,
            updated_at: 1,
            preview: String::new(),
            setup_state: SetupState::Done,
            config: AgentConfig { schedule: Some(schedule), ..AgentConfig::default() },
            last_run_at: None,
            editing: false,
            unread: false,
            tags: Vec::new(),
            team_id: None,
            team_role: String::new(),
        }
    }

    /// Review r1 finding 1: with no run that counted yet, the first attempt's
    /// window is saved before it searches, so a Gmail error, a failed or
    /// stopped run, or a restart (the next attempt reads the same database)
    /// is retried from the first attempt's window, not from 24 hours before
    /// the retry. Only a search that counted moves it on.
    #[test]
    fn first_window_kept_across_failed_attempts() {
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(job_bot("j")).unwrap();
        let unread = GmailFeed::default();
        let monday = 1_734_595_200_000; // first attempt, Monday 08:00
        let tuesday = monday + 24 * 60 * 60 * 1000; // the next scheduled attempt
        let first = monday - FIRST_RUN_WINDOW_MS; // Sunday 08:00
        let asked = RefCell::new(Vec::<String>::new());
        let stub = |result: Result<EmailBatch, GmailError>| {
            let asked = &asked;
            move |q: String, _max: u32| {
                asked.borrow_mut().push(q);
                std::future::ready(result)
            }
        };

        // Monday: never searched, so the window starts 24 h back and is saved first.
        assert_eq!(store.gmail_after("j"), Ok(None));
        let after = window_start(&store, "j", &unread, monday);
        assert_eq!(after, Some(first));
        assert_eq!(store.gmail_after("j"), Ok(Some(first)), "saved before the search");
        let failed = rt.block_on(fetch(&unread, after, monday, stub(Err(GmailError::Offline))));
        assert_eq!(failed, JobEmails::Failed(OFFLINE_LINE.into()));
        assert_eq!(asked.borrow()[0], format!("is:unread after:{}", first / 1000));

        // A failed or stopped run (it got its emails, but nothing counted) keeps it too.
        let later = monday + 60 * 60 * 1000;
        let after = window_start(&store, "j", &unread, later);
        assert_eq!(after, Some(first), "not 24 h before {later}");
        let ready = rt.block_on(fetch(&unread, after, later, stub(Ok(EmailBatch { emails: vec![email("a", "x")], more: false }))));
        assert!(matches!(ready, JobEmails::Ready { searched_at, .. } if searched_at == later));
        assert_eq!(store.gmail_after("j"), Ok(Some(first)), "the run never finished, so nothing moved");

        // Tuesday's recovery still searches from Sunday 08:00, Sunday's emails included.
        let after = window_start(&store, "j", &unread, tuesday);
        assert_eq!(after, Some(first));
        let JobEmails::Ready { searched_at, .. } =
            rt.block_on(fetch(&unread, after, tuesday, stub(Ok(EmailBatch { emails: vec![email("s", "Sunday")], more: false }))))
        else {
            panic!("expected Ready")
        };
        assert_eq!(asked.borrow()[2], format!("is:unread after:{}", first / 1000));
        assert_ne!(asked.borrow()[2], format!("is:unread after:{}", (tuesday - FIRST_RUN_WINDOW_MS) / 1000));

        // The run answered (agent.rs commits `searched_at`): the next one starts there.
        store.set_gmail_after("j", Some(searched_at)).unwrap();
        assert_eq!(window_start(&store, "j", &unread, tuesday + 1_000), Some(tuesday));

        // Emails turned off and on again (`update_bot_config` clears it): the
        // next first attempt saves its own window, which then holds the same way.
        store.set_gmail_after("j", None).unwrap();
        let wednesday = tuesday + 24 * 60 * 60 * 1000;
        assert_eq!(window_start(&store, "j", &unread, wednesday), Some(wednesday - FIRST_RUN_WINDOW_MS));
        assert_eq!(window_start(&store, "j", &unread, wednesday + 5_000), Some(wednesday - FIRST_RUN_WINDOW_MS));

        // Other feeds don't search from it: nothing is saved for them.
        store.insert_bot(job_bot("c")).unwrap();
        assert_eq!(window_start(&store, "c", &feed("from:boss", false, 25), monday), None);
        assert_eq!(store.gmail_after("c"), Ok(None));
        // A read error counts as never searched and saves nothing.
        assert_eq!(window_start(&store, "nobody", &unread, monday), None);
    }

    /// U14.
    #[test]
    fn repeat_error_not_posted() {
        let line = OFFLINE_LINE;
        let system = |text: &str| Message::new(MessageBody::System { text: text.into() });
        assert!(is_repeat(Some(&system(line)), line), "the same line");
        assert!(!is_repeat(Some(&system(NOT_CONNECTED_LINE)), line), "a different line");
        assert!(!is_repeat(Some(&Message::new(MessageBody::agent(line))), line), "an agent message in between");
        assert!(!is_repeat(Some(&Message::new(MessageBody::User { text: line.into() })), line));
        assert!(!is_repeat(None, line), "an empty chat");
    }
}
