//! Google sign-in with the user's own OAuth client (TASK-018).
//!
//! The pieces `connectors.rs` puts together: checking an imported client
//! file, PKCE and `state`, the one-shot loopback listener the browser comes
//! back to, the token / revoke / Gmail profile calls, the secret stores (OS
//! keychain; a file in e2e builds; memory in tests) and the in-memory access
//! token. Nothing here knows about Tauri, so it is all unit-tested against a
//! fake Google (see the tests in `connectors.rs`).
//!
//! Secrets (client secret, refresh and access tokens) never reach the
//! database, an error message or a log line.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

/// The only scope Kbot asks for (R2).
pub const SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";
/// The keychain service, = `tauri.conf.json`'s identifier.
#[cfg_attr(feature = "e2e", allow(dead_code))]
pub const SERVICE: &str = "com.keytechx.kbot";
/// Keychain entry with `{"client_id","client_secret"}`.
pub const CLIENT_KEY: &str = "gmail:client";
/// Keychain entry with the refresh token and whose it is (`SavedToken`).
pub const TOKEN_KEY: &str = "gmail:token";
/// How long a sign-in waits for the browser (E6).
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Client files over this size are refused (E1).
pub(crate) const MAX_CLIENT_FILE: usize = 64 * 1024;
/// A cached access token is refreshed this long before Google's expiry.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
/// Biggest request head the loopback listener reads.
const MAX_REQUEST: usize = 8 * 1024;
/// How long the listener waits for one connection's request head.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Every way a Google step can fail; `Display` is the exact text the UI
/// shows (plan A5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GoogleError {
    /// E1 / E3.
    NotAClient,
    /// E2.
    WebClient,
    /// E4 / E11.
    KeychainSave(String),
    /// E17.
    KeychainRemove(String),
    /// Reading the keychain failed.
    KeychainRead(String),
    /// E5.
    Cancelled,
    /// E6.
    Timeout,
    /// E7.
    StateMismatch,
    /// E8.
    AccessDenied,
    /// E9.
    NoGmailScope,
    /// E10.
    InvalidClient,
    /// E12.
    GmailApiOff,
    /// E13.
    NoClient,
    /// E14.
    Offline,
    /// E15: a short code, never a whole response body.
    Google(String),
    /// No default browser could be opened.
    Browser(String),
    /// `access_token` while Gmail isn't connected.
    NotConnected,
    /// `access_token` after Google stopped accepting the sign-in (AC-3b).
    Reconnect,
    /// A database error (already plain text).
    Database(String),
    /// A failed change couldn't put the saved credentials or the row back
    /// (review r2): the undo step's own error. Kbot owes the undo and retries
    /// it before the next change.
    UndoFailed(String),
}

pub const NOT_A_CLIENT: &str = "This isn't a Google client file. Download the JSON of a Desktop app client.";
pub const WEB_CLIENT: &str = "This is a Web application client. Create a Desktop app client instead.";
pub const CANCELLED: &str = "Connection cancelled";
pub const TIMED_OUT: &str = "Google didn't answer in time. Try again.";
pub const STATE_MISMATCH: &str = "Couldn't connect: the sign-in didn't match. Try again.";
pub const ACCESS_DENIED: &str =
    "Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README.";
pub const NO_GMAIL_SCOPE: &str = "Kbot needs permission to read your email. Connect again and tick it.";
pub const INVALID_CLIENT: &str = "Google doesn't recognize this client. Import the JSON again.";
pub const GMAIL_API_OFF: &str = "Turn on the Gmail API in your Google Cloud project.";
pub const NO_CLIENT: &str = "Import your Google client first.";
pub const OFFLINE: &str = "Couldn't reach Google. Check your connection and try again.";
pub const NOT_CONNECTED: &str = "Gmail isn't connected. Connect it in Kbot Settings › Connectors.";
pub const RECONNECT: &str = "Google no longer accepts Kbot's sign-in. Connect Gmail again in Kbot Settings › Connectors.";
/// Starts `UndoFailed`'s text.
pub const UNDO_FAILED: &str = "Kbot couldn't undo a change to Gmail";
/// The browser page after a successful sign-in.
pub const SUCCESS_TEXT: &str = "Kbot is connected. You can close this tab.";

impl fmt::Display for GoogleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAClient => f.write_str(NOT_A_CLIENT),
            Self::WebClient => f.write_str(WEB_CLIENT),
            Self::KeychainSave(e) => write!(f, "Couldn't save to the keychain: {e}"),
            Self::KeychainRemove(e) => write!(f, "Couldn't remove from the keychain: {e}"),
            Self::KeychainRead(e) => write!(f, "Couldn't read the keychain: {e}"),
            Self::Cancelled => f.write_str(CANCELLED),
            Self::Timeout => f.write_str(TIMED_OUT),
            Self::StateMismatch => f.write_str(STATE_MISMATCH),
            Self::AccessDenied => f.write_str(ACCESS_DENIED),
            Self::NoGmailScope => f.write_str(NO_GMAIL_SCOPE),
            Self::InvalidClient => f.write_str(INVALID_CLIENT),
            Self::GmailApiOff => f.write_str(GMAIL_API_OFF),
            Self::NoClient => f.write_str(NO_CLIENT),
            Self::Offline => f.write_str(OFFLINE),
            Self::Google(code) => write!(f, "Google returned an error: {code}"),
            Self::Browser(e) => write!(f, "Couldn't open your browser: {e}"),
            Self::NotConnected => f.write_str(NOT_CONNECTED),
            Self::Reconnect => f.write_str(RECONNECT),
            Self::Database(e) => f.write_str(e),
            Self::UndoFailed(e) => write!(f, "{UNDO_FAILED} ({e}). It will try again before the next change."),
        }
    }
}

