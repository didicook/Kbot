//! A fake Google for unit tests (TASK-020, shared with TASK-022): Gmail's
//! REST API under `/gmail/v1/users/me` and `/token`, on 127.0.0.1. Routes,
//! failures, a delay and holds are set per test; every request is logged.
//!
//! Moved here from `gmail::tests` so the Gmail reader's and the MCP server's
//! tests use the same fake.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

use crate::connectors::GMAIL;
use crate::google::{self, CLIENT_KEY, ClientSecret, Endpoints, Google, MemoryStore, SCOPE, SavedToken, TOKEN_KEY};
use crate::store::Store;

pub(crate) const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/fixtures/gmail");
pub(crate) const ME: &str = "/gmail/v1/users/me";
pub(crate) const CLIENT_ID: &str = "1234567890-abcdefg.apps.googleusercontent.com";
pub(crate) const ACCESS: &str = "at-gmail-reader-access-token-1";
pub(crate) const REFRESH: &str = "rt-gmail-reader-refresh-token-1";
pub(crate) const ACCOUNT: &str = "test@example.com";
pub(crate) const NOT_FOUND_BODY: &str = r#"{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}"#;

pub(crate) fn fixture(name: &str) -> String {
    std::fs::read_to_string(format!("{FIXTURES}/{name}")).unwrap()
}

#[derive(Clone, Debug)]
pub(crate) struct Seen {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) query: String,
}

impl Seen {
    pub(crate) fn param(&self, name: &str) -> Option<String> {
        reqwest::Url::parse(&format!("http://x/?{}", self.query))
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    }
}

pub(crate) struct Fail {
    pub(crate) path: String,
    pub(crate) status: u16,
    pub(crate) body: String,
    /// `None`: every request; else this many more.
    pub(crate) remaining: Option<usize>,
}

pub(crate) struct Fake {
    pub(crate) base: String,
    pub(crate) log: Mutex<Vec<Seen>>,
    pub(crate) routes: Mutex<HashMap<String, (u16, String)>>,
    pub(crate) fail: Mutex<Option<Fail>>,
    pub(crate) delay: Mutex<Duration>,
    pub(crate) token: Mutex<(u16, String)>,
    pub(crate) in_flight: AtomicUsize,
    pub(crate) max_in_flight: AtomicUsize,
    /// Full path → a gate its requests wait at until `release` (TASK-022).
    pub(crate) holds: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl Fake {
    pub(crate) async fn start() -> Arc<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let fake = Arc::new(Self {
            base: format!("http://{}", listener.local_addr().unwrap()),
            log: Mutex::default(),
            routes: Mutex::default(),
            fail: Mutex::default(),
            delay: Mutex::new(Duration::ZERO),
            token: Mutex::new((200, format!(r#"{{"access_token":"{ACCESS}","expires_in":3599,"scope":"{SCOPE}"}}"#))),
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            holds: Mutex::default(),
        });
        let server = fake.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { continue };
                let server = server.clone();
                tokio::spawn(async move { server.serve(stream).await });
            }
        });
        fake
    }

    /// Answer for `path` (under `/gmail/v1/users/me`); `path?pageToken=x` for one page.
    pub(crate) fn route(&self, path: &str, status: u16, body: &str) {
        self.routes.lock().unwrap().insert(format!("{ME}{path}"), (status, body.to_string()));
    }

    /// Requests to `path` (under `/gmail/v1/users/me`) fail, `times` times or always.
    pub(crate) fn fail(&self, path: &str, status: u16, body: &str, times: Option<usize>) {
        *self.fail.lock().unwrap() = Some(Fail { path: format!("{ME}{path}"), status, body: body.into(), remaining: times });
    }

    /// Requests to `path` (under `/gmail/v1/users/me`) are logged and counted
    /// in flight, then wait without an answer until `release(path)`.
    pub(crate) fn hold(&self, path: &str) {
        self.holds.lock().unwrap().insert(format!("{ME}{path}"), Arc::new(Semaphore::new(0)));
    }

    /// Held requests to `path` (and later ones) get their answer.
    pub(crate) fn release(&self, path: &str) {
        if let Some(gate) = self.holds.lock().unwrap().get(&format!("{ME}{path}")) {
            gate.close();
        }
    }

