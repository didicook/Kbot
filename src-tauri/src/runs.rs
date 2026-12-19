//! Which bots are busy. A bot runs one thing at a time (a reply, a daily job
//! or an onboarding step that asks Claude); `kbot://run` tells the UI so it
//! can show a typing indicator and a Stop button.
//!
//! Every run also gets a secret for Kbot's MCP server (TASK-022): the bot's
//! CLI sends it as `Authorization: Bearer <secret>` to use the Gmail tools.
//! Only its SHA-256 is kept, and it stops working when the run ends.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore as _;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::sync::Notify;

use crate::events;
use crate::AppState;

#[derive(Default)]
pub struct Runs {
    active: Mutex<HashMap<String, Active>>,
    /// SHA-256(run secret) → what it grants (TASK-022). Only hashes are kept.
    grants: Mutex<HashMap<[u8; 32], Arc<RunGrant>>>,
}

/// A chat run (a reply, an onboarding step, a team turn…) or a scheduled
/// job ("Run now" too). Sets how many emails the run may read (TASK-022 A5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunKind {
    Chat,
    Job,
}

impl RunKind {
    /// Distinct emails the Gmail tools may return in one run.
    pub fn email_limit(self) -> usize {
        match self {
            Self::Chat => 50,
            Self::Job => 100,
        }
    }
}

/// What a run secret grants (TASK-022). Shared with the MCP server; lives as
/// long as the run (an in-flight tool call may hold it a little longer).
#[derive(Debug)]
pub struct RunGrant {
    pub bot_id: String,
    pub kind: RunKind,
    /// Distinct email ids read in this run (A5).
    read: Mutex<HashSet<String>>,
}

/// What `RunGrant::take` allowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Taken {
    /// How many ids, counted from the end (newest), may be shown.
    pub kept: usize,
    /// Older ids were left out because the budget ran out.
    pub cut: bool,
    /// Distinct emails read in this run afterwards.
    pub used: usize,
}

impl RunGrant {
    pub fn new(bot_id: &str, kind: RunKind) -> Self {
        Self { bot_id: bot_id.to_string(), kind, read: Mutex::default() }
    }

    /// Distinct emails read so far.
    pub fn used(&self) -> usize {
        self.read.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    /// Takes as many of `ids` (oldest first, newest LAST) as the budget
    /// allows, newest first: an id already read is free; a new one is taken
    /// while fewer than `limit` are read. Stops at the first new id that
    /// doesn't fit, so everything older is cut. Decided under one lock, so
    /// calls at the same time never read more than `limit` together.
    pub fn take(&self, ids: &[&str], limit: usize) -> Taken {
        let mut read = self.read.lock().unwrap_or_else(|e| e.into_inner());
        let mut new: Vec<&str> = Vec::new();
        let mut kept = 0;
        let mut cut = false;
        for id in ids.iter().rev() {
            if !read.contains(*id) && !new.contains(id) {
                if read.len() + new.len() >= limit {
                    cut = true;
                    break;
                }
                new.push(id);
            }
            kept += 1;
        }
        read.extend(new.into_iter().map(str::to_string));
        Taken { kept, cut, used: read.len() }
    }
}

struct Active {
    cancel: Arc<Notify>,
    input: UnboundedSender<String>,
    /// When the run claimed the bot (ms). Messages from then on may still be
    /// streaming, so memory compaction leaves them for later (TASK-005).
    started_at: i64,
}

/// Held for the duration of a run; dropping it marks the bot idle again.
pub struct Ticket {
    app: AppHandle,
    pub bot_id: String,
    /// Notified by `cancel_run`.
    pub cancel: Arc<Notify>,
    /// Lines for the running Claude Code's stdin, from `Runs::send`.
    pub input: tokio::sync::Mutex<UnboundedReceiver<String>>,
    /// `Authorization: Bearer` value for Kbot's MCP server (TASK-022);
    /// TASK-023 passes it to the CLI. Never logged.
    #[cfg_attr(not(feature = "e2e"), allow(dead_code))]
    pub mcp_secret: String,
    secret_hash: [u8; 32],
}

/// A bot claimed by `Runs::claim`: everything a `Ticket` needs but the app.
struct Claim {
    cancel: Arc<Notify>,
    receiver: UnboundedReceiver<String>,
    secret: String,
    hash: [u8; 32],
}

impl Runs {
    /// Marks `bot_id` busy for a chat run, or returns `None` if it already is.
    pub fn start(&self, app: &AppHandle, bot_id: &str) -> Option<Ticket> {
        self.start_as(app, bot_id, RunKind::Chat)
    }

    /// `start` for a scheduled job or "Run now" (a bigger email budget).
    pub fn start_job(&self, app: &AppHandle, bot_id: &str) -> Option<Ticket> {
        self.start_as(app, bot_id, RunKind::Job)
    }