impl From<GoogleError> for String {
    fn from(e: GoogleError) -> Self {
        e.to_string()
    }
}

// ---------------------------------------------------------------------------
// Client file

/// What Kbot keeps of an imported client file.
#[derive(Clone, PartialEq, Eq)]
pub struct ClientFile {
    pub project_id: String,
    pub client_id: String,
    pub client_secret: String,
}

impl fmt::Debug for ClientFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientFile")
            .field("project_id", &self.project_id)
            .field("client_id", &self.client_id)
            .field("client_secret", &"***")
            .finish()
    }
}

/// Checks a client file (plan B4 "Client import"): a Desktop app client's
/// JSON with non-empty `client_id`, `client_secret` and `project_id`.
pub fn parse_client(text: &str) -> Result<ClientFile, GoogleError> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if text.len() > MAX_CLIENT_FILE {
        return Err(GoogleError::NotAClient);
    }
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| GoogleError::NotAClient)?;
    let object = value.as_object().ok_or(GoogleError::NotAClient)?;
    if object.contains_key("web") {
        return Err(GoogleError::WebClient);
    }
    let installed = object.get("installed").and_then(|v| v.as_object()).ok_or(GoogleError::NotAClient)?;
    let field = |name: &str| match installed.get(name).and_then(|v| v.as_str()) {
        Some(s) if !s.trim().is_empty() => Ok(s.trim().to_string()),
        _ => Err(GoogleError::NotAClient),
    };
    Ok(ClientFile { client_id: field("client_id")?, client_secret: field("client_secret")?, project_id: field("project_id")? })
}

/// The `gmail:client` keychain value.
#[derive(Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
pub struct ClientSecret {
    pub client_id: String,
    pub client_secret: String,
}

impl fmt::Debug for ClientSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientSecret").field("client_id", &self.client_id).field("client_secret", &"***").finish()
    }
}

/// The `gmail:token` keychain value (review r3): the refresh token together
/// with the account and client it was issued to, in one entry, so the two
/// can't disagree. Kbot uses a refresh token only for the sign-in the
/// connector row names: an undo lost to a restart can leave another one.
#[derive(Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedToken {
    pub refresh_token: String,
    pub account: String,
    pub client_id: String,
}

impl fmt::Debug for SavedToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SavedToken")
            .field("refresh_token", &"***")
            .field("account", &self.account)
            .field("client_id", &self.client_id)
            .finish()
    }
}

impl SavedToken {
    /// The keychain entry.
    pub fn entry(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// An entry in another form (none was ever written) has no owner.
    pub fn parse(entry: &str) -> Option<Self> {
        serde_json::from_str(entry).ok()
    }

    /// Whether this is the sign-in `row` names: same account, same client.
    pub fn belongs_to(&self, row: &crate::models::Connector) -> bool {
        row.account.as_deref() == Some(self.account.as_str()) && row.client_id == self.client_id
    }
}

/// The refresh token in a `gmail:token` entry, to revoke it (an entry in
/// another form is revoked as it is).
pub fn refresh_in(entry: &str) -> String {
    SavedToken::parse(entry).map_or_else(|| entry.to_string(), |s| s.refresh_token)
}

// ---------------------------------------------------------------------------
// PKCE, state and the auth URL

/// base64url (no padding) of `n` random bytes.
fn random_token(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// RFC 7636 S256: base64url(SHA-256(verifier)).
pub fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// A PKCE verifier: 48 random bytes, 64 URL-safe characters.
pub fn new_verifier() -> String {
    random_token(48)
}

/// A sign-in's `state`: 32 random bytes.
pub fn new_state() -> String {
    random_token(32)
}

/// Google's sign-in page for this client, asking for Gmail read-only only.
pub fn auth_url(auth_endpoint: &str, client_id: &str, redirect_uri: &str, challenge: &str, state: &str) -> String {
    reqwest::Url::parse_with_params(
        auth_endpoint,
        [
            ("client_id", client_id),
            ("redirect_uri", redirect_uri),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("state", state),
            ("access_type", "offline"),
            ("prompt", "consent"),
        ],
    )
    .map(String::from)
    .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Browser pages

/// Escapes `&<>"'` for HTML text.
pub fn html_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// "Couldn't connect: {reason}. Go back to Kbot to try again." where
/// `reason` is `message` without a leading "Couldn't connect: " and without
/// its final period.
pub fn error_text(message: &str) -> String {
    let reason = message.strip_prefix("Couldn't connect: ").unwrap_or(message);
    let reason = reason.strip_suffix('.').unwrap_or(reason);
    format!("Couldn't connect: {reason}. Go back to Kbot to try again.")
}

fn page(title: &str, text: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"></head>\
         <body style=\"font-family: -apple-system, system-ui, sans-serif; margin: 4rem auto; max-width: 32rem; padding: 0 1rem\">\
         <p>{}</p></body></html>",
        html_escape(text)
    )
}

pub fn success_page() -> String {
    page("Kbot", SUCCESS_TEXT)
}

pub fn error_page(message: &str) -> String {
    page("Kbot", &error_text(message))
}

// ---------------------------------------------------------------------------
// Loopback listener

/// What the browser brought back to the redirect URI.
#[derive(Clone, PartialEq, Eq)]
pub struct Callback {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

impl fmt::Debug for Callback {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Callback")
            .field("code", &self.code.as_ref().map(|_| "***"))
            .field("state", &self.state.as_ref().map(|_| "***"))
            .field("error", &self.error)
            .finish()
    }
}

/// The sign-in answer in a request head, or `None` for anything else
/// (another path, no `code` / `error` / `state`).
pub fn parse_callback(head: &str) -> Option<Callback> {
    let line = head.lines().next()?;
    let mut parts = line.split(' ');
    let (method, target) = (parts.next()?, parts.next()?);
    if method != "GET" {
        return None;
    }
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != "/" {
        return None;
    }
    let mut callback = Callback { code: None, state: None, error: None };
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" => callback.code = Some(value.into_owned()),
            "state" => callback.state = Some(value.into_owned()),
            "error" => callback.error = Some(value.into_owned()),
            _ => {}
        }
    }
    (callback.code.is_some() || callback.state.is_some() || callback.error.is_some()).then_some(callback)
}

