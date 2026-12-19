//! The Gmail connector (TASK-018): import a Google client, connect, cancel,
//! disconnect, remove, and the one place that hands out an access token.
//!
//! Works on a `Store` (the `connectors` row) and a `google::Google` (the
//! keychain, the browser, Google). `on_change` runs after every successful
//! state change; the app emits `kbot://connectors` from it. Never holds the
//! store's lock across an `.await`.
//!
//! Every change to the saved credentials runs under `google.state_lock`
//! (keychain calls, row update and cache update together), checks the
//! generation inside it, and undoes its own earlier steps when a later one
//! fails. Revoking at Google, which can't be undone, happens only after the
//! local change is committed.
//!
//! Undo steps are checked (review r2): each is retried, and one that still
//! fails makes the change fail with `UndoFailed` (never its ordinary error)
//! and is owed: the next change retries it first and fails while it can't.

use std::collections::BTreeMap;
use std::future::Future;
use std::io::Read as _;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::google::{self, CLIENT_KEY, ClientSecret, Google, GoogleError, SavedToken, TOKEN_KEY};
use crate::mcp_server;
use crate::models::{ConnectResult, Connector, ConnectorStatus, ToolPermission};
use crate::store::Store;

/// The only connector today.
pub const GMAIL: &str = "gmail";

type Result<T> = std::result::Result<T, GoogleError>;

fn with_store<T>(store: &Mutex<Store>, f: impl FnOnce(&Store) -> std::result::Result<T, String>) -> Result<T> {
    let store = store.lock().unwrap_or_else(|e| e.into_inner());
    f(&store).map_err(GoogleError::Database)
}

fn row(store: &Mutex<Store>) -> Result<Option<Connector>> {
    with_store(store, |s| s.connector(GMAIL))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Whether a row holds a sign-in (`connected` or `reconnect`).
fn signed_in(r: &Connector) -> bool {
    r.status != ConnectorStatus::ClientOnly || r.account.is_some()
}

/// Pauses between the attempts of one undo step (three attempts in all).
const UNDO_PAUSES: [Duration; 2] = [Duration::from_millis(50), Duration::from_millis(250)];

/// Runs `step` until it works or the attempts run out; the last error.
async fn retried<F: Future<Output = Result<()>>>(mut step: impl FnMut() -> F) -> Result<()> {
    let mut pauses = UNDO_PAUSES.iter();
    loop {
        match step().await {
            Ok(()) => return Ok(()),
            Err(e) => match pauses.next() {
                Some(pause) => tokio::time::sleep(*pause).await,
                None => return Err(e),
            },
        }
    }
}

/// Puts a keychain entry back as it was read (`None`: it didn't exist).
/// Retried; if it still fails it is owed and the error returned.
async fn restore_secret(google: &Google, key: &'static str, previous: Option<String>) -> Result<()> {
    let result = retried(|| {
        let previous = previous.clone();
        async move {
            match previous {
                Some(value) => google.set_secret(key, value).await,
                None => google.delete_secret(key).await,
            }
        }
    })
    .await;
    if result.is_err() {
        google.owe_secret(key, previous);
    }
    result
}

/// Puts the connector row back as it was read. Retried; if it still fails
/// it is owed and the error returned.
async fn restore_row(store: &Mutex<Store>, google: &Google, previous: Connector) -> Result<()> {
    let result = retried(|| async { with_store(store, |s| s.restore_connector(&previous)) }).await;
    if result.is_err() {
        google.owe_row(previous);
    }
    result
}

/// The error a failed change reports: its own when the undo worked,
/// `UndoFailed` when it didn't (the undo is then owed).
fn undone(error: GoogleError, undo: Result<()>) -> GoogleError {
    match undo {
        Ok(()) => error,
        Err(e) => GoogleError::UndoFailed(e.to_string()),
    }
}

/// Retries what earlier undo steps couldn't put back; runs under the state
/// lock at the start of every change, which fails while this does.
async fn settle(store: &Mutex<Store>, google: &Google) -> Result<()> {
    let owed = google.take_owed();
    if owed.is_empty() {
        return Ok(());
    }
    let mut result = Ok(());
    for (key, value) in owed.secrets {
        let restored = restore_secret(google, key, value).await;
        result = result.and(restored);
    }
    if let Some(previous) = owed.row {
        let restored = restore_row(store, google, previous).await;
        result = result.and(restored);
    }
    result.map_err(|e| GoogleError::UndoFailed(e.to_string()))
}

/// `connectors`: 0 or 1 connector.
pub fn list(store: &Mutex<Store>) -> Result<Vec<Connector>> {
    with_store(store, |s| s.connectors())
}

/// Whether Gmail is connected: a `gmail` row with status `connected`
/// ("Sign-in expired" is not). The rule a run uses to attach Kbot's Gmail
/// server (TASK-023 D9), the same as the server's own check. A database
/// error counts as not connected. Takes the store lock itself.
pub fn gmail_connected(store: &Mutex<Store>) -> bool {
    match list(store) {
        Ok(rows) => rows.iter().any(|c| c.id == GMAIL && c.status == ConnectorStatus::Connected),
        Err(e) => {
            eprintln!("Gmail status unreadable: {e}");
            false
        }
    }
}

/// What bots may do with each Gmail tool (TASK-024 B2): exactly the keys of
/// `mcp_server::TOOLS`, a missing or invalid value being the tool's default
/// (`mcp_server::default_permission`). No row, `{}` or JSON that doesn't
/// parse give every default; unknown keys are ignored. Only a database
/// error is an `Err`. Takes the store lock itself.
pub fn permissions(store: &Mutex<Store>) -> Result<BTreeMap<String, ToolPermission>> {
    let raw = with_store(store, |s| s.connector_permissions(GMAIL))?;
    Ok(parse_permissions(raw.as_deref()))
}

fn parse_permissions(raw: Option<&str>) -> BTreeMap<String, ToolPermission> {
    let saved: serde_json::Map<String, serde_json::Value> = match raw.map(serde_json::from_str::<serde_json::Value>) {
        None => serde_json::Map::new(),
        Some(Ok(serde_json::Value::Object(map))) => map,
        Some(Ok(_)) => {
            eprintln!("gmail permissions: unreadable, using defaults: not a JSON object");
            serde_json::Map::new()
        }
        Some(Err(e)) => {
            eprintln!("gmail permissions: unreadable, using defaults: {e}");
            serde_json::Map::new()
        }
    };
    mcp_server::TOOLS
        .iter()
        .map(|tool| {
            let saved = saved.get(*tool).and_then(|v| serde_json::from_value::<ToolPermission>(v.clone()).ok());
            (tool.to_string(), saved.unwrap_or_else(|| mcp_server::default_permission(tool)))
        })
        .collect()
}

/// Saves one tool's permission (TASK-024 B2) and returns the whole map,
/// which is written in full (unknown keys dropped). Errors are plain text:
/// `Unknown Gmail tool: {tool}`, E13 when no client is imported, or the
/// database's. Takes the store lock itself; no `on_change`.
pub fn set_permission(
    store: &Mutex<Store>,
    tool: &str,
    permission: ToolPermission,
) -> std::result::Result<BTreeMap<String, ToolPermission>, String> {
    if !mcp_server::TOOLS.contains(&tool) {
        return Err(format!("Unknown Gmail tool: {tool}"));
    }
    let store = store.lock().unwrap_or_else(|e| e.into_inner());
    let Some(raw) = store.connector_permissions(GMAIL)? else {
        return Err(GoogleError::NoClient.to_string());
    };
    let mut map = parse_permissions(Some(&raw));
    map.insert(tool.to_string(), permission);
    let json = serde_json::to_string(&map).map_err(|e| e.to_string())?;
    store.set_connector_permissions(GMAIL, &json)?;
    Ok(map)
}

/// At startup (review r3 C2): undo steps owed before a restart are lost, so
/// the keychain may hold a refresh token that isn't the sign-in the row
/// names (a cancelled sign-in's, say). Such a token is never used: it is
/// deleted and revoked, and a `connected` row turns `reconnect` ("Sign-in
/// expired"). Whether anything changed.
pub async fn recover(store: &Mutex<Store>, google: &Google, on_change: &(dyn Fn() + Send + Sync)) -> Result<bool> {
    let state = google.state_lock.lock().await;
    settle(store, google).await?;
    let Some(current) = row(store)? else {
        return Ok(false);
    };
    let Some(entry) = google.secret(TOKEN_KEY).await? else {
        return Ok(false);
    };
    if signed_in(&current) && SavedToken::parse(&entry).is_some_and(|saved| saved.belongs_to(&current)) {
        return Ok(false);
    }
    google.delete_secret(TOKEN_KEY).await?;
    google.forget_tokens();
    if current.status == ConnectorStatus::Connected {
        with_store(store, |s| s.set_connector_status(GMAIL, ConnectorStatus::Reconnect))?;
    }
    drop(state);
    google.http.revoke(&google::refresh_in(&entry)).await;
    on_change();
    Ok(true)
}

/// `import_google_client` (F1, R3): checks the file, saves the client and
/// leaves the connector `client_only`, forgetting a connected Gmail. A
/// rejected file or a failed save changes nothing: the old client, sign-in
/// and row stay until the new client is committed, and the old sign-in is
/// revoked only after that.
pub async fn import(store: &Mutex<Store>, google: &Google, json: &str, on_change: &(dyn Fn() + Send + Sync)) -> Result<Connector> {
    let file = google::parse_client(json)?;
    // The waiting sign-in used the old client.
    google.cancel_pending();
    google.bump_generation();
    let state = google.state_lock.lock().await;
    settle(store, google).await?;
    let connected = row(store)?.is_some_and(|r| signed_in(&r));
    let previous_client = google.secret(CLIENT_KEY).await?;
    let previous_token = if connected { google.secret(TOKEN_KEY).await? } else { None };
    let value = serde_json::to_string(&ClientSecret { client_id: file.client_id.clone(), client_secret: file.client_secret.clone() })
        .map_err(|e| GoogleError::KeychainSave(e.to_string()))?;
    // E4: nothing changed yet.
    google.set_secret(CLIENT_KEY, value).await?;
    if previous_token.is_some()
        && let Err(e) = google.delete_secret(TOKEN_KEY).await
    {
        let undo = restore_secret(google, CLIENT_KEY, previous_client).await;
        return Err(undone(e, undo));
    }
    // One statement: the new client, `client_only`, no account.
    if let Err(e) = with_store(store, |s| s.set_connector_client(GMAIL, &file.project_id, &file.client_id)) {
        let token = match previous_token {
            Some(_) => restore_secret(google, TOKEN_KEY, previous_token).await,
            None => Ok(()),
        };
        let client = restore_secret(google, CLIENT_KEY, previous_client).await;
        return Err(undone(e, token.and(client)));
    }
    let unsaved = google.forget_tokens();
    drop(state);
    if let Some(token) = unsaved.or(previous_token.as_deref().map(google::refresh_in)) {
        google.http.revoke(&token).await;
    }
    on_change();
    row(store)?.ok_or_else(|| GoogleError::Database("unknown connector gmail".into()))
}

/// Reads a picked client file (TASK-019 B2): at most `MAX_CLIENT_FILE`
/// bytes of UTF-8. Too big, not UTF-8 or unreadable all mean "pick the right
/// JSON" (decision U3): `NotAClient`. The text is never logged.
pub fn read_client_file(path: &Path) -> Result<String> {
    let file = std::fs::File::open(path).map_err(|_| GoogleError::NotAClient)?;
    let mut bytes = Vec::new();
    file.take(google::MAX_CLIENT_FILE as u64 + 1).read_to_end(&mut bytes).map_err(|_| GoogleError::NotAClient)?;
    if bytes.len() > google::MAX_CLIENT_FILE {
        return Err(GoogleError::NotAClient);
    }
    String::from_utf8(bytes).map_err(|_| GoogleError::NotAClient)
}

/// `import_google_client_file` once a file is picked: reads it, then imports
/// it exactly like `import_google_client`. The client secret stays in Rust
/// (decision U1).
pub async fn import_file(store: &Mutex<Store>, google: &Google, path: &Path, on_change: &(dyn Fn() + Send + Sync)) -> Result<Connector> {
    let path = path.to_path_buf();
    let text = tokio::task::spawn_blocking(move || read_client_file(&path)).await.map_err(|_| GoogleError::NotAClient)??;
    import(store, google, &text, on_change).await
}

/// "How to set it up": the README's Gmail section.
pub const HELP_SETUP_URL: &str = "https://github.com/didicook/Kbot#connect-gmail";
/// "See the README.": publishing the app so the sign-in stops expiring.
pub const HELP_PUBLISH_URL: &str = "https://github.com/didicook/Kbot#publish-your-app";
/// Google's Gmail search operators page (TASK-021 "Gmail search help").
pub const HELP_SEARCH_URL: &str = "https://support.google.com/mail/answer/7190";
pub const UNKNOWN_HELP_TOPIC: &str = "Unknown help topic";

/// The address of a help topic. Only these three exist, so the webview
/// can't make Kbot open any other URL (R5, decision U2; `search` is
/// TASK-021's "Gmail search help", decision J8).
pub fn help_url(topic: &str) -> std::result::Result<&'static str, String> {
    match topic {
        "setup" => Ok(HELP_SETUP_URL),
        "publish" => Ok(HELP_PUBLISH_URL),
        "search" => Ok(HELP_SEARCH_URL),
        _ => Err(UNKNOWN_HELP_TOPIC.to_string()),
    }
}

/// `open_connector_help`: opens a help topic in the system browser.
pub fn open_help(google: &Google, topic: &str) -> std::result::Result<(), String> {
    let url = help_url(topic)?;
    Ok(google.open_url(url)?)
}