    fn start_as(&self, app: &AppHandle, bot_id: &str, kind: RunKind) -> Option<Ticket> {
        let Claim { cancel, receiver, secret, hash } = self.claim(bot_id, kind)?;
        events::run(app, bot_id, true);
        Some(Ticket {
            app: app.clone(),
            bot_id: bot_id.to_string(),
            cancel,
            input: tokio::sync::Mutex::new(receiver),
            mcp_secret: secret,
            secret_hash: hash,
        })
    }

    /// Marks `bot_id` busy and makes the run's secret, or `None` if the bot
    /// is busy: the secret is made only once the bot is claimed.
    fn claim(&self, bot_id: &str, kind: RunKind) -> Option<Claim> {
        let cancel = Arc::new(Notify::new());
        let (input, receiver) = mpsc::unbounded_channel();
        let mut active = self.active.lock().unwrap();
        if active.contains_key(bot_id) {
            return None;
        }
        let started_at = chrono::Utc::now().timestamp_millis();
        active.insert(bot_id.to_string(), Active { cancel: cancel.clone(), input, started_at });
        let (secret, hash) = self.register(bot_id, kind);
        Some(Claim { cancel, receiver, secret, hash })
    }

    /// A new secret for a run of `bot_id`: 32 random bytes from the OS's
    /// secure generator as 43 base64url characters, and its SHA-256, which
    /// is all that is kept.
    pub(crate) fn register(&self, bot_id: &str, kind: RunKind) -> (String, [u8; 32]) {
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        let secret = URL_SAFE_NO_PAD.encode(bytes);
        let hash = hash_secret(&secret);
        self.grants.lock().unwrap_or_else(|e| e.into_inner()).insert(hash, Arc::new(RunGrant::new(bot_id, kind)));
        (secret, hash)
    }

    /// The secret stops working.
    pub(crate) fn release(&self, hash: &[u8; 32]) {
        self.grants.lock().unwrap_or_else(|e| e.into_inner()).remove(hash);
    }

    /// The live grant for a presented secret, or `None`. Looked up by hash,
    /// so the secret's bytes are never compared one by one.
    pub fn grant(&self, secret: &str) -> Option<Arc<RunGrant>> {
        self.grants.lock().unwrap_or_else(|e| e.into_inner()).get(&hash_secret(secret)).cloned()
    }

    pub fn cancel(&self, bot_id: &str) -> bool {
        match self.active.lock().unwrap().get(bot_id) {
            Some(active) => {
                // Stores a permit, so a run that isn't waiting yet still sees it.
                active.cancel.notify_one();
                true
            }
            None => false,
        }
    }

    /// Queues a line for the bot's running Claude Code (e.g. an answer to a
    /// permission request). `false` if the bot isn't running.
    pub fn send(&self, bot_id: &str, line: String) -> bool {
        self.active.lock().unwrap().get(bot_id).is_some_and(|active| active.input.send(line).is_ok())
    }

    /// When the bot's current run started (ms), or `None` when it is idle.
    pub fn started_at(&self, bot_id: &str) -> Option<i64> {
        self.active.lock().unwrap().get(bot_id).map(|active| active.started_at)
    }

    pub fn running(&self) -> Vec<String> {
        self.active.lock().unwrap().keys().cloned().collect()
    }