/// Reads one request head (up to `MAX_REQUEST` bytes, `READ_TIMEOUT`).
async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let read = async {
        let mut buf = Vec::with_capacity(1024);
        let mut chunk = [0u8; 1024];
        loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_REQUEST {
                break;
            }
        }
        buf.truncate(MAX_REQUEST);
        Some(String::from_utf8_lossy(&buf).into_owned())
    };
    tokio::time::timeout(READ_TIMEOUT, read).await.ok().flatten()
}

/// Writes an HTTP response and closes the connection.
pub async fn respond(mut stream: TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// Waits for the sign-in answer on `listener`; other requests (e.g.
/// `/favicon.ico`) get 404 and it keeps waiting (R6). The answer's
/// connection is kept open so the page can match the result (T4).
pub async fn wait_callback(listener: &TcpListener) -> (TcpStream, Callback) {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else { continue };
        match read_head(&mut stream).await.as_deref().and_then(parse_callback) {
            Some(callback) => return (stream, callback),
            None => respond(stream, "404 Not Found", "Not found").await,
        }
    }
}

// ---------------------------------------------------------------------------
// Google's endpoints

/// Where Google lives; tests point these at a fake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoints {
    pub auth: String,
    pub token: String,
    pub revoke: String,
    /// Base of the Gmail API (`{api}/gmail/v1/users/me/profile`).
    pub api: String,
}

impl Endpoints {
    pub fn google() -> Self {
        Self {
            auth: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token: "https://oauth2.googleapis.com/token".into(),
            revoke: "https://oauth2.googleapis.com/revoke".into(),
            api: "https://gmail.googleapis.com".into(),
        }
    }
}

/// A successful token answer.
#[derive(Clone, Deserialize)]
pub struct Tokens {
    pub access_token: String,
    #[serde(default)]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
}

impl fmt::Debug for Tokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Tokens")
            .field("access_token", &"***")
            .field("expires_in", &self.expires_in)
            .field("refresh_token", &self.refresh_token.as_ref().map(|_| "***"))
            .field("scope", &self.scope)
            .finish()
    }
}

impl Tokens {
    /// Whether Google granted Gmail read-only.
    pub fn has_gmail_scope(&self) -> bool {
        self.scope.as_deref().unwrap_or_default().split_whitespace().any(|s| s == SCOPE)
    }
}

/// Keeps an error code to `[A-Za-z0-9_.-]`, at most 64 characters, so no
/// response text is echoed whole.
fn short_code(text: &str) -> String {
    let code: String = text.chars().filter(|c| c.is_ascii_alphanumeric() || "_.-".contains(*c)).take(64).collect();
    if code.is_empty() { "unknown".into() } else { code }
}

/// Maps an error answer from the token endpoint (plan B7 #6): bad client ->
/// E10, `invalid_grant` -> `Reconnect`, anything else -> E15 with its code.
pub fn token_error(status: u16, body: &str) -> GoogleError {
    let code =
        serde_json::from_str::<serde_json::Value>(body).ok().and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string));
    match code.as_deref() {
        Some("invalid_client" | "unauthorized_client") => GoogleError::InvalidClient,
        Some("invalid_grant") => GoogleError::Reconnect,
        Some(code) => GoogleError::Google(short_code(code)),
        None => GoogleError::Google(format!("HTTP {status}")),
    }
}

/// Maps an error answer from Gmail's profile call: the API turned off -> E12.
pub fn profile_error(status: u16, body: &str) -> GoogleError {
    if status == 403 && (body.contains("accessNotConfigured") || body.contains("SERVICE_DISABLED")) {
        return GoogleError::GmailApiOff;
    }
    let reason = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.pointer("/error/status").and_then(|s| s.as_str()).map(short_code));
    GoogleError::Google(reason.unwrap_or_else(|| format!("HTTP {status}")))
}

/// Maps an `error=` the browser came back with.
pub fn callback_error(error: &str) -> GoogleError {
    match error {
        "access_denied" => GoogleError::AccessDenied,
        other => GoogleError::Google(short_code(other)),
    }
}

/// HTTP calls to Google (or a fake).
pub struct Http {
    client: reqwest::Client,
    pub endpoints: Endpoints,
}

impl Http {
    pub fn new(endpoints: Endpoints) -> Self {
        let client = reqwest::Client::builder().timeout(HTTP_TIMEOUT).build().unwrap_or_default();
        Self { client, endpoints }
    }

    async fn token_request(&self, form: &[(&str, &str)]) -> Result<Tokens, GoogleError> {
        let response = self.client.post(&self.endpoints.token).form(form).send().await.map_err(|_| GoogleError::Offline)?;
        let status = response.status();
        let body = response.text().await.map_err(|_| GoogleError::Offline)?;
        if !status.is_success() {
            return Err(token_error(status.as_u16(), &body));
        }
        serde_json::from_str(&body).map_err(|_| GoogleError::Google("bad token answer".into()))
    }