/// `cancel_connect`: whether a sign-in was waiting.
pub fn cancel(google: &Google) -> bool {
    google.cancel_pending()
}

/// `connect_gmail` (F2): signs in through the browser and saves the sign-in.
pub async fn connect(store: &Mutex<Store>, google: &Google, on_change: &(dyn Fn() + Send + Sync)) -> Result<ConnectResult> {
    let (client, generation) = snapshot(store, google).await?;
    let (attempt, cancelled) = google.begin_attempt();
    let result = sign_in(store, google, &client, generation, cancelled).await;
    google.end_attempt(attempt);
    if result.is_ok() {
        on_change();
    }
    result
}

/// The client a sign-in uses (review r3 M1): read under the state lock once
/// owed undo steps are settled, before the browser opens; while they can't
/// be, `UndoFailed` and no sign-in. Returns the generation the sign-in runs
/// under: a change after this read cancels it.
async fn snapshot(store: &Mutex<Store>, google: &Google) -> Result<(ClientSecret, u64)> {
    let _state = google.state_lock.lock().await;
    settle(store, google).await?;
    let current = row(store)?.ok_or(GoogleError::NoClient)?;
    let client = google.client().await?.ok_or(GoogleError::NoClient)?;
    // Only after an undo lost to a restart: the keychain's client isn't the
    // one the row names. Importing the client again puts both right.
    if client.client_id != current.client_id {
        return Err(GoogleError::NoClient);
    }
    Ok((client, google.bump_generation()))
}

async fn sign_in(
    store: &Mutex<Store>,
    google: &Google,
    client: &ClientSecret,
    generation: u64,
    mut cancelled: oneshot::Receiver<()>,
) -> Result<ConnectResult> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| GoogleError::Google(format!("listener: {}", e.kind())))?;
    let port = listener.local_addr().map_err(|e| GoogleError::Google(format!("listener: {}", e.kind())))?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}");
    let verifier = google::new_verifier();
    let state = google::new_state();
    let url = google::auth_url(&google.http.endpoints.auth, &client.client_id, &redirect_uri, &google::challenge(&verifier), &state);
    (google.opener)(&url).map_err(GoogleError::Browser)?;

    let (stream, callback) = tokio::select! {
        biased;
        _ = &mut cancelled => return Err(GoogleError::Cancelled),
        _ = tokio::time::sleep(google.connect_timeout) => return Err(GoogleError::Timeout),
        answer = google::wait_callback(&listener) => answer,
    };
    // Single-use (R6): nothing else is accepted from here on.
    drop(listener);

    // Not raced against `cancelled` as a whole: `finish` watches it itself,
    // so a cancel during the save waits for the keychain and undoes it.
    let result = finish(store, google, client, callback, &state, &verifier, &redirect_uri, generation, &mut cancelled).await;
    let page = match &result {
        Ok(_) => google::success_page(),
        Err(e) => google::error_page(&e.to_string()),
    };
    google::respond(stream, "200 OK", &page).await;
    result
}

/// From the browser's answer to a saved sign-in (B4 steps 8 and 9).
#[allow(clippy::too_many_arguments)]
async fn finish(
    store: &Mutex<Store>,
    google: &Google,
    client: &ClientSecret,
    callback: google::Callback,
    state: &str,
    verifier: &str,
    redirect_uri: &str,
    generation: u64,
    cancelled: &mut oneshot::Receiver<()>,
) -> Result<ConnectResult> {
    if callback.state.as_deref() != Some(state) {
        return Err(GoogleError::StateMismatch);
    }
    if let Some(error) = &callback.error {
        return Err(google::callback_error(error));
    }
    let code = callback.code.as_deref().filter(|c| !c.is_empty()).ok_or_else(|| GoogleError::Google("no code".into()))?;
    let tokens = tokio::select! {
        biased;
        _ = &mut *cancelled => return Err(GoogleError::Cancelled),
        tokens = google.http.exchange(client, code, verifier, redirect_uri) => tokens?,
    };
    // Past this point Google has granted something: forget it on any failure.
    let grant = tokens.refresh_token.clone().unwrap_or_else(|| tokens.access_token.clone());
    let checked = tokio::select! {
        biased;
        _ = &mut *cancelled => Err(GoogleError::Cancelled),
        checked = check_grant(google, &tokens) => checked,
    };
    let saved = match checked {
        Ok((refresh_token, account)) => {
            let saved = SavedToken { refresh_token, account, client_id: client.client_id.clone() };
            save(store, google, &tokens, saved, generation, cancelled).await
        }
        Err(error) => Err(Failed { error, kept: earlier_sign_in_kept(store, google).await }),
    };
    match saved {
        Ok(result) => Ok(result),
        Err(Failed { error, kept }) => {
            // Revoking this grant would end a kept earlier sign-in too (same
            // client), whether or not Google returned the same token value.
            if !kept {
                google.http.revoke(&grant).await;
            }
            Err(error)
        }
    }
}

/// A sign-in that failed, and whether the sign-in from before it is still
/// saved (then its grant must not be revoked).
struct Failed {
    error: GoogleError,
    kept: bool,
}

/// Whether a sign-in from before this attempt is saved: the row has one and
/// the keychain has its refresh token. One that can't be read counts as
/// kept: nothing that may be in use is revoked.
async fn earlier_sign_in_kept(store: &Mutex<Store>, google: &Google) -> bool {
    let _state = google.state_lock.lock().await;
    match row(store) {
        Ok(Some(r)) if signed_in(&r) => google.secret(TOKEN_KEY).await.map_or(true, |t| t.is_some()),
        Ok(_) => false,
        Err(_) => true,
    }
}

/// The granted scope, refresh token and account (E9, E12, E15).
async fn check_grant(google: &Google, tokens: &google::Tokens) -> Result<(String, String)> {
    if !tokens.has_gmail_scope() {
        return Err(GoogleError::NoGmailScope);
    }
    let refresh_token = tokens.refresh_token.clone().ok_or_else(|| GoogleError::Google("no refresh token".into()))?;
    let account = google.http.email(&tokens.access_token).await?;
    Ok((refresh_token, account))
}

/// Whether the sign-in was cancelled (Cancel, a newer sign-in, disconnect,
/// remove or import). Polls the channel only once it is known to be open.
fn superseded(google: &Google, generation: u64, cancelled: &mut oneshot::Receiver<()>) -> bool {
    google.generation() != generation || cancelled.try_recv().is_ok()
}

/// Saves the sign-in under the state lock. A cancel that comes while the
/// keychain is being written waits for the write, then puts the keychain and
/// the row back as they were before this sign-in (AC-5). A failure says
/// whether an earlier sign-in is kept: if so its grant isn't revoked; an
/// undo that fails is owed, so the earlier sign-in still counts as kept.
async fn save(
    store: &Mutex<Store>,
    google: &Google,
    tokens: &google::Tokens,
    saved: SavedToken,
    generation: u64,
    cancelled: &mut oneshot::Receiver<()>,
) -> std::result::Result<ConnectResult, Failed> {
    let _state = google.state_lock.lock().await;
    // Until the earlier sign-in is read, it counts as kept.
    let unknown = |error| Failed { error, kept: true };
    settle(store, google).await.map_err(unknown)?;
    let previous_row = match row(store) {
        Ok(Some(r)) => r,
        Ok(None) => return Err(Failed { error: GoogleError::NoClient, kept: false }),
        Err(e) => return Err(unknown(e)),
    };
    let previous_token = google.secret(TOKEN_KEY).await.map_err(unknown)?;
    // Decided here, before anything is written, and carried through the
    // commit or the undo (C1): never inferred from token values.
    let kept = signed_in(&previous_row) && previous_token.is_some();
    if superseded(google, generation, cancelled) {
        return Err(Failed { error: GoogleError::Cancelled, kept });
    }
    // With the account and client it belongs to (review r3).
    if let Err(error) = google.set_secret(TOKEN_KEY, saved.entry()).await {
        return Err(Failed { error, kept });
    }
    let account = saved.account;
    let scopes = tokens.scope.clone().unwrap_or_default();
    let error = match with_store(store, |s| s.set_connector_connected(GMAIL, &account, &scopes, now_ms())) {
        Err(e) => e,
        Ok(()) if superseded(google, generation, cancelled) => GoogleError::Cancelled,
        Ok(()) => {
            google.forget_tokens();
            google.cache_token(&tokens.access_token, tokens.expires_in);
            return Ok(ConnectResult { account, status: ConnectorStatus::Connected });
        }
    };
    // Both undo steps run; either failing is reported (C2).
    let token = restore_secret(google, TOKEN_KEY, previous_token).await;
    let row = restore_row(store, google, previous_row).await;
    Err(Failed { error: undone(error, token.and(row)), kept })
}

/// `disconnect_gmail` (F4): forgets and revokes the sign-in, keeps the
/// client. From `client_only` it changes nothing (R10).
pub async fn disconnect(store: &Mutex<Store>, google: &Google, on_change: &(dyn Fn() + Send + Sync)) -> Result<Connector> {
    google.cancel_pending();
    if row(store)?.is_none() {
        return Err(GoogleError::NoClient);
    }
    google.bump_generation();
    let state = google.state_lock.lock().await;
    let revoke = forget_sign_in(store, google).await?;
    drop(state);
    if let Some(token) = revoke {
        // Best effort (E16).
        google.http.revoke(&token).await;
    }
    on_change();
    row(store)?.ok_or_else(|| GoogleError::Database("unknown connector gmail".into()))
}

/// Deletes the refresh token (E17 stops here with nothing changed) and
/// clears the row's connection (on failure the token is put back). Runs
/// under the state lock; returns the token to revoke once committed.
async fn forget_sign_in(store: &Mutex<Store>, google: &Google) -> Result<Option<String>> {
    settle(store, google).await?;
    let stored = google.secret(TOKEN_KEY).await?;
    if stored.is_some() {
        google.delete_secret(TOKEN_KEY).await?;
    }
    if row(store)?.is_some_and(|r| signed_in(&r))
        && let Err(e) = with_store(store, |s| s.clear_connector_connection(GMAIL))
    {
        let undo = match stored {
            Some(_) => restore_secret(google, TOKEN_KEY, stored).await,
            None => Ok(()),
        };
        return Err(undone(e, undo));
    }
    Ok(google.forget_tokens().or(stored.as_deref().map(google::refresh_in)))
}

/// `remove_google_client` (F5): deletes the sign-in, the client and the row
/// as one change: on a failure (E17, database) the earlier steps are put
/// back, and nothing is revoked. From `none` it changes nothing (R10).
pub async fn remove(store: &Mutex<Store>, google: &Google, on_change: &(dyn Fn() + Send + Sync)) -> Result<()> {
    google.cancel_pending();
    google.bump_generation();
    let state = google.state_lock.lock().await;
    settle(store, google).await?;
    let mut revoke = None;
    if row(store)?.is_some() {
        let token = google.secret(TOKEN_KEY).await?;
        let client = google.secret(CLIENT_KEY).await?;
        if token.is_some() {
            google.delete_secret(TOKEN_KEY).await?;
        }
        if let Err(e) = google.delete_secret(CLIENT_KEY).await {
            let undo = match token {
                Some(_) => restore_secret(google, TOKEN_KEY, token).await,
                None => Ok(()),
            };
            return Err(undone(e, undo));
        }
        if let Err(e) = with_store(store, |s| s.delete_connector(GMAIL)) {
            let client = match client {
                Some(_) => restore_secret(google, CLIENT_KEY, client).await,
                None => Ok(()),
            };
            let token = match token {
                Some(_) => restore_secret(google, TOKEN_KEY, token).await,
                None => Ok(()),
            };
            return Err(undone(e, client.and(token)));
        }
        revoke = google.forget_tokens().or(token.as_deref().map(google::refresh_in));
    }
    drop(state);
    if let Some(token) = revoke {
        google.http.revoke(&token).await;
    }
    on_change();
    Ok(())
}