    pub(crate) fn log(&self) -> Vec<Seen> {
        self.log.lock().unwrap().clone()
    }

    pub(crate) fn requests(&self, path: &str) -> Vec<Seen> {
        self.log().into_iter().filter(|s| s.path == path).collect()
    }

    pub(crate) fn gmail_requests(&self) -> Vec<Seen> {
        self.log().into_iter().filter(|s| s.path.starts_with("/gmail/")).collect()
    }

    pub(crate) fn endpoints(&self) -> Endpoints {
        Endpoints {
            auth: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token: format!("{}/token", self.base),
            revoke: format!("{}/revoke", self.base),
            api: self.base.clone(),
        }
    }

    fn answer(&self, path: &str, query: &str) -> (u16, String) {
        if path == "/token" {
            return self.token.lock().unwrap().clone();
        }
        {
            let mut fail = self.fail.lock().unwrap();
            if let Some(f) = fail.as_mut()
                && f.path == path
            {
                let answer = (f.status, f.body.clone());
                if let Some(n) = f.remaining.as_mut() {
                    *n -= 1;
                    if *n == 0 {
                        *fail = None;
                    }
                }
                return answer;
            }
        }
        let token = Seen { method: String::new(), path: String::new(), query: query.into() }.param("pageToken");
        let routes = self.routes.lock().unwrap();
        token
            .and_then(|t| routes.get(&format!("{path}?pageToken={t}")))
            .or_else(|| routes.get(path))
            .cloned()
            .unwrap_or((404, NOT_FOUND_BODY.into()))
    }

    async fn serve(&self, mut stream: TcpStream) {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let head = loop {
            let n = stream.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                return;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break String::from_utf8_lossy(&buf[..i]).into_owned();
            }
        };
        let mut first = head.lines().next().unwrap_or_default().split(' ');
        let method = first.next().unwrap_or_default().to_string();
        let target = first.next().unwrap_or_default().to_string();
        let (path, query) = target.split_once('?').map_or((target.clone(), String::new()), |(p, q)| (p.to_string(), q.to_string()));
        let gmail = path.starts_with("/gmail/");
        if gmail {
            let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight.fetch_max(now, Ordering::SeqCst);
        }
        self.log.lock().unwrap().push(Seen { method, path: path.clone(), query: query.clone() });
        let delay = *self.delay.lock().unwrap();
        if gmail && !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        let gate = self.holds.lock().unwrap().get(&path).cloned();
        if let Some(gate) = gate {
            // Closed by `release`: every waiting request goes on.
            let _ = gate.acquire().await;
        }
        let (status, body) = self.answer(&path, &query);
        let response = format!(
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.shutdown().await;
        if gmail {
            self.in_flight.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// A store with a connected Gmail row and a `Google` whose keychain holds the
/// client and the sign-in, with a cached access token. `api`: Gmail
/// somewhere else than the fake (e.g. a closed port).
pub(crate) fn connected(fake: &Fake, api: Option<String>) -> (Store, Google, Arc<MemoryStore>) {
    let mut endpoints = fake.endpoints();
    if let Some(api) = api {
        endpoints.api = api;
    }
    let secrets = Arc::new(MemoryStore::default());
    let client = ClientSecret { client_id: CLIENT_ID.into(), client_secret: "fixture-desktop-secret-0001".into() };
    google::SecretStore::set(&*secrets, CLIENT_KEY, &serde_json::to_string(&client).unwrap()).unwrap();
    let saved = SavedToken { refresh_token: REFRESH.into(), account: ACCOUNT.into(), client_id: CLIENT_ID.into() };
    google::SecretStore::set(&*secrets, TOKEN_KEY, &saved.entry()).unwrap();
    let store = Store::open_in_memory().unwrap();
    store.set_connector_client(GMAIL, "my-kbot-123", CLIENT_ID).unwrap();
    store.set_connector_connected(GMAIL, ACCOUNT, SCOPE, 1).unwrap();
    let google = Google::new(endpoints, secrets.clone(), Arc::new(|_: &str| Ok(())));
    google.cache_token(ACCESS, Some(3600));
    (store, google, secrets)
}