    /// Trades the sign-in code for tokens. `invalid_grant` here is E15.
    pub async fn exchange(&self, client: &ClientSecret, code: &str, verifier: &str, redirect_uri: &str) -> Result<Tokens, GoogleError> {
        self.token_request(&[
            ("code", code),
            ("client_id", &client.client_id),
            ("client_secret", &client.client_secret),
            ("redirect_uri", redirect_uri),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier),
        ])
        .await
        .map_err(|e| if e == GoogleError::Reconnect { GoogleError::Google("invalid_grant".into()) } else { e })
    }

    /// A new access token for `refresh_token`.
    pub async fn refresh(&self, client: &ClientSecret, refresh_token: &str) -> Result<Tokens, GoogleError> {
        self.token_request(&[
            ("client_id", &client.client_id),
            ("client_secret", &client.client_secret),
            ("refresh_token", refresh_token),
            ("grant_type", "refresh_token"),
        ])
        .await
    }

    /// Tells Google to forget a token; every failure is ignored (E16).
    pub async fn revoke(&self, token: &str) {
        let _ = self.client.post(&self.endpoints.revoke).timeout(REVOKE_TIMEOUT).form(&[("token", token)]).send().await;
    }

    /// The signed-in account's email address, from Gmail itself (R2).
    pub async fn email(&self, access_token: &str) -> Result<String, GoogleError> {
        let url = format!("{}/gmail/v1/users/me/profile", self.endpoints.api.trim_end_matches('/'));
        let response = self.client.get(url).bearer_auth(access_token).send().await.map_err(|_| GoogleError::Offline)?;
        let status = response.status();
        let body = response.text().await.map_err(|_| GoogleError::Offline)?;
        if !status.is_success() {
            return Err(profile_error(status.as_u16(), &body));
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Profile {
            email_address: Option<String>,
        }
        serde_json::from_str::<Profile>(&body)
            .ok()
            .and_then(|p| p.email_address)
            .filter(|e| !e.is_empty())
            .ok_or_else(|| GoogleError::Google("no email address".into()))
    }
}

// ---------------------------------------------------------------------------
// Secret stores

/// Where the client secret and refresh token are kept.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    /// Removes `key`; a missing one is fine.
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// The OS keychain (macOS Keychain, Windows Credential Manager, Secret
/// Service), service `com.keytechx.kbot`.
#[cfg_attr(feature = "e2e", allow(dead_code))]
pub struct KeychainStore;

#[cfg_attr(feature = "e2e", allow(dead_code))]
impl KeychainStore {
    fn entry(key: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, key).map_err(|e| e.to_string())
    }
}

impl SecretStore for KeychainStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        match Self::entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        Self::entry(key)?.set_password(value).map_err(|e| e.to_string())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// e2e builds only (T1): secrets in `<KBOT_DATA_DIR>/keychain.json`, so a
/// test never touches the real keychain. Written atomically (temp + rename).
#[cfg(any(test, feature = "e2e"))]
pub struct FileStore {
    path: std::path::PathBuf,
    lock: Mutex<()>,
}

#[cfg(any(test, feature = "e2e"))]
impl FileStore {
    pub fn new(path: std::path::PathBuf) -> Self {
        Self { path, lock: Mutex::new(()) }
    }

    fn read(&self) -> Result<BTreeMap<String, String>, String> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write(&self, map: &BTreeMap<String, String>) -> Result<(), String> {
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(map).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.path).map_err(|e| e.to_string())
    }
}

#[cfg(any(test, feature = "e2e"))]
impl SecretStore for FileStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self.read()?.get(key).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = self.read()?;
        map.insert(key.to_string(), value.to_string());
        self.write(&map)
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = self.read()?;
        if map.remove(key).is_some() {
            self.write(&map)?;
        }
        Ok(())
    }
}

/// Tests only: secrets in memory, with switches to make the next write or
/// delete fail.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryStore {
    pub values: Mutex<BTreeMap<String, String>>,
    pub fail_write: std::sync::atomic::AtomicBool,
    pub fail_delete: std::sync::atomic::AtomicBool,
    pub fail_read: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl MemoryStore {
    pub fn value(&self, key: &str) -> Option<String> {
        self.values.lock().unwrap().get(key).cloned()
    }
}

#[cfg(test)]
impl SecretStore for MemoryStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        if self.fail_read.swap(false, Ordering::SeqCst) {
            return Err("Fake keychain error".into());
        }
        Ok(self.value(key))
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        if self.fail_write.swap(false, Ordering::SeqCst) {
            return Err("Fake keychain error".into());
        }
        self.values.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        if self.fail_delete.swap(false, Ordering::SeqCst) {
            return Err("Fake keychain error".into());
        }
        self.values.lock().unwrap().remove(key);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Google: everything one app instance keeps

/// Opens the sign-in URL (the system browser in the app).
pub type Opener = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;
/// The clock (injectable so the expiry test doesn't sleep).
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

struct CachedToken {
    token: String,
    expires_at: Instant,
}

/// Google sign-in state for the app (`AppState.google`).
pub struct Google {
    pub http: Http,
    secrets: Arc<dyn SecretStore>,
    pub opener: Opener,
    pub connect_timeout: Duration,
    now: Clock,
    /// The waiting sign-in: its attempt number and how to cancel it (R4).
    pending: Mutex<Option<(u64, oneshot::Sender<()>)>>,
    attempts: AtomicU64,
    /// Bumped by import, connect, disconnect and remove; a refresh or sign-in
    /// that finishes under an older generation saves nothing.
    generation: AtomicU64,
    cache: Mutex<Option<CachedToken>>,
    /// A rotated refresh token Google returned that the keychain refused to
    /// save: the one Google accepts now, kept in memory until a save works.
    unsaved_refresh: Mutex<Option<String>>,
    /// One refresh at a time (R7).
    pub refresh_lock: tokio::sync::Mutex<()>,
    /// Held by every change to the saved credentials (import, a sign-in's
    /// save, a refresh's save, disconnect, remove) across its keychain calls,
    /// row update and cache update, so none of them interleave. Taken after
    /// `refresh_lock`, never before it.
    pub state_lock: tokio::sync::Mutex<()>,
    /// Undo steps that failed even after retries, retried (under
    /// `state_lock`) before the next change. In memory only: a restart loses
    /// them, so a refresh token is used only when its `SavedToken` names the
    /// row's account and client (`connectors::recover`, `access_token`).
    owed: Mutex<Owed>,
}