/// A valid Google access token (F3), from memory or refreshed silently; one
/// refresh at a time (R7). `invalid_grant` turns the connector to
/// `reconnect` (AC-3b). A rotated refresh token is saved before the access
/// token is handed out; if the keychain refuses it, the call fails and the
/// rotated token is kept in memory and used (and saved) on the next call.
/// Called by the Gmail reader (TASK-020, `gmail.rs`), whose callers are
/// scheduled jobs' emails (TASK-021, `job_emails.rs`) and the bots' Gmail
/// tools (TASK-022, `mcp_server.rs`).
pub async fn access_token(store: &Mutex<Store>, google: &Google, on_change: &(dyn Fn() + Send + Sync)) -> Result<String> {
    if let Some(token) = google.cached_token() {
        return Ok(token);
    }
    let _refreshing = google.refresh_lock.lock().await;
    if let Some(token) = google.cached_token() {
        return Ok(token);
    }
    if google.owes() {
        // The keychain may not hold the sign-in the row names yet.
        let _state = google.state_lock.lock().await;
        settle(store, google).await?;
    }
    let generation = google.generation();
    let current = row(store)?.ok_or(GoogleError::NotConnected)?;
    match current.status {
        ConnectorStatus::ClientOnly => return Err(GoogleError::NotConnected),
        ConnectorStatus::Reconnect => return Err(GoogleError::Reconnect),
        ConnectorStatus::Connected => {}
    }
    let account = current.account.clone().ok_or(GoogleError::NotConnected)?;
    let client = google.client().await?.ok_or(GoogleError::NoClient)?;
    // A rotated token the keychain refused last time is the one Google takes.
    let unsaved = google.unsaved_refresh();
    let refresh_token = match unsaved.clone() {
        Some(token) => token,
        None => match google.secret(TOKEN_KEY).await? {
            Some(entry) => match SavedToken::parse(&entry) {
                Some(saved) if saved.belongs_to(&current) && saved.client_id == client.client_id => saved.refresh_token,
                // Not the sign-in the row names (an undo lost to a restart,
                // review r3): never used; forgotten and revoked.
                _ => return to_reconnect(store, google, generation, Some(google::refresh_in(&entry)), on_change).await,
            },
            // The keychain entry is gone (e.g. deleted by hand).
            None => return to_reconnect(store, google, generation, None, on_change).await,
        },
    };
    let tokens = match google.http.refresh(&client, &refresh_token).await {
        Ok(tokens) => tokens,
        Err(GoogleError::Reconnect) => return to_reconnect(store, google, generation, None, on_change).await,
        Err(e) => return Err(e),
    };
    let _state = google.state_lock.lock().await;
    // Disconnected (or signed in again) while refreshing: save nothing.
    if google.generation() != generation {
        return google.cached_token().ok_or(GoogleError::NotConnected);
    }
    let to_save = tokens.refresh_token.clone().filter(|t| *t != refresh_token).or(unsaved);
    if let Some(token) = to_save {
        let entry = SavedToken { refresh_token: token.clone(), account, client_id: current.client_id }.entry();
        if let Err(e) = google.set_secret(TOKEN_KEY, entry).await {
            google.set_unsaved_refresh(Some(token));
            return Err(e);
        }
        google.set_unsaved_refresh(None);
    }
    // A disconnect, remove or import that started during the write bumped
    // the generation and now waits for this lock; it clears what was saved.
    if google.generation() != generation {
        return Err(GoogleError::NotConnected);
    }
    google.cache_token(&tokens.access_token, tokens.expires_in);
    Ok(tokens.access_token)
}