    /// Marks `bot_id` busy without an app or a ticket (tests only).
    #[cfg(test)]
    pub fn mark_running(&self, bot_id: &str, started_at: i64) {
        let (input, _) = mpsc::unbounded_channel();
        self.active.lock().unwrap().insert(bot_id.to_string(), Active { cancel: Arc::new(Notify::new()), input, started_at });
    }
}

fn hash_secret(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let runs = &self.app.state::<AppState>().runs;
        // The secret dies before the UI hears the run ended.
        runs.release(&self.secret_hash);
        runs.active.lock().unwrap().remove(&self.bot_id);
        events::run(&self.app, &self.bot_id, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_base64url(s: &str) -> bool {
        s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    }

    // M1 (AC-9)
    #[test]
    fn secrets_are_random_and_released() {
        let runs = Runs::default();
        let (a, hash_a) = runs.register("bot-a", RunKind::Chat);
        let (b, _) = runs.register("bot-b", RunKind::Job);
        assert_ne!(a, b);
        for s in [&a, &b] {
            assert_eq!(s.len(), 43, "{s}");
            assert!(is_base64url(s), "{s}");
            assert_eq!(URL_SAFE_NO_PAD.decode(s).unwrap().len(), 32);
        }
        let grant = runs.grant(&a).unwrap();
        assert_eq!((grant.bot_id.as_str(), grant.kind), ("bot-a", RunKind::Chat));
        let grant = runs.grant(&b).unwrap();
        assert_eq!((grant.bot_id.as_str(), grant.kind), ("bot-b", RunKind::Job));
        // Wrong, cut short, empty.
        assert!(runs.grant("not-a-secret").is_none());
        assert!(runs.grant(&a[..42]).is_none());
        assert!(runs.grant("").is_none());
        // Only 32-byte hashes are kept, never the secret.
        {
            let grants = runs.grants.lock().unwrap();
            assert_eq!(grants.len(), 2);
            assert!(grants.contains_key(&hash_a));
            assert_eq!(hash_a, <[u8; 32]>::from(Sha256::digest(a.as_bytes())));
        }
        runs.release(&hash_a);
        assert!(runs.grant(&a).is_none());
        assert!(runs.grant(&b).is_some());
        // Many secrets: all different.
        let many: HashSet<String> = (0..200).map(|_| runs.register("bot-a", RunKind::Chat).0).collect();
        assert_eq!(many.len(), 200);
    }

    // M2
    #[test]
    fn run_kinds_and_limits() {
        assert_eq!(RunKind::Chat.email_limit(), 50);
        assert_eq!(RunKind::Job.email_limit(), 100);
        let runs = Runs::default();
        let first = runs.claim("bot-a", RunKind::Job).unwrap();
        assert_eq!(runs.grant(&first.secret).unwrap().kind, RunKind::Job);
        // Busy: refused before any secret is made.
        assert!(runs.claim("bot-a", RunKind::Chat).is_none());
        assert_eq!(runs.grants.lock().unwrap().len(), 1);
        // Another bot runs at the same time with its own secret.
        let other = runs.claim("bot-b", RunKind::Chat).unwrap();
        assert_ne!(first.secret, other.secret);
        assert_eq!(runs.grant(&other.secret).unwrap().bot_id, "bot-b");
        assert_eq!(runs.grants.lock().unwrap().len(), 2);
        // `mark_running` (tests) still makes no secret.
        runs.mark_running("bot-c", 1);
        assert_eq!(runs.grants.lock().unwrap().len(), 2);
    }

    fn ids(prefix: &str, n: usize) -> Vec<String> {
        (0..n).map(|i| format!("{prefix}{i}")).collect()
    }

    fn refs(ids: &[String]) -> Vec<&str> {
        ids.iter().map(String::as_str).collect()
    }

    // M3 (AC-3)
    #[test]
    fn budget_counts_distinct_and_cuts_newest() {
        let grant = RunGrant::new("bot", RunKind::Chat);
        let first = ids("old-", 49);
        assert_eq!(grant.take(&refs(&first), 50), Taken { kept: 49, cut: false, used: 49 });
        // A page of 4 new ones: only the newest (last) fits.
        let page = ids("new-", 4);
        assert_eq!(grant.take(&refs(&page), 50), Taken { kept: 1, cut: true, used: 50 });
        assert!(grant.read.lock().unwrap().contains("new-3"));
        assert!(!grant.read.lock().unwrap().contains("new-2"));
        // At the limit: nothing new fits.
        assert_eq!(grant.take(&["another"], 50), Taken { kept: 0, cut: true, used: 50 });
        // Re-reading is free, even at the limit, when all are already read.
        assert_eq!(grant.take(&["old-1", "old-2", "new-3"], 50), Taken { kept: 3, cut: false, used: 50 });
        // Mixed: an old one newest, then a new one that doesn't fit; older ones are cut.
        assert_eq!(grant.take(&["old-5", "new-0", "old-7"], 50), Taken { kept: 1, cut: true, used: 50 });
        assert_eq!(grant.used(), 50);

        // Exactly the limit: no cut. A repeated id on one page counts once.
        let grant = RunGrant::new("bot", RunKind::Chat);
        assert_eq!(grant.take(&refs(&ids("a-", 30)), 50), Taken { kept: 30, cut: false, used: 30 });
        let mut page = ids("b-", 20);
        page.push("b-0".into());
        assert_eq!(grant.take(&refs(&page), 50), Taken { kept: 21, cut: false, used: 50 });
        // Mixed old/new under the limit.
        let grant = RunGrant::new("bot", RunKind::Job);
        grant.take(&["x", "y"], 100);
        assert_eq!(grant.take(&["x", "z", "y"], 100), Taken { kept: 3, cut: false, used: 3 });
        assert_eq!(grant.take(&[], 100), Taken { kept: 0, cut: false, used: 3 });
    }

    // M4
    #[test]
    fn budget_is_atomic() {
        let grant = Arc::new(RunGrant::new("bot", RunKind::Chat));
        let handles: Vec<_> = (0..8)
            .map(|t| {
                let grant = grant.clone();
                std::thread::spawn(move || {
                    let page = ids(&format!("t{t}-"), 10);
                    grant.take(&refs(&page), 50).kept
                })
            })
            .collect();
        let shown: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        assert_eq!(shown, 50);
        assert_eq!(grant.used(), 50);
    }
}