/// What failed undo steps still have to put back.
#[derive(Default)]
pub struct Owed {
    /// Keychain entries as they were read; `None` means delete.
    pub secrets: BTreeMap<&'static str, Option<String>>,
    /// The connector row as it was read.
    pub row: Option<crate::models::Connector>,
}

impl Owed {
    pub fn is_empty(&self) -> bool {
        self.secrets.is_empty() && self.row.is_none()
    }
}

impl Google {
    pub fn new(endpoints: Endpoints, secrets: Arc<dyn SecretStore>, opener: Opener) -> Self {
        Self {
            http: Http::new(endpoints),
            secrets,
            opener,
            connect_timeout: CONNECT_TIMEOUT,
            now: Arc::new(Instant::now),
            pending: Mutex::new(None),
            attempts: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            cache: Mutex::new(None),
            unsaved_refresh: Mutex::new(None),
            owed: Mutex::default(),
            refresh_lock: tokio::sync::Mutex::new(()),
            state_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// The app's instance: the real keychain and browser, or the e2e seams
    /// (T1, T2) in e2e builds.
    pub fn for_app(data_dir: &std::path::Path, open_url: Opener) -> Self {
        #[cfg(feature = "e2e")]
        {
            let _ = open_url;
            let urls = data_dir.join("opened-urls.txt");
            let opener: Opener = Arc::new(move |url: &str| {
                use std::io::Write as _;
                let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&urls).map_err(|e| e.to_string())?;
                writeln!(file, "{url}").map_err(|e| e.to_string())
            });
            let mut google = Self::new(Endpoints::google(), Arc::new(FileStore::new(data_dir.join("keychain.json"))), opener);
            if let Some(ms) = std::env::var("KBOT_E2E_CONNECT_TIMEOUT_MS").ok().and_then(|v| v.trim().parse::<u64>().ok()) {
                google.connect_timeout = Duration::from_millis(ms);
            }
            google
        }
        #[cfg(not(feature = "e2e"))]
        {
            let _ = data_dir;
            Self::new(Endpoints::google(), Arc::new(KeychainStore), open_url)
        }
    }

    #[cfg(test)]
    pub fn with_clock(mut self, now: Clock) -> Self {
        self.now = now;
        self
    }

    pub fn now(&self) -> Instant {
        (self.now)()
    }

    /// Opens `url` in the system browser (the e2e opener records it instead).
    pub fn open_url(&self, url: &str) -> Result<(), GoogleError> {
        (self.opener)(url).map_err(GoogleError::Browser)
    }

    // Secrets run on a blocking thread: keychain calls can block (and show a
    // prompt on macOS).

    pub async fn secret(&self, key: &'static str) -> Result<Option<String>, GoogleError> {
        let secrets = self.secrets.clone();
        tokio::task::spawn_blocking(move || secrets.get(key))
            .await
            .map_err(|e| GoogleError::KeychainRead(e.to_string()))?
            .map_err(GoogleError::KeychainRead)
    }

    pub async fn set_secret(&self, key: &'static str, value: String) -> Result<(), GoogleError> {
        let secrets = self.secrets.clone();
        tokio::task::spawn_blocking(move || secrets.set(key, &value))
            .await
            .map_err(|e| GoogleError::KeychainSave(e.to_string()))?
            .map_err(GoogleError::KeychainSave)
    }

    pub async fn delete_secret(&self, key: &'static str) -> Result<(), GoogleError> {
        let secrets = self.secrets.clone();
        tokio::task::spawn_blocking(move || secrets.delete(key))
            .await
            .map_err(|e| GoogleError::KeychainRemove(e.to_string()))?
            .map_err(GoogleError::KeychainRemove)
    }

    /// The imported client's id and secret, if any.
    pub async fn client(&self) -> Result<Option<ClientSecret>, GoogleError> {
        Ok(self.secret(CLIENT_KEY).await?.and_then(|text| serde_json::from_str(&text).ok()))
    }

    // Sign-in attempts.

    /// Starts a sign-in, cancelling one that is waiting (R5).
    pub fn begin_attempt(&self) -> (u64, oneshot::Receiver<()>) {
        let id = self.attempts.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        if let Some((_, old)) = self.pending.lock().unwrap().replace((id, tx)) {
            let _ = old.send(());
        }
        (id, rx)
    }

    /// The sign-in `id` ended (only clears it if it is still the waiting one).
    pub fn end_attempt(&self, id: u64) {
        let mut pending = self.pending.lock().unwrap();
        if pending.as_ref().is_some_and(|(current, _)| *current == id) {
            *pending = None;
        }
    }

    /// Cancels the waiting sign-in; whether there was one.
    pub fn cancel_pending(&self) -> bool {
        match self.pending.lock().unwrap().take() {
            Some((_, tx)) => tx.send(()).is_ok(),
            None => false,
        }
    }

    // Generation and the access token cache.

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Invalidates in-flight refreshes and sign-ins; returns the new generation.
    pub fn bump_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// The cached access token if it is good for at least another minute.
    pub fn cached_token(&self) -> Option<String> {
        let now = self.now();
        self.cache
            .lock()
            .unwrap()
            .as_ref()
            .filter(|c| c.expires_at.checked_sub(EXPIRY_MARGIN).is_some_and(|at| at > now))
            .map(|c| c.token.clone())
    }

    pub fn cache_token(&self, token: &str, expires_in: Option<u64>) {
        let expires_at = self.now() + Duration::from_secs(expires_in.unwrap_or(3600));
        *self.cache.lock().unwrap() = Some(CachedToken { token: token.to_string(), expires_at });
    }

    pub fn clear_cache(&self) {
        *self.cache.lock().unwrap() = None;
    }

    /// The rotated refresh token the keychain hasn't saved yet, if any.
    pub fn unsaved_refresh(&self) -> Option<String> {
        self.unsaved_refresh.lock().unwrap().clone()
    }

    pub fn set_unsaved_refresh(&self, token: Option<String>) {
        *self.unsaved_refresh.lock().unwrap() = token;
    }

    // Undo steps still owed.

    /// Records a keychain entry an undo couldn't put back.
    pub fn owe_secret(&self, key: &'static str, value: Option<String>) {
        self.owed.lock().unwrap().secrets.insert(key, value);
    }

    /// Records a connector row an undo couldn't put back.
    pub fn owe_row(&self, row: crate::models::Connector) {
        self.owed.lock().unwrap().row = Some(row);
    }

    /// Whether an undo is still owed.
    pub fn owes(&self) -> bool {
        !self.owed.lock().unwrap().is_empty()
    }

    /// Takes the owed undo steps (to retry them; failures are owed again).
    pub fn take_owed(&self) -> Owed {
        std::mem::take(&mut *self.owed.lock().unwrap())
    }

    /// Forgets the in-memory sign-in (cache and unsaved refresh token);
    /// returns the unsaved refresh token so it can be revoked.
    pub fn forget_tokens(&self) -> Option<String> {
        self.clear_cache();
        self.unsaved_refresh.lock().unwrap().take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/fixtures/google");

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(format!("{FIXTURES}/{name}")).unwrap()
    }

    #[test]
    fn parses_a_desktop_client() {
        let client = parse_client(&fixture("desktop.json")).unwrap();
        assert_eq!(client.project_id, "my-kbot-123");
        assert_eq!(client.client_id, "1234567890-abcdefg.apps.googleusercontent.com");
        assert_eq!(client.client_secret, "fixture-desktop-secret-0001");
        assert!(!format!("{client:?}").contains("fixture-desktop-secret"), "Debug hides the secret");
    }

    #[test]
    fn every_bad_fixture_gets_its_message() {
        for (file, message) in [
            ("web.json", WEB_CLIENT),
            ("no-secret.json", NOT_A_CLIENT),
            ("no-client-id.json", NOT_A_CLIENT),
            ("no-project-id.json", NOT_A_CLIENT),
            ("not-a-client.json", NOT_A_CLIENT),
            ("garbage.txt", NOT_A_CLIENT),
        ] {
            assert_eq!(parse_client(&fixture(file)).unwrap_err().to_string(), message, "{file}");
        }
    }

    #[test]
    fn edge_inputs() {
        let desktop = fixture("desktop.json");
        assert!(parse_client(&format!("\u{feff}{desktop}")).is_ok(), "a BOM is fine");
        assert_eq!(parse_client(""), Err(GoogleError::NotAClient));
        assert_eq!(parse_client("[]"), Err(GoogleError::NotAClient));
        assert_eq!(parse_client("\"installed\""), Err(GoogleError::NotAClient));
        assert_eq!(parse_client(r#"{"installed": "x"}"#), Err(GoogleError::NotAClient));
        assert_eq!(
            parse_client(r#"{"installed":{"client_id":"a","client_secret":"","project_id":"p"}}"#),
            Err(GoogleError::NotAClient),
            "empty field"
        );
        assert_eq!(
            parse_client(r#"{"installed":{"client_id":"a","client_secret":5,"project_id":"p"}}"#),
            Err(GoogleError::NotAClient),
            "not a string"
        );
        // `web` wins even next to `installed`.
        let both = desktop.replacen('{', r#"{"web":{},"#, 1);
        assert_eq!(parse_client(&both), Err(GoogleError::WebClient));
        // Over 64 KB, even if otherwise valid.
        let padded = desktop.replacen('{', &format!(r#"{{"pad":"{}","#, "x".repeat(MAX_CLIENT_FILE)), 1);
        assert_eq!(parse_client(&padded), Err(GoogleError::NotAClient));
    }

    #[test]
    fn pkce_matches_rfc_7636() {
        // RFC 7636 Appendix B.
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let verifier = new_verifier();
        assert!((43..=128).contains(&verifier.len()), "{}", verifier.len());
        assert!(verifier.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_ne!(new_state(), new_state());
        assert_ne!(new_verifier(), new_verifier());
    }

    #[test]
    fn auth_url_has_exactly_the_expected_params() {
        let url = auth_url(&Endpoints::google().auth, "cid", "http://127.0.0.1:5555", "chal", "st");
        let parsed = reqwest::Url::parse(&url).unwrap();
        assert_eq!(parsed.host_str(), Some("accounts.google.com"));
        let params: BTreeMap<String, String> = parsed.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        let expected: BTreeMap<String, String> = [
            ("client_id", "cid"),
            ("redirect_uri", "http://127.0.0.1:5555"),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("code_challenge", "chal"),
            ("code_challenge_method", "S256"),
            ("state", "st"),
            ("access_type", "offline"),
            ("prompt", "consent"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        assert_eq!(params, expected);
    }

    #[test]
    fn pages() {
        assert!(success_page().contains("<p>Kbot is connected. You can close this tab.</p>"));
        assert_eq!(
            error_text(ACCESS_DENIED),
            "Couldn't connect: Google refused the sign-in. Add your account as a test user in your project (Audience), \
             or publish the app. See the README. Go back to Kbot to try again."
        );
        assert_eq!(error_text(STATE_MISMATCH), "Couldn't connect: the sign-in didn't match. Try again. Go back to Kbot to try again.");
        assert_eq!(error_text(CANCELLED), "Couldn't connect: Connection cancelled. Go back to Kbot to try again.");
        for message in [ACCESS_DENIED, STATE_MISMATCH, NO_GMAIL_SCOPE, INVALID_CLIENT, GMAIL_API_OFF, OFFLINE] {
            let text = error_text(message);
            assert!(!text.contains("Couldn't connect: Couldn't connect"), "{text}");
            assert!(!text.contains(".."), "{text}");
        }
        let page = error_page("Google returned an error: <script>alert(1)</script>");
        assert!(page.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(!page.contains("<script>"));
        assert!(!page.contains("http"), "no external assets");
        assert_eq!(html_escape(r#"a&b"c'd"#), "a&amp;b&quot;c&#39;d");
    }

    #[test]
    fn every_message_is_exact() {
        let cases = [
            (GoogleError::NotAClient, "This isn't a Google client file. Download the JSON of a Desktop app client."),
            (GoogleError::WebClient, "This is a Web application client. Create a Desktop app client instead."),
            (GoogleError::KeychainSave("denied".into()), "Couldn't save to the keychain: denied"),
            (GoogleError::KeychainRemove("denied".into()), "Couldn't remove from the keychain: denied"),
            (GoogleError::KeychainRead("denied".into()), "Couldn't read the keychain: denied"),
            (GoogleError::Cancelled, "Connection cancelled"),
            (GoogleError::Timeout, "Google didn't answer in time. Try again."),
            (GoogleError::StateMismatch, "Couldn't connect: the sign-in didn't match. Try again."),
            (
                GoogleError::AccessDenied,
                "Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README.",
            ),
            (GoogleError::NoGmailScope, "Kbot needs permission to read your email. Connect again and tick it."),
            (GoogleError::InvalidClient, "Google doesn't recognize this client. Import the JSON again."),
            (GoogleError::GmailApiOff, "Turn on the Gmail API in your Google Cloud project."),
            (GoogleError::NoClient, "Import your Google client first."),
            (GoogleError::Offline, "Couldn't reach Google. Check your connection and try again."),
            (GoogleError::Google("server_error".into()), "Google returned an error: server_error"),
            (GoogleError::Browser("no browser".into()), "Couldn't open your browser: no browser"),
            (GoogleError::NotConnected, NOT_CONNECTED),
            (GoogleError::Reconnect, RECONNECT),
            (GoogleError::Database("disk I/O error".into()), "disk I/O error"),
            (
                GoogleError::UndoFailed("Couldn't remove from the keychain: denied".into()),
                "Kbot couldn't undo a change to Gmail (Couldn't remove from the keychain: denied). It will try again before the next change.",
            ),
        ];
        for (error, text) in cases {
            assert_eq!(error.to_string(), text);
            assert_eq!(String::from(error), text);
        }
    }

    #[test]
    fn error_answers_map_to_codes() {
        assert_eq!(token_error(401, r#"{"error":"invalid_client","error_description":"x"}"#), GoogleError::InvalidClient);
        assert_eq!(token_error(400, r#"{"error":"unauthorized_client"}"#), GoogleError::InvalidClient);
        assert_eq!(
            token_error(400, r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#),
            GoogleError::Reconnect
        );
        assert_eq!(token_error(500, r#"{"error":"server_error"}"#), GoogleError::Google("server_error".into()));
        assert_eq!(token_error(502, "<html>Bad gateway</html>"), GoogleError::Google("HTTP 502".into()));
        assert_eq!(token_error(400, r#"{"error":"<b>x</b> y"}"#), GoogleError::Google("bxby".into()), "codes are sanitized");
        let off = r#"{"error":{"code":403,"status":"PERMISSION_DENIED","errors":[{"reason":"accessNotConfigured"}]}}"#;
        assert_eq!(profile_error(403, off), GoogleError::GmailApiOff);
        assert_eq!(profile_error(403, r#"{"error":{"details":[{"reason":"SERVICE_DISABLED"}]}}"#), GoogleError::GmailApiOff);
        assert_eq!(profile_error(403, r#"{"error":{"status":"PERMISSION_DENIED"}}"#), GoogleError::Google("PERMISSION_DENIED".into()));
        assert_eq!(profile_error(500, "oops"), GoogleError::Google("HTTP 500".into()));
        assert_eq!(callback_error("access_denied"), GoogleError::AccessDenied);
        assert_eq!(callback_error("invalid_scope"), GoogleError::Google("invalid_scope".into()));
    }

    #[test]
    fn parses_callbacks() {
        let cb = parse_callback("GET /?code=4%2Fabc&state=xyz&scope=s HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
        assert_eq!(cb.code.as_deref(), Some("4/abc"));
        assert_eq!(cb.state.as_deref(), Some("xyz"));
        assert_eq!(cb.error, None);
        let cb = parse_callback("GET /?error=access_denied&state=xyz HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(cb.error.as_deref(), Some("access_denied"));
        assert_eq!(parse_callback("GET /favicon.ico HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_callback("GET / HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_callback("GET /?foo=bar HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_callback("GET /other?code=x&state=y HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_callback("POST /?code=x&state=y HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_callback(""), None);
        assert!(!format!("{:?}", parse_callback("GET /?code=secret&state=s HTTP/1.1\r\n\r\n").unwrap()).contains("secret"));
    }

    #[test]
    fn tokens_scope_check_and_debug() {
        let tokens: Tokens = serde_json::from_str(&format!(
            r#"{{"access_token":"at-1","expires_in":3599,"refresh_token":"rt-1","scope":"openid {SCOPE}"}}"#
        ))
        .unwrap();
        assert!(tokens.has_gmail_scope());
        let debug = format!("{tokens:?}");
        assert!(!debug.contains("at-1") && !debug.contains("rt-1"), "{debug}");
        let tokens: Tokens =
            serde_json::from_str(r#"{"access_token":"a","scope":"https://www.googleapis.com/auth/gmail.readonly.x"}"#).unwrap();
        assert!(!tokens.has_gmail_scope());
        let tokens: Tokens = serde_json::from_str(r#"{"access_token":"a"}"#).unwrap();
        assert!(!tokens.has_gmail_scope());
    }

    /// Review r3: the token entry carries its owner; the secret never shows.
    #[test]
    fn saved_token_entry() {
        let saved = SavedToken { refresh_token: "rt-1".into(), account: "a@gmail.com".into(), client_id: "c-1".into() };
        let entry = saved.entry();
        assert_eq!(entry, r#"{"refreshToken":"rt-1","account":"a@gmail.com","clientId":"c-1"}"#);
        assert_eq!(SavedToken::parse(&entry), Some(saved.clone()));
        assert_eq!(refresh_in(&entry), "rt-1");
        assert_eq!(SavedToken::parse("rt-plain"), None);
        assert_eq!(refresh_in("rt-plain"), "rt-plain");
        assert!(!format!("{saved:?}").contains("rt-1"));

        let mut row = crate::models::Connector {
            id: "gmail".into(),
            project_id: "p".into(),
            client_id: "c-1".into(),
            account: Some("a@gmail.com".into()),
            scopes: None,
            status: crate::models::ConnectorStatus::Connected,
            connected_at: None,
        };
        assert!(saved.belongs_to(&row));
        row.client_id = "c-2".into();
        assert!(!saved.belongs_to(&row), "another client");
        row.client_id = "c-1".into();
        row.account = Some("b@gmail.com".into());
        assert!(!saved.belongs_to(&row), "another account");
        row.account = None;
        assert!(!saved.belongs_to(&row), "no account");
    }

    #[test]
    fn file_store_round_trip() {
        let dir = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("keychain.json");
        let store = FileStore::new(path.clone());
        assert_eq!(store.get(CLIENT_KEY), Ok(None));
        store.delete(TOKEN_KEY).unwrap();
        assert!(!path.exists(), "deleting nothing writes nothing");
        store.set(CLIENT_KEY, "c").unwrap();
        store.set(TOKEN_KEY, "t").unwrap();
        assert_eq!(FileStore::new(path.clone()).get(TOKEN_KEY), Ok(Some("t".into())), "persisted");
        store.delete(TOKEN_KEY).unwrap();
        assert_eq!(store.get(TOKEN_KEY), Ok(None));
        assert_eq!(store.get(CLIENT_KEY), Ok(Some("c".into())));
        assert!(!dir.join("keychain.json.tmp").exists(), "no temp file left");
        std::fs::write(&path, "not json").unwrap();
        assert!(store.get(CLIENT_KEY).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// B2 risk: without a platform feature keyring silently falls back to an
    /// in-memory mock. Building an entry doesn't touch the keychain.
    #[test]
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn keychain_is_not_the_mock_store() {
        let entry = keyring::Entry::new(SERVICE, "kbot-unit-test-probe").unwrap();
        assert!(entry.get_credential().downcast_ref::<keyring::mock::MockCredential>().is_none());
    }

    #[test]
    fn attempts_cancel_each_other() {
        let google = Google::new(Endpoints::google(), Arc::new(MemoryStore::default()), Arc::new(|_: &str| Ok(())));
        assert!(!google.cancel_pending());
        let (first, mut first_rx) = google.begin_attempt();
        let (second, mut second_rx) = google.begin_attempt();
        assert_ne!(first, second);
        assert!(first_rx.try_recv().is_ok(), "the first was cancelled (R5)");
        google.end_attempt(first);
        assert!(second_rx.try_recv().is_err(), "ending an old attempt leaves the new one");
        assert!(google.cancel_pending());
        assert!(second_rx.try_recv().is_ok());
        assert!(!google.cancel_pending());
    }

    #[test]
    fn cache_expires_a_minute_early() {
        let start = Instant::now();
        let offset = Arc::new(Mutex::new(Duration::ZERO));
        let clock = offset.clone();
        let google = Google::new(Endpoints::google(), Arc::new(MemoryStore::default()), Arc::new(|_: &str| Ok(())))
            .with_clock(Arc::new(move || start + *clock.lock().unwrap()));
        assert_eq!(google.cached_token(), None);
        google.cache_token("at", Some(3600));
        assert_eq!(google.cached_token().as_deref(), Some("at"));
        *offset.lock().unwrap() = Duration::from_secs(3539);
        assert_eq!(google.cached_token().as_deref(), Some("at"));
        *offset.lock().unwrap() = Duration::from_secs(3540);
        assert_eq!(google.cached_token(), None);
        google.cache_token("at2", Some(30));
        assert_eq!(google.cached_token(), None, "shorter than the margin is never fresh");
        google.cache_token("at3", None);
        assert_eq!(google.cached_token().as_deref(), Some("at3"));
        google.clear_cache();
        assert_eq!(google.cached_token(), None);
    }
}