/// Google no longer accepts the sign-in: `reconnect`, and the dead refresh
/// token is forgotten (T8) — unless something changed the sign-in meanwhile.
/// `revoke`: a refresh token that isn't the row's sign-in, revoked once
/// forgotten (review r3).
async fn to_reconnect(
    store: &Mutex<Store>,
    google: &Google,
    generation: u64,
    revoke: Option<String>,
    on_change: &(dyn Fn() + Send + Sync),
) -> Result<String> {
    let state = google.state_lock.lock().await;
    if google.generation() != generation {
        return Err(GoogleError::Reconnect);
    }
    with_store(store, |s| s.set_connector_status(GMAIL, ConnectorStatus::Reconnect))?;
    let deleted = google.delete_secret(TOKEN_KEY).await.is_ok();
    google.forget_tokens();
    drop(state);
    if deleted && let Some(token) = revoke {
        google.http.revoke(&token).await;
    }
    on_change();
    Err(GoogleError::Reconnect)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::google::{Endpoints, MemoryStore, SCOPE};
    use std::collections::HashMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    const DESKTOP: &str = include_str!("fixtures/google/desktop.json");
    const SECRET: &str = "fixture-desktop-secret-0001";
    const REFRESH: &str = "rt-fixture-refresh-token-1";
    const ACCESS: &str = "at-fixture-access-token-1";
    const EMAIL: &str = "name@gmail.com";

    // --- A fake Google: /token, /revoke, /gmail/v1/users/me/profile -------

    #[derive(Clone, Debug)]
    struct Request {
        path: String,
        body: String,
        authorization: Option<String>,
    }

    type Answer = (u16, String);

    struct Fake {
        base: String,
        requests: Mutex<Vec<Request>>,
        answers: Mutex<HashMap<&'static str, Answer>>,
        token_delay: Mutex<Duration>,
    }

    impl Fake {
        async fn start() -> Arc<Self> {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let fake = Arc::new(Self {
                base: format!("http://{}", listener.local_addr().unwrap()),
                requests: Mutex::new(Vec::new()),
                answers: Mutex::new(HashMap::new()),
                token_delay: Mutex::new(Duration::ZERO),
            });
            fake.answer("/token", 200, &tokens_json(Some(REFRESH), SCOPE));
            fake.answer("/revoke", 200, "{}");
            fake.answer("/gmail/v1/users/me/profile", 200, &format!(r#"{{"emailAddress":"{EMAIL}","messagesTotal":1}}"#));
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

        fn answer(&self, path: &'static str, status: u16, body: &str) {
            self.answers.lock().unwrap().insert(path, (status, body.to_string()));
        }

        fn endpoints(&self) -> Endpoints {
            Endpoints {
                auth: "https://accounts.google.com/o/oauth2/v2/auth".into(),
                token: format!("{}/token", self.base),
                revoke: format!("{}/revoke", self.base),
                api: self.base.clone(),
            }
        }

        fn requests(&self, path: &str) -> Vec<Request> {
            self.requests.lock().unwrap().iter().filter(|r| r.path == path).cloned().collect()
        }

        async fn serve(&self, mut stream: TcpStream) {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let (head, mut body) = loop {
                let n = stream.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break (String::from_utf8_lossy(&buf[..i]).into_owned(), buf[i + 4..].to_vec());
                }
            };
            let header = |name: &str| {
                head.lines().find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
                })
            };
            let length: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
            while body.len() < length {
                let n = stream.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&chunk[..n]);
            }
            let target = head.lines().next().unwrap_or_default().split(' ').nth(1).unwrap_or_default().to_string();
            let path = target.split('?').next().unwrap_or_default().to_string();
            self.requests.lock().unwrap().push(Request {
                path: path.clone(),
                body: String::from_utf8_lossy(&body).into_owned(),
                authorization: header("authorization"),
            });
            if path == "/token" {
                let delay = *self.token_delay.lock().unwrap();
                tokio::time::sleep(delay).await;
            }
            let (status, body) = self.answers.lock().unwrap().get(path.as_str()).cloned().unwrap_or((404, "{}".into()));
            let response = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    }

    fn tokens_json(refresh: Option<&str>, scope: &str) -> String {
        let refresh = refresh.map(|r| format!(r#","refresh_token":"{r}""#)).unwrap_or_default();
        format!(r#"{{"access_token":"{ACCESS}","expires_in":3599,"scope":"{scope}","token_type":"Bearer"{refresh}}}"#)
    }

    fn form(body: &str) -> HashMap<String, String> {
        reqwest::Url::parse(&format!("http://x/?{body}")).unwrap().query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
    }

    // --- A fake browser: what it does with the sign-in URL ----------------

    #[derive(Clone)]
    enum Browser {
        /// Comes back with this query; `{state}` is replaced by the real state.
        Answer(&'static str),
        /// GETs `/favicon.ico` first, then answers.
        StrayThen(&'static str),
        /// Never comes back (cancel / timeout tests).
        Nothing,
    }

    struct Seen {
        urls: Mutex<Vec<String>>,
        pages: Mutex<Vec<String>>,
        stray: Mutex<Vec<String>>,
    }

    async fn get(url: &str) -> String {
        let url = reqwest::Url::parse(url).unwrap();
        let mut stream = TcpStream::connect((url.host_str().unwrap(), url.port().unwrap())).await.unwrap();
        let target = match url.query() {
            Some(q) => format!("{}?{q}", url.path()),
            None => url.path().to_string(),
        };
        stream.write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out).await;
        out
    }

    fn opener(browser: Browser, seen: Arc<Seen>) -> google::Opener {
        Arc::new(move |url: &str| {
            seen.urls.lock().unwrap().push(url.to_string());
            let parsed = reqwest::Url::parse(url).unwrap();
            let param = |k: &str| parsed.query_pairs().find(|(key, _)| key == k).map(|(_, v)| v.into_owned()).unwrap();
            let (redirect, state) = (param("redirect_uri"), param("state"));
            let (query, stray) = match &browser {
                Browser::Answer(q) => (*q, false),
                Browser::StrayThen(q) => (*q, true),
                Browser::Nothing => return Ok(()),
            };
            let query = query.replace("{state}", &state);
            let seen = seen.clone();
            tokio::spawn(async move {
                if stray {
                    let page = get(&format!("{redirect}/favicon.ico")).await;
                    seen.stray.lock().unwrap().push(page);
                }
                let page = get(&format!("{redirect}/?{query}")).await;
                seen.pages.lock().unwrap().push(page);
            });
            Ok(())
        })
    }

    // --- A keychain whose next write of a key can be held, or whose delete
    // of one key fails (review r1) ------------------------------------------

    #[derive(Default)]
    struct Keys {
        inner: Arc<MemoryStore>,
        hold: Mutex<Option<&'static str>>,
        held: AtomicBool,
        released: AtomicBool,
        fail_delete_of: Mutex<Option<&'static str>>,
        /// The next n writes of a key fail (a held write never does).
        fail_writes_of: Mutex<Option<(&'static str, usize)>>,
        /// The next n deletes fail, whatever the key.
        fail_deletes: AtomicUsize,
    }

    impl Keys {
        /// The next write of `key` blocks (on its keychain thread) until `release`.
        fn hold(&self, key: &'static str) {
            self.released.store(false, Ordering::SeqCst);
            self.held.store(false, Ordering::SeqCst);
            *self.hold.lock().unwrap() = Some(key);
        }

        async fn wait_held(&self) {
            for _ in 0..1000 {
                if self.held.load(Ordering::SeqCst) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            self.release();
            panic!("the keychain write was never reached");
        }

        fn release(&self) {
            self.released.store(true, Ordering::SeqCst);
        }

        /// Every attempt of an undo step (three) fails.
        fn refuse_writes_of(&self, key: &'static str) {
            *self.fail_writes_of.lock().unwrap() = Some((key, 3));
        }

        fn refuse_deletes(&self) {
            self.fail_deletes.store(3, Ordering::SeqCst);
        }
    }

    impl google::SecretStore for Keys {
        fn get(&self, key: &str) -> std::result::Result<Option<String>, String> {
            google::SecretStore::get(&*self.inner, key)
        }

        fn set(&self, key: &str, value: &str) -> std::result::Result<(), String> {
            let hold = self.hold.lock().unwrap().take_if(|k| *k == key).is_some();
            if hold {
                self.held.store(true, Ordering::SeqCst);
                while !self.released.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(1));
                }
            } else {
                let mut fail = self.fail_writes_of.lock().unwrap();
                if let Some((k, n)) = fail.as_mut()
                    && *k == key
                {
                    *n -= 1;
                    if *n == 0 {
                        *fail = None;
                    }
                    return Err("Fake keychain error".into());
                }
            }
            google::SecretStore::set(&*self.inner, key, value)
        }

        fn delete(&self, key: &str) -> std::result::Result<(), String> {
            if self.fail_delete_of.lock().unwrap().take_if(|k| *k == key).is_some() {
                return Err("Fake keychain error".into());
            }
            if self.fail_deletes.load(Ordering::SeqCst) > 0 {
                self.fail_deletes.fetch_sub(1, Ordering::SeqCst);
                return Err("Fake keychain error".into());
            }
            google::SecretStore::delete(&*self.inner, key)
        }
    }

    struct Harness {
        fake: Arc<Fake>,
        keys: Arc<Keys>,
        secrets: Arc<MemoryStore>,
        google: Arc<Google>,
        store: Arc<Mutex<Store>>,
        seen: Arc<Seen>,
        changes: Arc<AtomicUsize>,
        clock: Arc<Mutex<Duration>>,
    }

    impl Harness {
        async fn new(browser: Browser) -> Self {
            Self::with_store(browser, Store::open_in_memory().unwrap()).await
        }

        async fn with_store(browser: Browser, store: Store) -> Self {
            let fake = Fake::start().await;
            let keys = Arc::new(Keys::default());
            let secrets = keys.inner.clone();
            let seen = Arc::new(Seen { urls: Mutex::default(), pages: Mutex::default(), stray: Mutex::default() });
            let clock = Arc::new(Mutex::new(Duration::ZERO));
            let start = Instant::now();
            let offset = clock.clone();
            let google = Google::new(fake.endpoints(), keys.clone(), opener(browser, seen.clone()))
                .with_clock(Arc::new(move || start + *offset.lock().unwrap()));
            Self {
                fake,
                keys,
                secrets,
                google: Arc::new(google),
                store: Arc::new(Mutex::new(store)),
                seen,
                changes: Arc::new(AtomicUsize::new(0)),
                clock,
            }
        }

        fn on_change(&self) -> impl Fn() + Send + Sync + 'static {
            let changes = self.changes.clone();
            move || {
                changes.fetch_add(1, Ordering::SeqCst);
            }
        }

        fn changes(&self) -> usize {
            self.changes.load(Ordering::SeqCst)
        }

        fn row(&self) -> Option<Connector> {
            self.store.lock().unwrap().connector(GMAIL).unwrap()
        }

        async fn import(&self) -> Result<Connector> {
            import(&self.store, &self.google, DESKTOP, &self.on_change()).await
        }

        async fn connect(&self) -> Result<ConnectResult> {
            connect(&self.store, &self.google, &self.on_change()).await
        }

        async fn disconnect(&self) -> Result<Connector> {
            disconnect(&self.store, &self.google, &self.on_change()).await
        }

        async fn remove(&self) -> Result<()> {
            remove(&self.store, &self.google, &self.on_change()).await
        }

        async fn access_token(&self) -> Result<String> {
            access_token(&self.store, &self.google, &self.on_change()).await
        }

        /// Imported and connected, with the counters reset.
        async fn connected() -> Self {
            let h = Self::new(Browser::Answer("code=good-code&state={state}")).await;
            h.import().await.unwrap();
            h.connect().await.unwrap();
            h.fake.requests.lock().unwrap().clear();
            h.changes.store(0, Ordering::SeqCst);
            h
        }

        /// The refresh token saved in the keychain (`gmail:token` holds it
        /// with its account and client).
        fn refresh(&self) -> Option<String> {
            self.secrets.value(TOKEN_KEY).map(|entry| google::refresh_in(&entry))
        }

        /// What a failed change must leave as it was: row, client, refresh token.
        fn saved(&self) -> (Option<Connector>, Option<String>, Option<String>) {
            (self.row(), self.secrets.value(CLIENT_KEY), self.secrets.value(TOKEN_KEY))
        }

        fn sql(&self, sql: &str) {
            self.store.lock().unwrap().execute_batch_for_test(sql).unwrap();
        }

        fn expire(&self) {
            *self.clock.lock().unwrap() += Duration::from_secs(3600);
        }

        async fn page(&self) -> String {
            for _ in 0..200 {
                if let Some(page) = self.seen.pages.lock().unwrap().first().cloned() {
                    return page;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("the browser got no page");
        }

        fn auth_url(&self) -> reqwest::Url {
            reqwest::Url::parse(self.seen.urls.lock().unwrap().last().unwrap()).unwrap()
        }
    }

    impl Drop for Harness {
        /// A failed test never leaves a keychain thread blocked.
        fn drop(&mut self) {
            self.keys.release();
        }
    }

    async fn wait_for_url(h: &Harness, count: usize) {
        for _ in 0..400 {
            if h.seen.urls.lock().unwrap().len() >= count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the browser was never opened");
    }

    /// Port still accepting connections?
    async fn port_open(url: &reqwest::Url) -> bool {
        let redirect = url.query_pairs().find(|(k, _)| k == "redirect_uri").unwrap().1.into_owned();
        let redirect = reqwest::Url::parse(&redirect).unwrap();
        TcpStream::connect(("127.0.0.1", redirect.port().unwrap())).await.is_ok()
    }

    // --- Import -----------------------------------------------------------

    #[tokio::test]
    async fn import_saves_the_client() {
        let h = Harness::new(Browser::Nothing).await;
        let connector = h.import().await.unwrap();
        assert_eq!(connector.status, ConnectorStatus::ClientOnly);
        assert_eq!(connector.project_id, "my-kbot-123");
        assert_eq!(connector.client_id, "1234567890-abcdefg.apps.googleusercontent.com");
        let saved: serde_json::Value = serde_json::from_str(&h.secrets.value(CLIENT_KEY).unwrap()).unwrap();
        assert_eq!(saved["client_secret"], SECRET);
        assert_eq!(saved["client_id"], "1234567890-abcdefg.apps.googleusercontent.com");
        assert_eq!(h.changes(), 1);
        assert_eq!(list(&h.store).unwrap(), vec![connector]);
        let json = serde_json::to_string(&list(&h.store).unwrap()).unwrap();
        assert!(!json.contains(SECRET), "the list never carries the secret");
        assert!(json.contains("\"projectId\":\"my-kbot-123\"") && json.contains("\"status\":\"client_only\""), "{json}");
    }

    #[tokio::test]
    async fn rejected_import_changes_nothing() {
        let h = Harness::new(Browser::Nothing).await;
        let web = include_str!("fixtures/google/web.json");
        assert_eq!(import(&h.store, &h.google, web, &h.on_change()).await.unwrap_err().to_string(), google::WEB_CLIENT);
        assert_eq!(list(&h.store).unwrap(), vec![]);
        assert_eq!(h.secrets.value(CLIENT_KEY), None);
        h.import().await.unwrap();
        let before = h.row();
        assert_eq!(import(&h.store, &h.google, "nope", &h.on_change()).await, Err(GoogleError::NotAClient));
        assert_eq!(h.row(), before);
        assert_eq!(h.changes(), 1, "failures don't fire the event");
    }

    #[tokio::test]
    async fn import_keychain_failure_is_e4_and_saves_nothing() {
        let h = Harness::new(Browser::Nothing).await;
        h.secrets.fail_write.store(true, Ordering::SeqCst);
        assert_eq!(h.import().await.unwrap_err().to_string(), "Couldn't save to the keychain: Fake keychain error");
        assert_eq!(h.row(), None);
        assert_eq!(h.changes(), 0);
    }

    #[tokio::test]
    async fn import_while_connected_disconnects_first() {
        let h = Harness::connected().await;
        let other = DESKTOP.replace("my-kbot-123", "other-project");
        let connector = import(&h.store, &h.google, &other, &h.on_change()).await.unwrap();
        assert_eq!(connector.status, ConnectorStatus::ClientOnly);
        assert_eq!(connector.project_id, "other-project");
        assert_eq!(connector.account, None);
        assert_eq!(h.fake.requests("/revoke").len(), 1, "the old sign-in is revoked (R3)");
        assert_eq!(h.refresh(), None);
        assert_eq!(h.google.cached_token(), None);
        // A rejected file while connected changes nothing.
        let h = Harness::connected().await;
        let before = h.row();
        assert_eq!(import(&h.store, &h.google, "{}", &h.on_change()).await, Err(GoogleError::NotAClient));
        assert_eq!(h.row(), before);
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert!(h.fake.requests("/revoke").is_empty());
    }

    // --- Connect ----------------------------------------------------------

    #[tokio::test]
    async fn connect_happy_path() {
        let h = Harness::new(Browser::Answer("code=good-code&state={state}&scope=x")).await;
        h.import().await.unwrap();
        let result = h.connect().await.unwrap();
        assert_eq!(result, ConnectResult { account: EMAIL.into(), status: ConnectorStatus::Connected });
        let row = h.row().unwrap();
        assert_eq!(row.status, ConnectorStatus::Connected);
        assert_eq!(row.account.as_deref(), Some(EMAIL));
        assert_eq!(row.scopes.as_deref(), Some(SCOPE));
        assert!(row.connected_at.is_some());
        assert!(h.secrets.value(CLIENT_KEY).is_some());
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert_eq!(h.google.cached_token().as_deref(), Some(ACCESS));
        assert_eq!(h.changes(), 2, "import + connect");

        // The URL and the code exchange carry a matching PKCE pair.
        let url = h.auth_url();
        let challenge = url.query_pairs().find(|(k, _)| k == "code_challenge").unwrap().1.into_owned();
        let token = form(&h.fake.requests("/token")[0].body);
        assert_eq!(token["grant_type"], "authorization_code");
        assert_eq!(token["code"], "good-code");
        assert_eq!(token["client_secret"], SECRET);
        assert_eq!(google::challenge(&token["code_verifier"]), challenge);
        assert!(token["redirect_uri"].starts_with("http://127.0.0.1:"));
        assert_eq!(h.fake.requests("/gmail/v1/users/me/profile")[0].authorization.as_deref(), Some(&*format!("Bearer {ACCESS}")));

        let page = h.page().await;
        assert!(page.starts_with("HTTP/1.1 200 OK"), "{page}");
        assert!(page.contains("text/html; charset=utf-8"));
        assert!(page.contains(google::SUCCESS_TEXT));
        assert!(!port_open(&url).await, "the listener is gone");
    }

    #[tokio::test]
    async fn no_secrets_in_the_database() {
        let dir = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        let h = Harness::with_store(Browser::Answer("code=good-code&state={state}"), Store::open(dir.clone()).unwrap()).await;
        h.import().await.unwrap();
        h.connect().await.unwrap();
        let mut bytes = Vec::new();
        for file in ["kbot.db", "kbot.db-wal"] {
            if let Ok(b) = std::fs::read(dir.join(file)) {
                bytes.extend(b);
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains(EMAIL), "the scan reads the data that was written");
        for secret in [SECRET, REFRESH, ACCESS] {
            assert!(!text.contains(secret), "{secret} is in kbot.db");
        }
        drop(h);
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn connect_fails(browser: Browser, setup: impl FnOnce(&Fake), expected: &str, page: bool) -> Harness {
        let h = Harness::new(browser).await;
        h.import().await.unwrap();
        setup(&h.fake);
        let err = h.connect().await.unwrap_err();
        assert_eq!(err.to_string(), expected);
        let row = h.row().unwrap();
        assert_eq!(row.status, ConnectorStatus::ClientOnly, "nothing saved");
        assert_eq!(row.account, None);
        assert_eq!(h.refresh(), None, "no refresh token saved");
        assert_eq!(h.google.cached_token(), None);
        assert_eq!(h.changes(), 1, "only the import fired");
        if page {
            let page = h.page().await;
            assert!(page.contains(&google::html_escape(&google::error_text(expected))), "{page}");
        }
        h
    }

    #[tokio::test]
    async fn state_mismatch_is_e7() {
        let h = connect_fails(Browser::Answer("code=x&state=wrong"), |_| {}, google::STATE_MISMATCH, true).await;
        assert!(h.fake.requests("/token").is_empty(), "no exchange");
        assert!(h.page().await.contains("Couldn&#39;t connect: the sign-in didn&#39;t match. Try again. Go back to Kbot to try again."));
    }

    #[tokio::test]
    async fn access_denied_is_e8() {
        connect_fails(Browser::Answer("error=access_denied&state={state}"), |_| {}, google::ACCESS_DENIED, true).await;
    }

    #[tokio::test]
    async fn other_callback_error_is_e15() {
        connect_fails(Browser::Answer("error=server_error&state={state}"), |_| {}, "Google returned an error: server_error", true).await;
    }

    #[tokio::test]
    async fn missing_scope_is_e9_and_revokes() {
        let h = connect_fails(
            Browser::Answer("code=c&state={state}"),
            |f| f.answer("/token", 200, &tokens_json(Some(REFRESH), "openid")),
            google::NO_GMAIL_SCOPE,
            true,
        )
        .await;
        let revoked = h.fake.requests("/revoke");
        assert_eq!(revoked.len(), 1);
        assert_eq!(form(&revoked[0].body)["token"], REFRESH);
    }

    #[tokio::test]
    async fn invalid_client_is_e10() {
        connect_fails(
            Browser::Answer("code=c&state={state}"),
            |f| f.answer("/token", 401, r#"{"error":"invalid_client","error_description":"The OAuth client was not found."}"#),
            google::INVALID_CLIENT,
            true,
        )
        .await;
    }

    #[tokio::test]
    async fn invalid_grant_at_exchange_is_e15() {
        connect_fails(
            Browser::Answer("code=c&state={state}"),
            |f| f.answer("/token", 400, r#"{"error":"invalid_grant"}"#),
            "Google returned an error: invalid_grant",
            true,
        )
        .await;
    }

    #[tokio::test]
    async fn no_refresh_token_is_e15() {
        connect_fails(
            Browser::Answer("code=c&state={state}"),
            |f| f.answer("/token", 200, &tokens_json(None, SCOPE)),
            "Google returned an error: no refresh token",
            true,
        )
        .await;
    }

    #[tokio::test]
    async fn gmail_api_off_is_e12() {
        let h = connect_fails(
            Browser::Answer("code=c&state={state}"),
            |f| {
                f.answer(
                    "/gmail/v1/users/me/profile",
                    403,
                    r#"{"error":{"code":403,"message":"Gmail API has not been used","errors":[{"reason":"accessNotConfigured"}],"status":"PERMISSION_DENIED"}}"#,
                )
            },
            google::GMAIL_API_OFF,
            true,
        )
        .await;
        assert_eq!(h.fake.requests("/revoke").len(), 1, "the new grant is revoked");
    }

    #[tokio::test]
    async fn keychain_failure_at_connect_is_e11() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        h.secrets.fail_write.store(true, Ordering::SeqCst);
        let err = h.connect().await.unwrap_err();
        assert_eq!(err.to_string(), "Couldn't save to the keychain: Fake keychain error");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.refresh(), None);
        assert_eq!(h.fake.requests("/revoke").len(), 1);
        assert!(h.page().await.contains("Couldn&#39;t connect: Couldn&#39;t save to the keychain: Fake keychain error. Go back"));
    }

    #[tokio::test]
    async fn google_unreachable_is_e14() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        // A port nothing listens on.
        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let dead = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        let google = Google::new(
            Endpoints { token: format!("{dead}/token"), revoke: format!("{dead}/revoke"), api: dead.clone(), ..h.fake.endpoints() },
            h.secrets.clone(),
            opener(Browser::Answer("code=c&state={state}"), h.seen.clone()),
        );
        assert_eq!(connect(&h.store, &google, &h.on_change()).await, Err(GoogleError::Offline));
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
        assert!(h.page().await.contains("Couldn&#39;t reach Google. Check your connection and try again. Go back"));
    }

    #[tokio::test]
    async fn no_client_is_e13_and_opens_nothing() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        assert_eq!(h.connect().await.unwrap_err().to_string(), google::NO_CLIENT);
        assert!(h.seen.urls.lock().unwrap().is_empty());
        // A row without its keychain entry is the same.
        h.store.lock().unwrap().set_connector_client(GMAIL, "p", "c").unwrap();
        assert_eq!(h.connect().await, Err(GoogleError::NoClient));
        assert!(h.seen.urls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn browser_failure_is_reported() {
        let h = Harness::new(Browser::Nothing).await;
        h.import().await.unwrap();
        let google = Google::new(h.fake.endpoints(), h.secrets.clone(), Arc::new(|_: &str| Err("no default browser".into())));
        assert_eq!(
            connect(&h.store, &google, &h.on_change()).await.unwrap_err().to_string(),
            "Couldn't open your browser: no default browser"
        );
        assert!(!google.cancel_pending(), "no sign-in left waiting");
    }

    #[tokio::test]
    async fn cancel_is_e5_and_closes_the_port() {
        let h = Harness::new(Browser::Nothing).await;
        h.import().await.unwrap();
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let task = tokio::spawn(async move { connect(&store, &google, &on_change).await });
        wait_for_url(&h, 1).await;
        let url = h.auth_url();
        assert!(port_open(&url).await, "listening while it waits");
        assert!(cancel(&h.google));
        assert_eq!(task.await.unwrap(), Err(GoogleError::Cancelled));
        assert!(!cancel(&h.google), "nothing waits any more");
        assert!(!port_open(&url).await, "the listener is closed");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.changes(), 1);
    }

    #[tokio::test]
    async fn second_connect_cancels_the_first() {
        let h = Harness::new(Browser::Nothing).await;
        h.import().await.unwrap();
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let first = tokio::spawn(async move { connect(&store, &google, &on_change).await });
        wait_for_url(&h, 1).await;
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let second = tokio::spawn(async move { connect(&store, &google, &on_change).await });
        assert_eq!(first.await.unwrap(), Err(GoogleError::Cancelled));
        wait_for_url(&h, 2).await;
        assert!(cancel(&h.google), "the second one is the one waiting");
        assert_eq!(second.await.unwrap(), Err(GoogleError::Cancelled));
    }

    #[tokio::test]
    async fn timeout_is_e6() {
        let h = Harness::new(Browser::Nothing).await;
        h.import().await.unwrap();
        let mut google = Google::new(h.fake.endpoints(), h.secrets.clone(), opener(Browser::Nothing, h.seen.clone()));
        google.connect_timeout = Duration::from_millis(50);
        assert_eq!(connect(&h.store, &google, &h.on_change()).await.unwrap_err().to_string(), google::TIMED_OUT);
        assert!(!port_open(&h.auth_url()).await);
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
    }

    #[tokio::test]
    async fn stray_requests_get_404_and_the_sign_in_completes() {
        let h = Harness::new(Browser::StrayThen("code=c&state={state}")).await;
        h.import().await.unwrap();
        assert_eq!(h.connect().await.unwrap().account, EMAIL);
        let stray = h.seen.stray.lock().unwrap().clone();
        assert_eq!(stray.len(), 1);
        assert!(stray[0].starts_with("HTTP/1.1 404"), "{}", stray[0]);
        assert!(h.page().await.contains(google::SUCCESS_TEXT));
    }

    #[tokio::test]
    async fn connect_again_from_reconnect_overwrites_the_account() {
        let h = Harness::connected().await;
        h.store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Reconnect).unwrap();
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        assert_eq!(h.connect().await.unwrap().account, "other@gmail.com");
        let row = h.row().unwrap();
        assert_eq!(row.status, ConnectorStatus::Connected);
        assert_eq!(row.account.as_deref(), Some("other@gmail.com"));
    }

    // --- access_token -----------------------------------------------------

    #[tokio::test]
    async fn fresh_token_needs_no_http() {
        let h = Harness::connected().await;
        assert_eq!(h.access_token().await.unwrap(), ACCESS);
        assert!(h.fake.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn expired_token_refreshes_once_for_many_callers() {
        let h = Harness::connected().await;
        h.expire();
        *h.fake.token_delay.lock().unwrap() = Duration::from_millis(100);
        h.fake.answer("/token", 200, r#"{"access_token":"at-2","expires_in":3599,"scope":"x"}"#);
        let mut tasks = Vec::new();
        for _ in 0..10 {
            let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
            tasks.push(tokio::spawn(async move { access_token(&store, &google, &on_change).await }));
        }
        for task in tasks {
            assert_eq!(task.await.unwrap().unwrap(), "at-2");
        }
        let refreshes = h.fake.requests("/token");
        assert_eq!(refreshes.len(), 1, "one refresh (R7)");
        let body = form(&refreshes[0].body);
        assert_eq!(body["grant_type"], "refresh_token");
        assert_eq!(body["refresh_token"], REFRESH);
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Connected);
        assert_eq!(h.refresh().as_deref(), Some(REFRESH), "not rotated");
        assert_eq!(h.changes(), 0);
    }

    /// E2E-003 decision T4: Google's `expires_in` alone makes a token stale
    /// (within `EXPIRY_MARGIN` counts as expired), so the fake can force a
    /// refresh without a clock hook.
    #[tokio::test]
    async fn expiring_token_forces_a_refresh() {
        let h = Harness::new(Browser::Answer("code=good-code&state={state}")).await;
        h.fake.answer("/token", 200, &tokens_json(Some(REFRESH), SCOPE).replace("\"expires_in\":3599", "\"expires_in\":0"));
        h.import().await.unwrap();
        h.connect().await.unwrap();
        h.fake.requests.lock().unwrap().clear();

        h.fake.answer("/token", 200, r#"{"access_token":"at-2","expires_in":0}"#);
        assert_eq!(h.access_token().await.unwrap(), "at-2");
        assert_eq!(h.access_token().await.unwrap(), "at-2");
        assert_eq!(h.fake.requests("/token").len(), 2, "expires_in 0: each call refreshes");

        h.fake.answer("/token", 200, r#"{"access_token":"at-3","expires_in":60}"#);
        assert_eq!(h.access_token().await.unwrap(), "at-3");
        assert_eq!(h.access_token().await.unwrap(), "at-3");
        assert_eq!(h.fake.requests("/token").len(), 4, "expires_in 60 is within the margin: still refreshes");

        h.fake.answer("/token", 200, r#"{"access_token":"at-4","expires_in":3600}"#);
        assert_eq!(h.access_token().await.unwrap(), "at-4");
        assert_eq!(h.access_token().await.unwrap(), "at-4");
        assert_eq!(h.fake.requests("/token").len(), 5, "expires_in 3600: the second call is cached");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Connected);
    }

    #[tokio::test]
    async fn after_restart_the_first_call_refreshes() {
        let h = Harness::connected().await;
        h.google.clear_cache();
        h.fake.answer("/token", 200, r#"{"access_token":"at-2","expires_in":3599,"refresh_token":"rt-rotated"}"#);
        assert_eq!(h.access_token().await.unwrap(), "at-2");
        assert_eq!(h.refresh().as_deref(), Some("rt-rotated"), "a rotated refresh token is saved");
    }

    #[tokio::test]
    async fn invalid_grant_turns_to_reconnect() {
        let h = Harness::connected().await;
        h.expire();
        h.fake.answer("/token", 400, r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#);
        assert_eq!(h.access_token().await, Err(GoogleError::Reconnect));
        let row = h.row().unwrap();
        assert_eq!(row.status, ConnectorStatus::Reconnect);
        assert_eq!(row.account.as_deref(), Some(EMAIL), "account kept (R8)");
        assert_eq!(h.refresh(), None, "the dead token is gone (T8)");
        assert!(h.secrets.value(CLIENT_KEY).is_some(), "the client stays");
        assert_eq!(h.changes(), 1);
        // From here on it says Reconnect without calling Google.
        assert_eq!(h.access_token().await, Err(GoogleError::Reconnect));
        assert_eq!(h.fake.requests("/token").len(), 1);
    }

    #[tokio::test]
    async fn missing_keychain_entry_turns_to_reconnect() {
        let h = Harness::connected().await;
        h.expire();
        h.secrets.values.lock().unwrap().remove(TOKEN_KEY);
        assert_eq!(h.access_token().await, Err(GoogleError::Reconnect));
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Reconnect);
        assert_eq!(h.changes(), 1);
        assert!(h.fake.requests("/token").is_empty());
    }

    #[tokio::test]
    async fn offline_refresh_keeps_the_state() {
        let h = Harness::connected().await;
        h.expire();
        h.fake.answer("/token", 503, "<html>down</html>");
        assert_eq!(h.access_token().await, Err(GoogleError::Google("HTTP 503".into())));
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Connected);
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert_eq!(h.changes(), 0);
    }

    #[tokio::test]
    async fn access_token_when_not_connected() {
        let h = Harness::new(Browser::Nothing).await;
        assert_eq!(h.access_token().await, Err(GoogleError::NotConnected));
        h.import().await.unwrap();
        assert_eq!(h.access_token().await, Err(GoogleError::NotConnected));
    }

    #[tokio::test]
    async fn disconnect_during_refresh_saves_nothing() {
        let h = Harness::connected().await;
        h.expire();
        *h.fake.token_delay.lock().unwrap() = Duration::from_millis(200);
        h.fake.answer("/token", 200, r#"{"access_token":"at-late","expires_in":3599,"refresh_token":"rt-late"}"#);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let refresh = tokio::spawn(async move { access_token(&store, &google, &on_change).await });
        for _ in 0..200 {
            if !h.fake.requests("/token").is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        h.disconnect().await.unwrap();
        assert_eq!(refresh.await.unwrap(), Err(GoogleError::NotConnected));
        assert_eq!(h.google.cached_token(), None, "the late token isn't cached");
        assert_eq!(h.refresh(), None, "nor the rotated refresh token saved");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
    }

    // --- Disconnect / remove ----------------------------------------------

    #[tokio::test]
    async fn disconnect_revokes_and_keeps_the_client() {
        let h = Harness::connected().await;
        let connector = h.disconnect().await.unwrap();
        assert_eq!(connector.status, ConnectorStatus::ClientOnly);
        assert_eq!(connector.account, None);
        assert_eq!(connector.project_id, "my-kbot-123");
        let revoked = h.fake.requests("/revoke");
        assert_eq!(revoked.len(), 1);
        assert_eq!(form(&revoked[0].body)["token"], REFRESH);
        assert_eq!(h.refresh(), None);
        assert!(h.secrets.value(CLIENT_KEY).is_some());
        assert_eq!(h.google.cached_token(), None);
        assert_eq!(h.changes(), 1);
        // Connect works again with the same client.
        assert_eq!(h.connect().await.unwrap().account, EMAIL);
        // From client_only it changes nothing (R10).
        h.disconnect().await.unwrap();
        let before = h.row();
        assert_eq!(h.disconnect().await.unwrap(), before.unwrap());
    }

    #[tokio::test]
    async fn disconnect_offline_still_succeeds() {
        let h = Harness::connected().await;
        h.fake.answer("/revoke", 503, "down");
        assert_eq!(h.disconnect().await.unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.refresh(), None);
        // Unreachable altogether (E16).
        let h = Harness::connected().await;
        let google = Google::new(
            Endpoints { revoke: "http://127.0.0.1:9/revoke".into(), ..h.fake.endpoints() },
            h.secrets.clone(),
            Arc::new(|_: &str| Ok(())),
        );
        assert_eq!(disconnect(&h.store, &google, &h.on_change()).await.unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.refresh(), None);
    }

    #[tokio::test]
    async fn disconnect_keychain_failure_is_e17() {
        let h = Harness::connected().await;
        h.secrets.fail_delete.store(true, Ordering::SeqCst);
        let before = h.row();
        assert_eq!(h.disconnect().await.unwrap_err().to_string(), "Couldn't remove from the keychain: Fake keychain error");
        assert_eq!(h.row(), before, "state unchanged");
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert!(h.fake.requests("/revoke").is_empty(), "nothing revoked either");
        assert_eq!(h.changes(), 0);
    }

    #[tokio::test]
    async fn disconnect_from_reconnect() {
        let h = Harness::connected().await;
        h.store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Reconnect).unwrap();
        h.secrets.values.lock().unwrap().remove(TOKEN_KEY);
        let connector = h.disconnect().await.unwrap();
        assert_eq!((connector.status, connector.account), (ConnectorStatus::ClientOnly, None));
        assert!(h.fake.requests("/revoke").is_empty(), "nothing to revoke");
    }

    #[tokio::test]
    async fn disconnect_and_remove_cancel_a_waiting_sign_in() {
        for remove_it in [false, true] {
            let h = Harness::new(Browser::Nothing).await;
            h.import().await.unwrap();
            let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
            let task = tokio::spawn(async move { connect(&store, &google, &on_change).await });
            wait_for_url(&h, 1).await;
            if remove_it {
                h.remove().await.unwrap();
            } else {
                h.disconnect().await.unwrap();
            }
            assert_eq!(task.await.unwrap(), Err(GoogleError::Cancelled), "R9");
        }
    }

    #[tokio::test]
    async fn remove_deletes_everything() {
        let h = Harness::connected().await;
        h.remove().await.unwrap();
        assert_eq!(list(&h.store).unwrap(), vec![]);
        assert_eq!(h.refresh(), None);
        assert_eq!(h.secrets.value(CLIENT_KEY), None);
        assert_eq!(h.fake.requests("/revoke").len(), 1);
        assert_eq!(h.changes(), 1);
        // From none it is a no-op.
        h.remove().await.unwrap();
        assert_eq!(list(&h.store).unwrap(), vec![]);
        assert_eq!(h.fake.requests("/revoke").len(), 1);
    }

    #[tokio::test]
    async fn remove_keychain_failure_is_e17() {
        let h = Harness::new(Browser::Nothing).await;
        h.import().await.unwrap();
        h.secrets.fail_delete.store(true, Ordering::SeqCst);
        assert_eq!(h.remove().await.unwrap_err().to_string(), "Couldn't remove from the keychain: Fake keychain error");
        assert!(h.row().is_some(), "the row stays");
        assert!(h.secrets.value(CLIENT_KEY).is_some());
    }

    #[tokio::test]
    async fn disconnect_with_nothing_imported() {
        let h = Harness::new(Browser::Nothing).await;
        assert_eq!(h.disconnect().await, Err(GoogleError::NoClient));
        assert!(!cancel(&h.google));
    }

    // --- Review r1 regressions --------------------------------------------

    const FAIL_UPDATE: &str =
        "CREATE TRIGGER fail_update BEFORE UPDATE ON connectors BEGIN SELECT RAISE(ABORT, 'fake database error'); END;";
    const FAIL_DELETE: &str =
        "CREATE TRIGGER fail_delete BEFORE DELETE ON connectors BEGIN SELECT RAISE(ABORT, 'fake database error'); END;";
    const KEYCHAIN_SAVE: &str = "Couldn't save to the keychain: Fake keychain error";
    const KEYCHAIN_REMOVE: &str = "Couldn't remove from the keychain: Fake keychain error";

    /// Finding 1 (AC-5): Cancel while the refresh token is being written
    /// waits for the write, then deletes it again and revokes the grant.
    #[tokio::test]
    async fn cancel_during_the_keychain_write_saves_nothing() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        h.keys.hold(TOKEN_KEY);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let mut task = tokio::spawn(async move { connect(&store, &google, &on_change).await });
        h.keys.wait_held().await;
        assert!(cancel(&h.google), "the sign-in is still running");
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut task).await.is_err(), "it waits for the write under way");
        h.keys.release();
        assert_eq!(task.await.unwrap(), Err(GoogleError::Cancelled));
        assert_eq!(h.refresh(), None, "the written token is deleted again");
        let row = h.row().unwrap();
        assert_eq!((row.status, row.account), (ConnectorStatus::ClientOnly, None));
        assert_eq!(h.google.cached_token(), None);
        assert_eq!(h.changes(), 1, "only the import fired");
        let revoked = h.fake.requests("/revoke");
        assert_eq!(revoked.len(), 1, "the new grant is revoked");
        assert_eq!(form(&revoked[0].body)["token"], REFRESH);
        assert!(h.page().await.contains(google::CANCELLED));
    }

    /// Finding 1: cancelling a sign-in that would replace a connected one
    /// keeps the earlier sign-in (row, token, cache) and doesn't revoke.
    #[tokio::test]
    async fn cancelling_a_replacement_sign_in_keeps_the_earlier_one() {
        let h = Harness::connected().await;
        let before = h.saved();
        h.fake.answer("/token", 200, &tokens_json(Some("rt-new"), SCOPE));
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        h.keys.hold(TOKEN_KEY);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let task = tokio::spawn(async move { connect(&store, &google, &on_change).await });
        h.keys.wait_held().await;
        assert!(cancel(&h.google));
        h.keys.release();
        assert_eq!(task.await.unwrap(), Err(GoogleError::Cancelled));
        assert_eq!(h.saved(), before, "the earlier sign-in is put back");
        assert_eq!(h.google.cached_token().as_deref(), Some(ACCESS));
        assert!(h.fake.requests("/revoke").is_empty(), "revoking the new grant would end the kept sign-in too");
        assert_eq!(h.changes(), 0);
    }

    /// Finding 2 (AC-6): Disconnect while a refresh is writing a rotated
    /// token waits for it, and the refresh then caches and returns nothing.
    #[tokio::test]
    async fn disconnect_during_the_rotated_token_write_restores_nothing() {
        let h = Harness::connected().await;
        h.expire();
        h.fake.answer("/token", 200, r#"{"access_token":"at-new","expires_in":3599,"refresh_token":"rt-new"}"#);
        h.keys.hold(TOKEN_KEY);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let refresh = tokio::spawn(async move { access_token(&store, &google, &on_change).await });
        h.keys.wait_held().await;
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let disconnecting = tokio::spawn(async move { disconnect(&store, &google, &on_change).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!disconnecting.is_finished(), "disconnect waits for the write under way");
        h.keys.release();
        assert_eq!(refresh.await.unwrap(), Err(GoogleError::NotConnected));
        assert_eq!(disconnecting.await.unwrap().unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.google.cached_token(), None, "at-new isn't cached");
        assert_eq!(h.refresh(), None, "rt-new isn't left in the keychain");
        let revoked = h.fake.requests("/revoke");
        assert_eq!(revoked.len(), 1);
        assert_eq!(form(&revoked[0].body)["token"], "rt-new", "the newest token is the one revoked");
        assert_eq!(h.access_token().await, Err(GoogleError::NotConnected));
        assert_eq!(h.changes(), 1);
    }

    /// Finding 3: an import that fails at any step keeps the old client,
    /// sign-in and row, revokes nothing and fires no event; from `connected`
    /// and from `reconnect`.
    #[tokio::test]
    async fn failed_import_keeps_the_connection() {
        let other = DESKTOP.replace("my-kbot-123", "other-project");
        for reconnect in [false, true] {
            let h = Harness::connected().await;
            if reconnect {
                h.store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Reconnect).unwrap();
                h.secrets.values.lock().unwrap().remove(TOKEN_KEY);
            }
            let before = h.saved();
            let on_change = h.on_change();
            let import_other = || import(&h.store, &h.google, &other, &on_change);

            // Saving the new client fails (E4).
            h.secrets.fail_write.store(true, Ordering::SeqCst);
            assert_eq!(import_other().await.unwrap_err().to_string(), KEYCHAIN_SAVE);
            assert_eq!(h.saved(), before, "reconnect={reconnect}: client write");

            // Deleting the old refresh token fails (only when there is one).
            if !reconnect {
                h.secrets.fail_delete.store(true, Ordering::SeqCst);
                assert_eq!(import_other().await.unwrap_err().to_string(), KEYCHAIN_REMOVE);
                assert_eq!(h.saved(), before, "token delete");
            }

            // The database refuses the new row.
            h.sql(FAIL_UPDATE);
            assert!(import_other().await.unwrap_err().to_string().contains("fake database error"));
            assert_eq!(h.saved(), before, "reconnect={reconnect}: database");
            h.sql("DROP TRIGGER fail_update;");

            // The old client can't be read: reported, not ignored.
            h.secrets.fail_read.store(true, Ordering::SeqCst);
            assert_eq!(import_other().await.unwrap_err().to_string(), "Couldn't read the keychain: Fake keychain error");
            assert_eq!(h.saved(), before, "reconnect={reconnect}: client read");

            assert!(h.fake.requests("/revoke").is_empty(), "reconnect={reconnect}: nothing revoked");
            assert_eq!(h.changes(), 0, "failures don't fire the event");

            // And it still works afterwards.
            assert_eq!(import_other().await.unwrap().project_id, "other-project");
            assert_eq!(h.refresh(), None);
            assert_eq!(h.fake.requests("/revoke").len(), usize::from(!reconnect));
        }
    }

    /// Finding 4: a rotated refresh token the keychain refuses fails the
    /// call (nothing cached), is kept in memory, and is used and saved by
    /// the next call; Disconnect revokes it.
    #[tokio::test]
    async fn rotated_token_the_keychain_refuses_fails_the_call_and_is_kept() {
        let h = Harness::connected().await;
        h.expire();
        h.fake.answer("/token", 200, r#"{"access_token":"at-new","expires_in":3599,"refresh_token":"rt-new"}"#);
        h.secrets.fail_write.store(true, Ordering::SeqCst);
        assert_eq!(h.access_token().await.unwrap_err().to_string(), KEYCHAIN_SAVE);
        assert_eq!(h.google.cached_token(), None, "not handed out as a success");
        assert_eq!(h.google.unsaved_refresh().as_deref(), Some("rt-new"));
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Connected);

        h.fake.answer("/token", 200, r#"{"access_token":"at-3","expires_in":3599}"#);
        assert_eq!(h.access_token().await.unwrap(), "at-3");
        let refreshes = h.fake.requests("/token");
        assert_eq!(refreshes.len(), 2);
        assert_eq!(form(&refreshes[1].body)["refresh_token"], "rt-new", "the rotated token is the one used");
        assert_eq!(h.refresh().as_deref(), Some("rt-new"), "and now saved");
        assert_eq!(h.google.unsaved_refresh(), None);
        assert_eq!(h.changes(), 0);

        // Disconnect while the rotated token is still unsaved revokes it.
        let h = Harness::connected().await;
        h.expire();
        h.fake.answer("/token", 200, r#"{"access_token":"at-new","expires_in":3599,"refresh_token":"rt-new"}"#);
        h.secrets.fail_write.store(true, Ordering::SeqCst);
        assert!(h.access_token().await.is_err());
        h.disconnect().await.unwrap();
        assert_eq!(h.google.unsaved_refresh(), None);
        assert_eq!(h.refresh(), None);
        assert_eq!(form(&h.fake.requests("/revoke")[0].body)["token"], "rt-new");
    }

    /// Finding 5 (E17): Remove from `connected` that fails deleting the
    /// client, or deleting the row, leaves everything as it was.
    #[tokio::test]
    async fn failed_remove_from_connected_changes_nothing() {
        let h = Harness::connected().await;
        let before = h.saved();
        *h.keys.fail_delete_of.lock().unwrap() = Some(CLIENT_KEY);
        assert_eq!(h.remove().await.unwrap_err().to_string(), KEYCHAIN_REMOVE);
        assert_eq!(h.saved(), before, "client delete");

        h.sql(FAIL_DELETE);
        assert!(h.remove().await.unwrap_err().to_string().contains("fake database error"));
        assert_eq!(h.saved(), before, "row delete");
        h.sql("DROP TRIGGER fail_delete;");

        assert!(h.fake.requests("/revoke").is_empty(), "nothing revoked");
        assert_eq!(h.changes(), 0);
        assert_eq!(h.access_token().await.unwrap(), ACCESS, "still connected");

        h.remove().await.unwrap();
        assert_eq!((h.row(), h.secrets.value(CLIENT_KEY), h.refresh()), (None, None, None));
        assert_eq!(h.fake.requests("/revoke").len(), 1);
    }

    /// Disconnect whose row update fails puts the refresh token back.
    #[tokio::test]
    async fn failed_disconnect_puts_the_token_back() {
        let h = Harness::connected().await;
        let before = h.saved();
        h.sql(FAIL_UPDATE);
        assert!(h.disconnect().await.unwrap_err().to_string().contains("fake database error"));
        assert_eq!(h.saved(), before);
        assert!(h.fake.requests("/revoke").is_empty());
        assert_eq!(h.changes(), 0);
    }

    // --- Review r2 -------------------------------------------------------

    const UNDO_KEYCHAIN_REMOVE: &str = "Kbot couldn't undo a change to Gmail (Couldn't remove from the keychain: Fake keychain error). It will try again before the next change.";
    const UNDO_KEYCHAIN_SAVE: &str = "Kbot couldn't undo a change to Gmail (Couldn't save to the keychain: Fake keychain error). It will try again before the next change.";

    /// Starts a sign-in whose refresh-token write is held, cancels it while
    /// held, runs `before_release`, releases and returns the result.
    async fn cancel_during_write(h: &Harness, before_release: impl FnOnce()) -> Result<ConnectResult> {
        h.keys.hold(TOKEN_KEY);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let task = tokio::spawn(async move { connect(&store, &google, &on_change).await });
        h.keys.wait_held().await;
        assert!(cancel(&h.google), "the sign-in is still running");
        before_release();
        h.keys.release();
        task.await.unwrap()
    }

    /// C1 (Kenny's probe): a replacement sign-in that returns the same
    /// refresh token as the kept one, cancelled during its write, keeps the
    /// earlier sign-in and revokes nothing.
    #[tokio::test]
    async fn cancelling_a_replacement_with_the_same_token_keeps_the_earlier_one() {
        let h = Harness::connected().await;
        let before = h.saved();
        h.fake.answer("/token", 200, &tokens_json(Some(REFRESH), SCOPE));
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        assert_eq!(cancel_during_write(&h, || {}).await, Err(GoogleError::Cancelled));
        assert_eq!(h.saved(), before, "the earlier sign-in is put back");
        assert_eq!(h.google.cached_token().as_deref(), Some(ACCESS));
        assert!(h.fake.requests("/revoke").is_empty(), "revoking the new grant would end the kept sign-in too");
        assert_eq!(h.changes(), 0);
        h.expire();
        assert!(h.access_token().await.is_ok(), "the kept sign-in still refreshes");
    }

    /// C1: any other failure of a replacement sign-in with the same token
    /// (here the database refuses the row) revokes nothing either.
    #[tokio::test]
    async fn failed_replacement_with_the_same_token_revokes_nothing() {
        let h = Harness::connected().await;
        let before = h.saved();
        h.fake.answer("/token", 200, &tokens_json(Some(REFRESH), SCOPE));
        h.sql(FAIL_UPDATE);
        assert!(h.connect().await.unwrap_err().to_string().contains("fake database error"));
        h.sql("DROP TRIGGER fail_update;");
        assert_eq!(h.saved(), before);
        assert!(h.fake.requests("/revoke").is_empty());
    }

    /// C2 (Kenny's probe): the first delete of the written token fails; the
    /// undo retries it, so the cancel saves nothing and reports Cancelled.
    #[tokio::test]
    async fn cancel_cleanup_retries_a_failed_delete() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        let result = cancel_during_write(&h, || h.secrets.fail_delete.store(true, Ordering::SeqCst)).await;
        assert_eq!(result, Err(GoogleError::Cancelled));
        assert_eq!(h.refresh(), None, "the written token is deleted again");
        let row = h.row().unwrap();
        assert_eq!((row.status, row.account), (ConnectorStatus::ClientOnly, None));
        assert_eq!(h.google.cached_token(), None);
        assert!(!h.google.owes());
        assert_eq!(h.changes(), 1, "only the import fired");
        let revoked = h.fake.requests("/revoke");
        assert_eq!(revoked.len(), 1, "the new grant is revoked");
        assert_eq!(form(&revoked[0].body)["token"], REFRESH);
        assert!(h.page().await.contains(google::CANCELLED));
    }

    /// C2: a delete that keeps failing isn't reported as an ordinary cancel:
    /// the call fails with UndoFailed, the grant is revoked, the delete is
    /// owed; the next change fails while the keychain still refuses, then
    /// deletes it before doing its own work.
    #[tokio::test]
    async fn cancel_cleanup_that_keeps_failing_is_reported_and_owed() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        let result = cancel_during_write(&h, || h.keys.refuse_deletes()).await;
        assert_eq!(result.unwrap_err().to_string(), UNDO_KEYCHAIN_REMOVE);
        assert_eq!(h.refresh().as_deref(), Some(REFRESH), "still saved, and said so");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.google.cached_token(), None);
        assert!(h.google.owes());
        assert_eq!(h.fake.requests("/revoke").len(), 1, "nothing to keep: the leftover grant is revoked");
        assert!(h.page().await.contains("undo a change to Gmail"), "the browser page says so too");
        assert_eq!(h.changes(), 1, "only the import fired");

        // The keychain still refuses: the next change fails, changing nothing.
        h.keys.refuse_deletes();
        assert_eq!(h.disconnect().await.unwrap_err().to_string(), UNDO_KEYCHAIN_REMOVE);
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert_eq!(h.changes(), 1);

        // Once it works, the owed delete runs first.
        h.disconnect().await.unwrap();
        assert_eq!(h.refresh(), None);
        assert!(!h.google.owes());
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
    }

    /// C2: cancelling a replacement whose earlier token can't be written back
    /// fails with UndoFailed and revokes nothing (the earlier sign-in is
    /// kept); the row and cache are as before, and the earlier token is put
    /// back before the next refresh uses the keychain.
    #[tokio::test]
    async fn replacement_cancel_whose_token_restore_fails_keeps_the_earlier_grant() {
        let h = Harness::connected().await;
        let row_before = h.row();
        h.fake.answer("/token", 200, &tokens_json(Some("rt-new"), SCOPE));
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        let result = cancel_during_write(&h, || h.keys.refuse_writes_of(TOKEN_KEY)).await;
        assert_eq!(result.unwrap_err().to_string(), UNDO_KEYCHAIN_SAVE);
        assert_eq!(h.row(), row_before);
        assert_eq!(h.refresh().as_deref(), Some("rt-new"), "said, not hidden");
        assert!(h.fake.requests("/revoke").is_empty(), "the earlier sign-in is kept");
        assert_eq!(h.google.cached_token().as_deref(), Some(ACCESS));
        assert!(h.google.owes());
        assert_eq!(h.changes(), 0);

        h.expire();
        h.fake.answer("/token", 200, r#"{"access_token":"at-2","expires_in":3599}"#);
        assert_eq!(h.access_token().await.unwrap(), "at-2");
        assert_eq!(form(&h.fake.requests("/token").last().unwrap().body)["refresh_token"], REFRESH, "the earlier token, put back");
        assert_eq!(h.refresh().as_deref(), Some(REFRESH));
        assert!(!h.google.owes());
    }

    /// C2: putting the row back is checked too.
    #[tokio::test]
    async fn cancel_whose_row_restore_fails_is_reported_and_owed() {
        let h = Harness::connected().await;
        let before = h.saved();
        h.fake.answer("/token", 200, &tokens_json(Some("rt-new"), SCOPE));
        let result = cancel_during_write(&h, || h.sql(FAIL_UPDATE)).await;
        assert_eq!(
            result.unwrap_err().to_string(),
            "Kbot couldn't undo a change to Gmail (fake database error). It will try again before the next change."
        );
        assert!(h.google.owes());
        assert!(h.fake.requests("/revoke").is_empty());
        h.sql("DROP TRIGGER fail_update;");
        h.disconnect().await.unwrap();
        assert!(!h.google.owes());
        assert_eq!(h.refresh(), None);
        assert_eq!(
            form(&h.fake.requests("/revoke")[0].body)["token"],
            google::refresh_in(&before.2.unwrap()),
            "the restored token is the one revoked"
        );
    }

    /// C2: import's undo is checked: the old refresh token that can't be
    /// written back is reported and owed, then put back.
    #[tokio::test]
    async fn import_whose_undo_fails_is_reported_and_owed() {
        let h = Harness::connected().await;
        let before = h.saved();
        let other = DESKTOP.replace("my-kbot-123", "other-project");
        h.sql(FAIL_UPDATE);
        h.keys.refuse_writes_of(TOKEN_KEY);
        assert_eq!(import(&h.store, &h.google, &other, &h.on_change()).await.unwrap_err().to_string(), UNDO_KEYCHAIN_SAVE);
        h.sql("DROP TRIGGER fail_update;");
        assert_eq!((h.row(), h.secrets.value(CLIENT_KEY)), (before.0.clone(), before.1.clone()), "row and client as before");
        assert_eq!(h.refresh(), None);
        assert!(h.fake.requests("/revoke").is_empty());

        h.expire();
        assert!(h.access_token().await.is_ok());
        assert_eq!(h.saved(), before, "the token is back");
        assert_eq!(form(&h.fake.requests("/token").last().unwrap().body)["refresh_token"], REFRESH);
    }

    /// C2: remove's undo is checked the same way.
    #[tokio::test]
    async fn remove_whose_undo_fails_is_reported_and_owed() {
        let h = Harness::connected().await;
        *h.keys.fail_delete_of.lock().unwrap() = Some(CLIENT_KEY);
        h.keys.refuse_writes_of(TOKEN_KEY);
        assert_eq!(h.remove().await.unwrap_err().to_string(), UNDO_KEYCHAIN_SAVE);
        assert!(h.row().is_some());
        assert!(h.fake.requests("/revoke").is_empty());
        assert_eq!(h.changes(), 0);

        h.remove().await.unwrap();
        assert_eq!((h.row(), h.secrets.value(CLIENT_KEY), h.refresh()), (None, None, None));
        assert_eq!(form(&h.fake.requests("/revoke")[0].body)["token"], REFRESH);
        assert!(!h.google.owes());
    }

    // --- Review r3: Kenny's probes (review-r3-evidence/additional-probes.rs)

    #[tokio::test]
    async fn review_restart_must_not_use_cancelled_accounts_refresh_token() {
        let h = Harness::connected().await;
        h.fake.answer("/token", 200, &tokens_json(Some("rt-other-account"), SCOPE));
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        let result = cancel_during_write(&h, || h.keys.refuse_writes_of(TOKEN_KEY)).await;
        assert!(matches!(result, Err(GoogleError::UndoFailed(_))));
        assert_eq!(h.row().unwrap().account.as_deref(), Some(EMAIL));
        // A fresh Google instance models restart; persistent row and keychain survive.
        let restarted = Google::new(h.fake.endpoints(), h.keys.clone(), Arc::new(|_| Ok(())));
        h.fake.answer("/token", 200, r#"{"access_token":"other-account-access","expires_in":3599}"#);
        let result = access_token(&h.store, &restarted, &|| {}).await;
        let request = h.fake.requests("/token").last().unwrap().clone();
        assert!(
            result.is_err() || form(&request.body)["refresh_token"] == REFRESH,
            "restart used cancelled account token {} while row still names {:?}; result={:?}",
            form(&request.body)["refresh_token"],
            h.row().unwrap().account,
            result
        );
    }

    #[tokio::test]
    async fn review_connect_must_settle_client_undo_before_reading_client() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        let earlier = h.google.client().await.unwrap().unwrap().client_id;
        let other = DESKTOP.replace(&earlier, "other-client-id");
        h.sql(FAIL_UPDATE);
        h.keys.refuse_writes_of(CLIENT_KEY);
        // Fail the first import write? refuse_writes_of affects all non-held writes,
        // so hold/release the initial client write to inject failure only into undo.
        *h.keys.fail_writes_of.lock().unwrap() = None;
        h.keys.hold(CLIENT_KEY);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let task = tokio::spawn(async move { import(&store, &google, &other, &on_change).await });
        h.keys.wait_held().await;
        h.keys.refuse_writes_of(CLIENT_KEY);
        h.keys.release();
        assert!(matches!(task.await.unwrap(), Err(GoogleError::UndoFailed(_))));
        h.sql("DROP TRIGGER fail_update;");
        assert!(h.google.owes());
        assert_eq!(h.google.client().await.unwrap().unwrap().client_id, "other-client-id");
        assert!(h.connect().await.is_ok());
        let used = form(&h.fake.requests("/token").last().unwrap().body)["client_id"].clone();
        let saved = h.google.client().await.unwrap().unwrap().client_id;
        assert_eq!(used, saved, "connect exchanged with a client that settle subsequently replaced");
    }

    // --- Review r3: Kenny's two probes (above, unchanged) and restarts ----

    /// A restart: a fresh `Google` on the same row and keychain; owed undo
    /// steps and the cache are gone.
    fn restarted(h: &Harness) -> Google {
        Google::new(h.fake.endpoints(), h.keys.clone(), Arc::new(|_| Ok(())))
    }

    /// M1: while an owed undo still fails, Connect says so before the
    /// browser opens, and nothing is exchanged.
    #[tokio::test]
    async fn connect_while_an_undo_still_fails_reports_it_before_signing_in() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        let other = DESKTOP.replace("1234567890-abcdefg", "other-client-id");
        h.sql(FAIL_UPDATE);
        h.keys.hold(CLIENT_KEY);
        let (store, google, on_change) = (h.store.clone(), h.google.clone(), h.on_change());
        let task = tokio::spawn(async move { import(&store, &google, &other, &on_change).await });
        h.keys.wait_held().await;
        h.keys.refuse_writes_of(CLIENT_KEY);
        h.keys.release();
        assert!(matches!(task.await.unwrap(), Err(GoogleError::UndoFailed(_))));
        h.sql("DROP TRIGGER fail_update;");
        h.keys.refuse_writes_of(CLIENT_KEY);
        let result = h.connect().await;
        assert!(matches!(result, Err(GoogleError::UndoFailed(_))), "{result:?}");
        assert!(h.seen.urls.lock().unwrap().is_empty(), "no browser");
        assert!(h.fake.requests("/token").is_empty(), "no exchange");
        assert!(h.google.owes());
        // Once the keychain works again, Connect settles first and signs in
        // with the client the row names.
        assert!(h.connect().await.is_ok());
        let used = form(&h.fake.requests("/token").last().unwrap().body)["client_id"].clone();
        assert_eq!(used, h.row().unwrap().client_id);
        assert_eq!(used, h.google.client().await.unwrap().unwrap().client_id);
        assert!(!h.google.owes());
    }

    /// M1 after a restart lost the client's undo: the keychain's client
    /// isn't the row's, so Connect asks for the client again, signs in with
    /// neither, and an import puts both right.
    #[tokio::test]
    async fn connect_refuses_a_client_the_row_does_not_name() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        let other = ClientSecret { client_id: "other-client-id".into(), client_secret: "other".into() };
        h.secrets.values.lock().unwrap().insert(CLIENT_KEY.into(), serde_json::to_string(&other).unwrap());
        assert_eq!(h.connect().await, Err(GoogleError::NoClient));
        assert!(h.seen.urls.lock().unwrap().is_empty(), "no browser");
        h.import().await.unwrap();
        assert!(h.connect().await.is_ok());
    }

    /// C2 restart after a failed token restore: the cancelled account's
    /// token is never used; at startup it is deleted and revoked, and the
    /// row (still naming the earlier account) asks to connect again.
    #[tokio::test]
    async fn restart_after_a_failed_token_restore_never_uses_the_cancelled_token() {
        let h = Harness::connected().await;
        h.fake.answer("/token", 200, &tokens_json(Some("rt-other-account"), SCOPE));
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        let result = cancel_during_write(&h, || h.keys.refuse_writes_of(TOKEN_KEY)).await;
        assert!(matches!(result, Err(GoogleError::UndoFailed(_))));
        assert_eq!(h.refresh().as_deref(), Some("rt-other-account"));
        h.fake.requests.lock().unwrap().clear();
        h.changes.store(0, Ordering::SeqCst);

        // Before the startup check: a refresh refuses the token too.
        let google = restarted(&h);
        assert_eq!(access_token(&h.store, &google, &h.on_change()).await, Err(GoogleError::Reconnect));
        assert!(h.fake.requests("/token").is_empty(), "the cancelled account's token is never sent");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Reconnect);
        assert_eq!(h.row().unwrap().account.as_deref(), Some(EMAIL), "the UI still says who");
        assert_eq!(h.refresh(), None);
        assert_eq!(form(&h.fake.requests("/revoke")[0].body)["token"], "rt-other-account");
        assert_eq!(h.changes(), 1);
    }

    /// The same at startup: `recover` cleans up before anything asks.
    #[tokio::test]
    async fn startup_check_after_a_failed_token_restore() {
        let h = Harness::connected().await;
        h.fake.answer("/token", 200, &tokens_json(Some("rt-other-account"), SCOPE));
        h.fake.answer("/gmail/v1/users/me/profile", 200, r#"{"emailAddress":"other@gmail.com"}"#);
        let result = cancel_during_write(&h, || h.keys.refuse_writes_of(TOKEN_KEY)).await;
        assert!(matches!(result, Err(GoogleError::UndoFailed(_))));
        h.fake.requests.lock().unwrap().clear();
        h.changes.store(0, Ordering::SeqCst);

        let google = restarted(&h);
        assert_eq!(recover(&h.store, &google, &h.on_change()).await, Ok(true));
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Reconnect);
        assert_eq!(h.refresh(), None);
        assert_eq!(form(&h.fake.requests("/revoke")[0].body)["token"], "rt-other-account");
        assert_eq!(h.changes(), 1);
        assert_eq!(access_token(&h.store, &google, &h.on_change()).await, Err(GoogleError::Reconnect));
        assert!(h.fake.requests("/token").is_empty());
    }

    /// C2 restart after a failed delete: a sign-in cancelled from
    /// `client_only` whose token couldn't be deleted is never used, and is
    /// deleted and revoked at startup.
    #[tokio::test]
    async fn restart_after_a_failed_delete_never_uses_the_cancelled_token() {
        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        h.import().await.unwrap();
        h.fake.answer("/token", 200, &tokens_json(Some("rt-new"), SCOPE));
        let result = cancel_during_write(&h, || h.keys.refuse_deletes()).await;
        assert!(matches!(result, Err(GoogleError::UndoFailed(_))), "{result:?}");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(h.refresh().as_deref(), Some("rt-new"), "left behind");
        h.fake.requests.lock().unwrap().clear();
        h.changes.store(0, Ordering::SeqCst);

        let google = restarted(&h);
        assert_eq!(access_token(&h.store, &google, &h.on_change()).await, Err(GoogleError::NotConnected));
        assert!(h.fake.requests("/token").is_empty());
        assert_eq!(recover(&h.store, &google, &h.on_change()).await, Ok(true));
        assert_eq!(h.refresh(), None, "not stored indefinitely");
        assert_eq!(h.row().unwrap().status, ConnectorStatus::ClientOnly);
        assert_eq!(form(&h.fake.requests("/revoke")[0].body)["token"], "rt-new");
        assert_eq!(h.changes(), 1);
    }

    /// The startup check leaves a consistent sign-in alone, including a
    /// rotated refresh token (saved with its account and client).
    #[tokio::test]
    async fn startup_check_keeps_a_matching_sign_in_and_a_rotated_token() {
        let h = Harness::connected().await;
        h.expire();
        h.fake.answer("/token", 200, &tokens_json(Some("rt-rotated"), SCOPE));
        h.access_token().await.unwrap();
        h.fake.requests.lock().unwrap().clear();
        h.changes.store(0, Ordering::SeqCst);

        let google = restarted(&h);
        assert_eq!(recover(&h.store, &google, &h.on_change()).await, Ok(false));
        assert_eq!(h.changes(), 0);
        assert!(h.fake.requests("/revoke").is_empty());
        assert_eq!(h.row().unwrap().status, ConnectorStatus::Connected);
        h.fake.answer("/token", 200, &tokens_json(None, SCOPE));
        assert_eq!(access_token(&h.store, &google, &h.on_change()).await, Ok(ACCESS.into()));
        assert_eq!(form(&h.fake.requests("/token")[0].body)["refresh_token"], "rt-rotated");
    }

    /// A token entry with no owner (any other form) counts as not the
    /// row's; nothing at all, or no row, changes nothing.
    #[tokio::test]
    async fn startup_check_edges() {
        let h = Harness::connected().await;
        h.secrets.values.lock().unwrap().insert(TOKEN_KEY.into(), REFRESH.into());
        let google = restarted(&h);
        assert_eq!(access_token(&h.store, &google, &h.on_change()).await, Err(GoogleError::Reconnect));
        assert!(h.fake.requests("/token").is_empty());
        assert_eq!(recover(&h.store, &google, &h.on_change()).await, Ok(false), "already clean");

        let h = Harness::new(Browser::Answer("code=c&state={state}")).await;
        assert_eq!(recover(&h.store, &h.google, &h.on_change()).await, Ok(false));
        h.import().await.unwrap();
        assert_eq!(recover(&h.store, &h.google, &h.on_change()).await, Ok(false));
        assert_eq!(h.changes(), 1, "only the import");
    }

    // --- TASK-019: the picked client file and the help links ----------------

    /// A fresh, empty temp folder for one test.
    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_client_file_reads_a_client_and_refuses_the_rest() {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/fixtures/google/desktop.json");
        assert_eq!(read_client_file(&fixture).as_deref(), Ok(DESKTOP));

        let dir = temp_dir();
        // Exactly the limit is read (parse_client then decides); one byte more isn't.
        let pad = google::MAX_CLIENT_FILE - DESKTOP.len() - r#""pad":"","#.len();
        let exact = DESKTOP.replacen('{', &format!(r#"{{"pad":"{}","#, "x".repeat(pad)), 1);
        assert_eq!(exact.len(), google::MAX_CLIENT_FILE);
        let file = dir.join("exact.json");
        std::fs::write(&file, &exact).unwrap();
        let text = read_client_file(&file).unwrap();
        assert_eq!(text, exact);
        assert_eq!(google::parse_client(&text).unwrap().project_id, "my-kbot-123");

        let big = dir.join("big.json");
        std::fs::write(&big, format!("{exact} ")).unwrap();
        assert_eq!(read_client_file(&big), Err(GoogleError::NotAClient), "over the limit");

        let binary = dir.join("binary.json");
        std::fs::write(&binary, [b'{', 0xff, 0xfe, b'}']).unwrap();
        assert_eq!(read_client_file(&binary), Err(GoogleError::NotAClient), "not UTF-8");

        assert_eq!(read_client_file(&dir.join("missing.json")), Err(GoogleError::NotAClient), "missing");
        assert_eq!(read_client_file(&dir), Err(GoogleError::NotAClient), "a folder");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn import_file_imports_like_import_google_client() {
        let h = Harness::new(Browser::Nothing).await;
        let dir = temp_dir();
        let file = dir.join("client.json");
        std::fs::write(&file, DESKTOP).unwrap();
        let row = import_file(&h.store, &h.google, &file, &h.on_change()).await.unwrap();
        assert_eq!(row.status, ConnectorStatus::ClientOnly);
        assert_eq!(row.project_id, "my-kbot-123");
        assert_eq!(h.row(), Some(row));
        assert_eq!(h.changes(), 1);
        let saved: ClientSecret = serde_json::from_str(&h.secrets.value(CLIENT_KEY).unwrap()).unwrap();
        assert_eq!(saved.client_secret, SECRET);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn import_file_refusals_change_nothing() {
        let h = Harness::new(Browser::Nothing).await;
        let dir = temp_dir();
        let web = dir.join("web.json");
        std::fs::write(&web, include_str!("fixtures/google/web.json")).unwrap();
        assert_eq!(import_file(&h.store, &h.google, &web, &h.on_change()).await, Err(GoogleError::WebClient));
        assert_eq!(import_file(&h.store, &h.google, &dir.join("gone.json"), &h.on_change()).await, Err(GoogleError::NotAClient));
        assert_eq!(h.saved(), (None, None, None));
        assert_eq!(h.changes(), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// TASK-021 U17: `search` is Google's help page; the others unchanged.
    #[test]
    fn help_url_knows_only_three_topics() {
        assert_eq!(help_url("setup"), Ok("https://github.com/didicook/Kbot#connect-gmail"));
        assert_eq!(help_url("publish"), Ok("https://github.com/didicook/Kbot#publish-your-app"));
        assert_eq!(help_url("search"), Ok("https://support.google.com/mail/answer/7190"));
        for topic in ["", "https://evil.example", "SETUP", " setup", "publish ", "Search", "search "] {
            assert_eq!(help_url(topic), Err("Unknown help topic".to_string()), "{topic:?}");
        }
    }

    #[test]
    fn open_help_opens_only_the_fixed_url() {
        let opened = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = opened.clone();
        let opener: google::Opener = Arc::new(move |url: &str| {
            seen.lock().unwrap().push(url.to_string());
            Ok(())
        });
        let google = Google::new(Endpoints::google(), Arc::new(MemoryStore::default()), opener);
        assert_eq!(open_help(&google, "setup"), Ok(()));
        assert_eq!(open_help(&google, "publish"), Ok(()));
        assert_eq!(open_help(&google, "search"), Ok(()));
        assert_eq!(open_help(&google, "https://evil.example"), Err("Unknown help topic".to_string()));
        assert_eq!(*opened.lock().unwrap(), [HELP_SETUP_URL, HELP_PUBLISH_URL, HELP_SEARCH_URL]);

        let failing: google::Opener = Arc::new(|_: &str| Err("no browser".to_string()));
        let google = Google::new(Endpoints::google(), Arc::new(MemoryStore::default()), failing);
        assert_eq!(open_help(&google, "setup"), Err("Couldn't open your browser: no browser".to_string()));
    }

    /// TASK-023 U10: only a `connected` row counts.
    #[test]
    fn gmail_connected_only_when_connected() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        assert!(!gmail_connected(&store), "no row");
        store.lock().unwrap().set_connector_client(GMAIL, "my-kbot-123", "client-1").unwrap();
        assert!(!gmail_connected(&store), "client only");
        store.lock().unwrap().set_connector_connected(GMAIL, EMAIL, SCOPE, 1).unwrap();
        assert!(gmail_connected(&store), "connected");
        store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Reconnect).unwrap();
        assert!(!gmail_connected(&store), "sign-in expired");
        store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Connected).unwrap();
        assert!(gmail_connected(&store));
        store.lock().unwrap().clear_connector_connection(GMAIL).unwrap();
        assert!(!gmail_connected(&store), "disconnected");
    }

    /// TASK-024 U1: permissions are read with defaults filled in, saved in
    /// full, and kept by every write but Remove.
    #[test]
    fn permissions_default_and_saved() {
        use crate::models::ToolPermission::{Allow, Ask, Block};
        let store = Mutex::new(Store::open_in_memory().unwrap());
        let raw = || store.lock().unwrap().connector_permissions(GMAIL).unwrap();
        let all = |p: ToolPermission| crate::mcp_server::TOOLS.iter().map(|t| (t.to_string(), p)).collect::<BTreeMap<_, _>>();
        // No row: every default, and nothing to save to.
        assert_eq!(raw(), None);
        assert_eq!(permissions(&store).unwrap(), all(Allow));
        assert_eq!(set_permission(&store, "gmail_get_thread", Ask), Err("Import your Google client first.".to_string()));
        assert_eq!(set_permission(&store, "gmail_send_message", Ask), Err("Unknown Gmail tool: gmail_send_message".to_string()));
        // A new row holds `{}`: every default.
        store.lock().unwrap().set_connector_client(GMAIL, "my-kbot-123", "client-1").unwrap();
        assert_eq!(raw().as_deref(), Some("{}"));
        assert_eq!(permissions(&store).unwrap(), all(Allow));
        // A change returns and stores the whole map.
        let mut expected = all(Allow);
        expected.insert("gmail_get_thread".into(), Ask);
        assert_eq!(set_permission(&store, "gmail_get_thread", Ask).unwrap(), expected);
        assert_eq!(permissions(&store).unwrap(), expected);
        let stored: BTreeMap<String, ToolPermission> = serde_json::from_str(&raw().unwrap()).unwrap();
        assert_eq!(stored, expected);
        assert!(raw().unwrap().contains(r#""gmail_get_thread":"ask""#), "{:?}", raw());
        assert_eq!(set_permission(&store, "", Block), Err("Unknown Gmail tool: ".to_string()));
        assert_eq!(permissions(&store).unwrap(), expected, "a refused change saves nothing");
        // Bad JSON, a bad value and an extra key: defaults; the extra key is dropped on the next write.
        let put = |json: &str| store.lock().unwrap().set_connector_permissions(GMAIL, json).unwrap();
        for bad in ["not json", "[1,2]", "null", r#""ask""#] {
            put(bad);
            assert_eq!(permissions(&store).unwrap(), all(Allow), "{bad}");
        }
        put(r#"{"gmail_list_labels":"never","gmail_get_message":"block","gmail_send_message":"allow","gmail_search_threads":7}"#);
        let mut expected = all(Allow);
        expected.insert("gmail_get_message".into(), Block);
        assert_eq!(permissions(&store).unwrap(), expected);
        expected.insert("gmail_search_threads".into(), Ask);
        assert_eq!(set_permission(&store, "gmail_search_threads", Ask).unwrap(), expected);
        assert!(!raw().unwrap().contains("gmail_send_message"), "{:?}", raw());
        assert_eq!(serde_json::from_str::<BTreeMap<String, ToolPermission>>(&raw().unwrap()).unwrap(), expected);
        // Kept by re-import, sign-in, disconnect, status changes and restore.
        let kept = |what: &str| assert_eq!(permissions(&store).unwrap(), expected, "{what}");
        store.lock().unwrap().set_connector_connected(GMAIL, EMAIL, SCOPE, 1).unwrap();
        kept("connected");
        let row = store.lock().unwrap().connector(GMAIL).unwrap().unwrap();
        store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Reconnect).unwrap();
        kept("reconnect");
        store.lock().unwrap().set_connector_status(GMAIL, ConnectorStatus::Connected).unwrap();
        kept("reconnected");
        store.lock().unwrap().clear_connector_connection(GMAIL).unwrap();
        kept("disconnected");
        store.lock().unwrap().set_connector_client(GMAIL, "other-project", "client-2").unwrap();
        kept("another client");
        store.lock().unwrap().restore_connector(&row).unwrap();
        kept("restored");
        // Remove resets them.
        store.lock().unwrap().delete_connector(GMAIL).unwrap();
        assert_eq!(raw(), None);
        assert_eq!(permissions(&store).unwrap(), all(Allow));
        store.lock().unwrap().set_connector_client(GMAIL, "my-kbot-123", "client-1").unwrap();
        assert_eq!(permissions(&store).unwrap(), all(Allow));
        assert_eq!(store.lock().unwrap().set_connector_permissions("nope", "{}"), Err("unknown connector nope".to_string()));
        // A database error is an error.
        store.lock().unwrap().execute_batch_for_test("ALTER TABLE connectors RENAME COLUMN permissions TO perms").unwrap();
        assert!(matches!(permissions(&store), Err(GoogleError::Database(_))));
        assert!(set_permission(&store, "gmail_get_thread", Ask).unwrap_err().contains("permissions"));
    }
}
