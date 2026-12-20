//! Local persistence: a SQLite database (`kbot.db`) in the OS app-data
//! directory. The schema is created and upgraded by `migrate::run` on open.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use rusqlite::types::Type;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::memory;
use crate::migrate;
use crate::models::{
    AgentConfig, AppSettings, Avatar, Bot, Connector, ConnectorStatus, DEFAULT_MODEL, DEFAULT_ROTATE_TOKENS, Flow, Memory, MemoryItem, MemoryItemPatch, MemoryKind,
    MemoryOps, MemoryRevision, MemorySource, Message, MessageBody, Provider, RevisionReason, ROTATE_CHOICES, SetupState, Tag,
    Team, TeamMode,
};
use crate::setup::Step;

pub struct Store {
    conn: Connection,
}

/// `bots` plus `tag_ids`, the bot's tag ids as a JSON array in the order added.
const BOTS: &str = "SELECT bots.*,
        (SELECT json_group_array(tag_id)
         FROM (SELECT tag_id FROM bot_tags WHERE bot_id = bots.id ORDER BY added_at, rowid)) AS tag_ids
    FROM bots";

/// `teams` plus `member_ids`, its members (not the lead) as a JSON array in order.
const TEAMS: &str = "SELECT teams.*,
        (SELECT json_group_array(id)
         FROM (SELECT id FROM bots WHERE team_id = teams.id AND id != teams.lead_id
               ORDER BY team_order, created_at, rowid)) AS member_ids
    FROM teams";

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Lowercase serde name of a unit enum variant, e.g. `BotIcon::Happy` -> "happy".
fn to_text<T: Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(s)) => s,
        other => panic!("expected a string-serialized enum, got {other:?}"),
    }
}

fn session_column(provider: Provider) -> &'static str {
    match provider {
        Provider::Claude => "claude_session_id",
        Provider::Codex => "codex_session_id",
        Provider::Antigravity => "antigravity_session_id",
    }
}

fn from_text<T: DeserializeOwned>(row: &Row, column: &str) -> rusqlite::Result<T> {
    let text: String = row.get(column)?;
    serde_json::from_value(serde_json::Value::String(text)).map_err(|e| {
        let idx = row.as_ref().column_index(column).unwrap_or_default();
        rusqlite::Error::FromSqlConversionFailure(idx, Type::Text, Box::new(e))
    })
}

fn from_json<T: DeserializeOwned>(row: &Row, column: &str) -> rusqlite::Result<T> {
    let text: String = row.get(column)?;
    serde_json::from_str(&text).map_err(|e| {
        let idx = row.as_ref().column_index(column).unwrap_or_default();
        rusqlite::Error::FromSqlConversionFailure(idx, Type::Text, Box::new(e))
    })
}

fn bot_from_row(row: &Row) -> rusqlite::Result<Bot> {
    let color: String = row.get("color")?;
    let avatar = match row.get::<_, String>("kind")?.as_str() {
        // Pictures are stored as icons with no color (see `insert_bot`).
        "icon" if color.is_empty() => Avatar::Image { image: from_text(row, "icon")? },
        "icon" => Avatar::Icon { icon: from_text(row, "icon")?, color },
        _ => Avatar::Shape { shape: from_text(row, "shape")?, color },
    };
    let setup_state: SetupState = from_text(row, "setup_state")?;
    Ok(Bot {
        id: row.get("id")?,
        name: row.get("name")?,
        avatar,
        pinned: row.get("pinned")?,
        updated_at: row.get("updated_at")?,
        preview: row.get("preview")?,
        setup_state,
        config: from_json(row, "config")?,
        last_run_at: row.get("last_run_at")?,
        editing: setup_state == SetupState::Done && row.get::<_, Option<String>>("setup_step")?.is_some(),
        unread: row.get("unread")?,
        tags: from_json(row, "tag_ids")?,
        team_id: row.get("team_id")?,
        team_role: row.get("team_role")?,
    })
}

fn team_from_row(row: &Row) -> rusqlite::Result<Team> {
    // A flow that no longer parses (e.g. from a newer version) is dropped, not fatal.
    let flow: Flow = serde_json::from_str(&row.get::<_, String>("flow")?).unwrap_or_default();
    Ok(Team {
        id: row.get("id")?,
        name: row.get("name")?,
        purpose: row.get("purpose")?,
        color: row.get("color")?,
        lead_id: row.get("lead_id")?,
        mode: from_text(row, "mode")?,
        flow,
        collapsed: row.get("collapsed")?,
        updated_at: row.get("updated_at")?,
        preview: row.get("preview")?,
        unread: row.get("unread")?,
        members: from_json(row, "member_ids")?,
        activity: None,
    })
}

fn tag_from_row(row: &Row) -> rusqlite::Result<Tag> {
    Ok(Tag { id: row.get("id")?, name: row.get("name")?, color: row.get("color")? })
}

const CONNECTORS: &str = "SELECT id, project_id, client_id, account, scopes, status, connected_at FROM connectors";

fn connector_from_row(row: &Row) -> rusqlite::Result<Connector> {
    Ok(Connector {
        id: row.get("id")?,
        project_id: row.get("project_id")?,
        client_id: row.get("client_id")?,
        account: row.get("account")?,
        scopes: row.get("scopes")?,
        status: from_text(row, "status")?,
        connected_at: row.get("connected_at")?,
    })
}

/// "A tag named “x” already exists" instead of SQLite's UNIQUE error.
fn tag_err(name: &str) -> impl Fn(rusqlite::Error) -> String + '_ {
    move |e| match e {
        rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation => {
            format!("A tag named “{name}” already exists")
        }
        e => e.to_string(),
    }
}

fn message_from_row(row: &Row) -> rusqlite::Result<Message> {
    let body: String = row.get("body")?;
    Ok(Message {
        id: row.get("id")?,
        created_at: row.get("created_at")?,
        body: serde_json::from_str(&body).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, Type::Text, Box::new(e))
        })?,
    })
}

fn memory_item_from_row(row: &Row) -> rusqlite::Result<MemoryItem> {
    let kind: String = row.get("kind")?;
    let source: String = row.get("source")?;
    Ok(MemoryItem {
        id: row.get("id")?,
        kind: MemoryKind::parse(&kind).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(0, Type::Text, format!("unknown memory kind {kind}").into())
        })?,
        text: row.get("text")?,
        source: if source == "user" { MemorySource::User } else { MemorySource::Auto },
        pinned: row.get("pinned")?,
        importance: row.get("importance")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

const MEMORY_ITEMS: &str = "SELECT id, kind, text, source, pinned, importance, created_at, updated_at
    FROM bot_memory_items WHERE bot_id = ?1 AND archived = 0
    ORDER BY pinned DESC, source = 'user' DESC, importance DESC, updated_at DESC, id";

/// Active facts of a bot in fill order (R14).
fn memory_items(conn: &Connection, bot_id: &str) -> Result<Vec<MemoryItem>, String> {
    let mut items: Vec<MemoryItem> = conn
        .prepare_cached(MEMORY_ITEMS)
        .map_err(err)?
        .query_map([bot_id], memory_item_from_row)
        .map_err(err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(err)?;
    memory::sort(&mut items);
    Ok(items)
}

/// `(summary, version, watermark_at, updated_at)`; empty defaults without a row.
fn memory_row(conn: &Connection, bot_id: &str) -> Result<(String, i64, Option<i64>, Option<i64>), String> {
    Ok(conn
        .query_row(
            "SELECT summary, version, watermark_at, updated_at FROM bot_memory WHERE bot_id = ?1",
            [bot_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)?)),
        )
        .optional()
        .map_err(err)?
        // A row made by a no-op (version 0) still reads as never written.
        .map(|(summary, version, watermark, updated)| (summary, version, watermark, (version > 0).then_some(updated)))
        .unwrap_or_default())
}

/// A bot without a `bot_memory` row has empty memory; the row is made on the first write.
fn ensure_memory_row(conn: &Connection, bot_id: &str, now: i64) -> Result<(), String> {
    conn.execute(
        "INSERT INTO bot_memory (bot_id, updated_at) VALUES (?1, ?2) ON CONFLICT (bot_id) DO NOTHING",
        params![bot_id, now],
    )
    .map_err(err)?;
    Ok(())
}

fn check_version(conn: &Connection, bot_id: &str, expected: Option<i64>) -> Result<(), String> {
    match expected {
        Some(v) if memory_row(conn, bot_id)?.1 != v => Err(memory::MEMORY_CHANGED.into()),
        _ => Ok(()),
    }
}

/// Saves the memory as it is now (before a change) as an undo snapshot and
/// keeps the newest `MAX_REVISIONS` undo steps (`purge_revisions`).
fn memory_snapshot(conn: &Connection, bot_id: &str, reason: RevisionReason, now: i64) -> Result<(), String> {
    let (summary, version, ..) = memory_row(conn, bot_id)?;
    let items = serde_json::to_string(&memory_items(conn, bot_id)?).map_err(err)?;
    conn.execute(
        "INSERT INTO bot_memory_revisions (bot_id, version, summary, items, reason, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![bot_id, version, summary, items, reason.label(), now],
    )
    .map_err(err)?;
    purge_revisions(conn, bot_id)
}

/// Keeps the newest `MAX_REVISIONS` undo steps (revisions whose reason isn't
/// `undo`) and the `undo` rows written since the oldest of them (at most
/// `MAX_REVISIONS` too). `undo` rows don't take a step's place, so mixing
/// Undo and new edits still leaves 10 steps to go back (review r1 m1).
fn purge_revisions(conn: &Connection, bot_id: &str) -> Result<(), String> {
    let max = memory::MAX_REVISIONS as i64;
    conn.execute(
        "DELETE FROM bot_memory_revisions WHERE bot_id = ?1 AND reason <> 'undo' AND id NOT IN
            (SELECT id FROM bot_memory_revisions WHERE bot_id = ?1 AND reason <> 'undo' ORDER BY id DESC LIMIT ?2)",
        params![bot_id, max],
    )
    .map_err(err)?;
    conn.execute(
        "DELETE FROM bot_memory_revisions WHERE bot_id = ?1 AND reason = 'undo' AND (
            id < (SELECT MIN(id) FROM bot_memory_revisions WHERE bot_id = ?1 AND reason <> 'undo')
            OR id NOT IN (SELECT id FROM bot_memory_revisions WHERE bot_id = ?1 AND reason = 'undo' ORDER BY id DESC LIMIT ?2))",
        params![bot_id, max],
    )
    .map_err(err)?;
    Ok(())
}

/// Keeps the newest `MAX_ARCHIVED` archived facts of a bot.
fn purge_archived(conn: &Connection, bot_id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM bot_memory_items WHERE bot_id = ?1 AND archived = 1 AND rowid NOT IN
            (SELECT rowid FROM bot_memory_items WHERE bot_id = ?1 AND archived = 1
             ORDER BY updated_at DESC, rowid DESC LIMIT ?2)",
        params![bot_id, memory::MAX_ARCHIVED as i64],
    )
    .map_err(err)?;
    Ok(())
}

/// R11: one more version, `updated_at = now`. `expected` guards a write
/// against a concurrent one (`MEMORY_CHANGED`).
fn bump_memory(conn: &Connection, bot_id: &str, expected: Option<i64>, now: i64) -> Result<i64, String> {
    let updated = conn
        .execute(
            "UPDATE bot_memory SET version = version + 1, updated_at = ?2
             WHERE bot_id = ?1 AND (?3 IS NULL OR version = ?3)",
            params![bot_id, now, expected],
        )
        .map_err(err)?;
    if updated == 0 {
        return Err(memory::MEMORY_CHANGED.into());
    }
    conn.query_row("SELECT version FROM bot_memory WHERE bot_id = ?1", [bot_id], |r| r.get(0)).map_err(err)
}

/// The revision Undo goes back to: the newest one that isn't itself the
/// state before an Undo (TASK-006). `(id, summary, items JSON)`.
fn undo_target(conn: &Connection, bot_id: &str) -> Result<Option<(i64, String, String)>, String> {
    conn.query_row(
        "SELECT id, summary, items FROM bot_memory_revisions WHERE bot_id = ?1 AND reason != 'undo'
         ORDER BY id DESC LIMIT 1",
        [bot_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()
    .map_err(err)
}

/// Puts a snapshot's summary and facts back exactly (facts not in it are
/// archived; its facts come back with their kind, source, pin and
/// importance). No snapshot, bump or purge: the caller does those.
fn restore_snapshot(conn: &Connection, bot_id: &str, summary: &str, items: &[MemoryItem], now: i64) -> Result<(), String> {
    conn.execute("UPDATE bot_memory SET summary = ?2 WHERE bot_id = ?1", params![bot_id, summary]).map_err(err)?;
    for active in memory_items(conn, bot_id)? {
        if !items.iter().any(|i| i.id == active.id) {
            archive_item(conn, &active.id, now)?;
        }
    }
    for i in items {
        conn.execute(
            "INSERT INTO bot_memory_items (id, bot_id, kind, text, source, pinned, importance, archived, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)
             ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, text = excluded.text, source = excluded.source,
                pinned = excluded.pinned, importance = excluded.importance, archived = 0,
                created_at = excluded.created_at, updated_at = excluded.updated_at",
            params![i.id, bot_id, i.kind.label(), i.text, i.source.label(), i.pinned, i.importance, i.created_at, i.updated_at],
        )
        .map_err(err)?;
    }
    Ok(())
}

fn archive_item(conn: &Connection, item_id: &str, now: i64) -> Result<(), String> {
    conn.execute("UPDATE bot_memory_items SET archived = 1, updated_at = ?2 WHERE id = ?1", params![item_id, now])
        .map_err(err)?;
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// Lines `log_memory` wrote on this thread, so tests can check them.
    static MEMORY_LOG: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Logs a memory decision (e.g. a summarizer op that was dropped) to stderr.
pub(crate) fn log_memory(line: String) {
    #[cfg(test)]
    MEMORY_LOG.with(|log| log.borrow_mut().push(line.clone()));
    eprintln!("{line}");
}

/// The memory log lines of this thread since the last call (tests only).
#[cfg(test)]
pub(crate) fn take_memory_log() -> Vec<String> {
    MEMORY_LOG.with(|log| std::mem::take(&mut *log.borrow_mut()))
}

/// Every provider's session was forgotten: forgets what they saw of memory
/// and the measured session size (TASK-007).
const RESET_SESSIONS: &str =
    "UPDATE bot_memory SET injected = '{}', context_tokens = 0, context_provider = NULL WHERE bot_id = ?1";

/// Forgets `provider`'s session record in `bot_memory` (`?1` bot, `?2`
/// provider): what it saw of memory, and its measured size when the size is
/// that provider's.
const FORGET_PROVIDER_SESSION: &str = "UPDATE bot_memory SET
       injected = CASE WHEN json_valid(injected) THEN json_remove(injected, '$.' || ?2) ELSE injected END,
       context_tokens = CASE WHEN context_provider = ?2 THEN 0 ELSE context_tokens END,
       context_provider = CASE WHEN context_provider = ?2 THEN NULL ELSE context_provider END
     WHERE bot_id = ?1";

/// What one turn sends of a bot's memory (TASK-004).
#[derive(Debug, Clone, PartialEq)]
pub struct TurnMemory {
    /// The memory version the turn was built from; recorded as seen once
    /// the CLI takes the turn.
    pub version: i64,
    /// The `# Memory` section for the system prompt (`""` when empty).
    pub block: String,
    /// The `<memory_update>` to put in front of a resumed session's prompt.
    pub update: Option<String>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Store {
    /// Opens (creating on first run) `dir/kbot.db` and applies pending migrations.
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(err)?;
        Self::init(Connection::open(dir.join("kbot.db")).map_err(err)?)
    }

    #[cfg(test)]
    pub(crate) fn open_in_memory() -> Result<Self, String> {
        Self::init(Connection::open_in_memory().map_err(err)?)
    }

    fn init(mut conn: Connection) -> Result<Self, String> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )
        .map_err(err)?;
        migrate::run(&mut conn).map_err(|e| format!("database migration failed: {e}"))?;
        Ok(Self { conn })
    }

    /// Pinned bots first, then newest first.
    pub fn bots(&self) -> Vec<Bot> {
        self.query_bots(&format!("{BOTS} ORDER BY pinned DESC, created_at DESC, rowid DESC"))
    }

    /// Set-up bots with a scheduled job, for the scheduler.
    pub fn scheduled_bots(&self) -> Vec<Bot> {
        self.query_bots(&format!(
            "{BOTS} WHERE setup_state != 'pending' AND json_extract(config, '$.schedule') IS NOT NULL"
        ))
    }

    fn query_bots(&self, sql: &str) -> Vec<Bot> {
        let query = || -> rusqlite::Result<Vec<Bot>> {
            self.conn.prepare_cached(sql)?.query_map([], bot_from_row)?.collect()
        };
        query().unwrap_or_else(|e| {
            eprintln!("list bots failed: {e}");
            Vec::new()
        })
    }

    pub fn bot(&self, bot_id: &str) -> Result<Bot, String> {
        self.conn
            .query_row(&format!("{BOTS} WHERE id = ?1"), [bot_id], bot_from_row)
            .optional()
            .map_err(err)?
            .ok_or_else(|| format!("unknown bot {bot_id}"))
    }

    pub fn messages(&self, bot_id: &str) -> Vec<Message> {
        let query = || -> rusqlite::Result<Vec<Message>> {
            self.conn
                .prepare_cached(
                    "SELECT id, created_at, body FROM messages
                     WHERE bot_id = ?1 ORDER BY created_at, rowid",
                )?
                .query_map([bot_id], message_from_row)?
                .collect()
        };
        query().unwrap_or_else(|e| {
            eprintln!("list messages failed: {e}");
            Vec::new()
        })
    }

    pub fn insert_bot(&mut self, bot: Bot) -> Result<(), String> {
        // `kind` only allows 'icon' and 'shape' (migration 0001), and widening
        // it means rebuilding `bots`, so a picture is an icon with no color.
        let (kind, icon, shape, color) = match &bot.avatar {
            Avatar::Image { image } => ("icon", Some(to_text(image)), None, ""),
            Avatar::Icon { icon, color } => ("icon", Some(to_text(icon)), None, color.as_str()),
            Avatar::Shape { shape, color } => ("shape", None, Some(to_text(shape)), color.as_str()),
        };
        self.conn
            .execute(
                "INSERT INTO bots (id, name, kind, icon, shape, color, pinned, created_at, updated_at, preview,
                                   setup_state, config, last_run_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?10, ?11, ?12)",
                params![
                    bot.id,
                    bot.name,
                    kind,
                    icon,
                    shape,
                    color,
                    bot.pinned,
                    bot.updated_at,
                    bot.preview,
                    to_text(&bot.setup_state),
                    serde_json::to_string(&bot.config).map_err(err)?,
                    bot.last_run_at,
                ],
            )
            .map_err(err)?;
        Ok(())
    }

    /// Appends a message and refreshes the bot's sidebar preview/time.
    pub fn push_message(&mut self, bot_id: &str, message: Message) -> Result<Message, String> {
        let tx = self.conn.transaction().map_err(err)?;
        let preview = match &message.body {
            MessageBody::User { text } | MessageBody::Agent { text, .. } => Some(text.clone()),
            MessageBody::Member { name, text, .. } => Some(format!("{name}: {text}")),
            MessageBody::Brief { from, text, .. } => Some(format!("{from}: {text}")),
            MessageBody::Permission { questions, .. } if !questions.is_empty() => Some(questions[0].question.clone()),
            MessageBody::Permission { tool, .. } => Some(format!("Wants to use {tool}. Approve?")),
            _ => None,
        };
        let mut updated = 0;
        for table in ["bots", "teams"] {
            if updated == 0 {
                updated = tx
                    .execute(
                        &format!("UPDATE {table} SET updated_at = ?2, preview = COALESCE(?3, preview) WHERE id = ?1"),
                        params![bot_id, message.created_at, preview],
                    )
                    .map_err(err)?;
            }
        }
        if updated == 0 {
            return Err(format!("unknown bot {bot_id}"));
        }
        // A message posted while its bot is being set up is onboarding, never
        // folded into memory (TASK-005; migration 0010).
        tx.execute(
            "INSERT INTO messages (id, bot_id, created_at, body, onboarding)
             VALUES (?1, ?2, ?3, ?4, COALESCE((SELECT setup_state = 'pending' FROM bots WHERE id = ?2), 0))",
            params![message.id, bot_id, message.created_at, serde_json::to_string(&message.body).map_err(err)?],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(message)
    }

    pub fn update_message(
        &mut self,
        bot_id: &str,
        message_id: &str,
        f: impl FnOnce(&mut Message),
    ) -> Result<Message, String> {
        let tx = self.conn.transaction().map_err(err)?;
        let mut message = tx
            .query_row(
                "SELECT id, created_at, body FROM messages WHERE id = ?1 AND bot_id = ?2",
                params![message_id, bot_id],
                message_from_row,
            )
            .optional()
            .map_err(err)?
            .ok_or_else(|| format!("unknown message {message_id}"))?;
        f(&mut message);
        tx.execute(
            "UPDATE messages SET body = ?2 WHERE id = ?1",
            params![message_id, serde_json::to_string(&message.body).map_err(err)?],
        )
        .map_err(err)?;
        // A streamed agent reply grows after it was pushed; keep the preview in step.
        if let MessageBody::Agent { text, .. } = &message.body {
            tx.execute("UPDATE bots SET preview = ?2 WHERE id = ?1", params![bot_id, text]).map_err(err)?;
            tx.execute("UPDATE teams SET preview = ?2 WHERE id = ?1", params![bot_id, text]).map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(message)
    }

    /// Deletes a bot's chat history and forgets its agent sessions (and what
    /// they saw of memory), so the next reply starts fresh. Config, setup
    /// state and memory are kept.
    pub fn clear_messages(&mut self, bot_id: &str) -> Result<(), String> {
        let tx = self.conn.transaction().map_err(err)?;
        let updated = tx
            .execute("UPDATE bots SET preview = '', claude_session_id = NULL, codex_session_id = NULL, antigravity_session_id = NULL WHERE id = ?1", params![bot_id])
            .map_err(err)?
            + tx.execute("UPDATE teams SET preview = '' WHERE id = ?1", params![bot_id]).map_err(err)?;
        if updated == 0 {
            return Err(format!("unknown bot {bot_id}"));
        }
        tx.execute("DELETE FROM messages WHERE bot_id = ?1", params![bot_id]).map_err(err)?;
        tx.execute(RESET_SESSIONS, params![bot_id]).map_err(err)?;
        tx.commit().map_err(err)
    }

    /// Deletes a bot; its messages go with it (trigger `bots_delete_messages`),
    /// and its memory (summary, facts, revisions) by `ON DELETE CASCADE`.
    pub fn delete_bot(&mut self, bot_id: &str) -> Result<(), String> {
        match self.conn.execute("DELETE FROM bots WHERE id = ?1", params![bot_id]).map_err(err)? {
            0 => Err(format!("unknown bot {bot_id}")),
            _ => Ok(()),
        }
    }

    /// Runs `UPDATE bots SET <assignments> WHERE id = ?1` and fails on an unknown bot.
    fn update_bot(&self, bot_id: &str, assignments: &str, values: &[&dyn rusqlite::ToSql]) -> Result<(), String> {
        let mut params: Vec<&dyn rusqlite::ToSql> = vec![&bot_id];
        params.extend_from_slice(values);
        let sql = format!("UPDATE bots SET {assignments} WHERE id = ?1");
        match self.conn.execute(&sql, params.as_slice()).map_err(err)? {
            0 => Err(format!("unknown bot {bot_id}")),
            _ => Ok(()),
        }
    }

    pub fn set_name(&self, bot_id: &str, name: &str) -> Result<(), String> {
        self.update_bot(bot_id, "name = ?2", &[&name])
    }

    pub fn set_config(&self, bot_id: &str, config: &AgentConfig) -> Result<(), String> {
        let json = serde_json::to_string(config).map_err(err)?;
        self.update_bot(bot_id, "config = ?2", &[&json])
    }

    pub fn setup_step(&self, bot_id: &str) -> Result<Option<Step>, String> {
        let text: Option<String> = self
            .conn
            .query_row("SELECT setup_step FROM bots WHERE id = ?1", [bot_id], |r| r.get(0))
            .map_err(err)?;
        text.map(|t| serde_json::from_str(&t).map_err(err)).transpose()
    }

    /// Moves onboarding to `step` (`None` = not onboarding) and sets the setup state.
    /// Messages posted while the state is `pending` are onboarding and never
    /// folded into memory (`push_message`; TASK-005 F-1).
    pub fn set_setup(&self, bot_id: &str, state: SetupState, step: Option<&Step>) -> Result<(), String> {
        let step = step.map(serde_json::to_string).transpose().map_err(err)?;
        self.update_bot(bot_id, "setup_state = ?2, setup_step = ?3", &[&to_text(&state), &step])
    }

    pub fn session_id(&self, bot_id: &str, provider: Provider) -> Result<Option<String>, String> {
        let sql = format!("SELECT {} FROM bots WHERE id = ?1", session_column(provider));
        self.conn.query_row(&sql, [bot_id], |r| r.get(0)).map_err(err)
    }

    /// `None` makes the next run on `provider` start a fresh session (and
    /// drops that provider's `injected` record, and its measured size when
    /// the size is that provider's, TASK-007).
    pub fn set_session_id(&self, bot_id: &str, provider: Provider, session_id: Option<&str>) -> Result<(), String> {
        if session_id.is_some() {
            return self.update_bot(bot_id, &format!("{} = ?2", session_column(provider)), &[&session_id]);
        }
        let tx = self.conn.unchecked_transaction().map_err(err)?;
        self.update_bot(bot_id, &format!("{} = NULL", session_column(provider)), &[])?;
        tx.execute(FORGET_PROVIDER_SESSION, params![bot_id, to_text(&provider)]).map_err(err)?;
        tx.commit().map_err(err)
    }

    /// Session rotation (TASK-007, plan B.3 step 3): forgets `provider`'s
    /// session only (the other providers' are kept) and sets the measured
    /// size to 0, in one transaction.
    pub fn rotate_session(&self, bot_id: &str, provider: Provider) -> Result<(), String> {
        let tx = self.conn.unchecked_transaction().map_err(err)?;
        self.update_bot(bot_id, &format!("{} = NULL", session_column(provider)), &[])?;
        tx.execute(FORGET_PROVIDER_SESSION, params![bot_id, to_text(&provider)]).map_err(err)?;
        tx.execute("UPDATE bot_memory SET context_tokens = 0, context_provider = NULL WHERE bot_id = ?1", [bot_id])
            .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// The measured size of the bot's current session, in tokens, and the
    /// provider it belongs to (TASK-007); `(0, None)` when nothing was
    /// measured (or the bot has no `bot_memory` row yet).
    pub fn context(&self, bot_id: &str) -> Result<(i64, Option<Provider>), String> {
        let row: Option<(i64, Option<String>)> = self
            .conn
            .query_row(
                "SELECT context_tokens, context_provider FROM bot_memory WHERE bot_id = ?1",
                [bot_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(err)?;
        Ok(match row {
            Some((tokens, provider)) => {
                let provider = provider.and_then(|p| serde_json::from_value::<Provider>(p.into()).ok());
                match provider {
                    Some(p) => (tokens, Some(p)),
                    None => (0, None),
                }
            }
            None => (0, None),
        })
    }

    /// Saves the measured size of `provider`'s session after a turn
    /// (TASK-007). Bookkeeping only, like `set_memory_injected`: no version
    /// bump, revision, `updated_at` or event.
    pub fn set_context(&self, bot_id: &str, provider: Provider, tokens: i64) -> Result<(), String> {
        let tx = self.conn.unchecked_transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now_ms())?;
        tx.execute(
            "UPDATE bot_memory SET context_tokens = ?2, context_provider = ?3 WHERE bot_id = ?1",
            params![bot_id, tokens.max(0), to_text(&provider)],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// The last `limit` user/agent messages of a bot's chat posted before
    /// `before_ms` (all when `None`), leaving out onboarding; oldest first.
    /// What a rotated session gets as `<recent_conversation>` (TASK-007).
    pub fn recent_messages(&self, bot_id: &str, before_ms: Option<i64>, limit: usize) -> Result<Vec<Message>, String> {
        let mut last: Vec<Message> = self
            .conn
            .prepare_cached(
                "SELECT id, created_at, body FROM messages
                 WHERE bot_id = ?1 AND json_extract(body, '$.type') IN ('user', 'agent') AND onboarding = 0
                   AND created_at < ?2
                 ORDER BY created_at DESC, rowid DESC LIMIT ?3",
            )
            .map_err(err)?
            .query_map(params![bot_id, before_ms.unwrap_or(i64::MAX), limit as i64], message_from_row)
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)?;
        last.reverse();
        Ok(last)
    }

    /// Makes the next run on any provider start fresh, e.g. after the bot's
    /// instructions change. Also clears the `injected` record.
    pub fn forget_sessions(&self, bot_id: &str) -> Result<(), String> {
        let tx = self.conn.unchecked_transaction().map_err(err)?;
        self.update_bot(bot_id, "claude_session_id = NULL, codex_session_id = NULL, antigravity_session_id = NULL", &[])?;
        tx.execute(RESET_SESSIONS, params![bot_id]).map_err(err)?;
        tx.commit().map_err(err)
    }

    /// Returns whether the flag changed.
    pub fn set_unread(&self, bot_id: &str, unread: bool) -> Result<bool, String> {
        self.conn
            .execute("UPDATE bots SET unread = ?2 WHERE id = ?1 AND unread != ?2", params![bot_id, unread])
            .map(|n| n > 0)
            .map_err(err)
    }

    pub fn set_last_run_at(&self, bot_id: &str, ms: i64) -> Result<(), String> {
        self.update_bot(bot_id, "last_run_at = ?2", &[&ms])
    }

    /// When the bot's job last searched Gmail in a way that counted (TASK-021,
    /// decision J1), in ms; `None` = never. An unknown bot is an error.
    pub fn gmail_after(&self, bot_id: &str) -> Result<Option<i64>, String> {
        self.conn
            .query_row("SELECT gmail_after FROM bots WHERE id = ?1", [bot_id], |r| r.get(0))
            .optional()
            .map_err(err)?
            .ok_or_else(|| format!("unknown bot {bot_id}"))
    }

    /// Sets (or, with `None`, clears) `gmail_after`.
    pub fn set_gmail_after(&self, bot_id: &str, ms: Option<i64>) -> Result<(), String> {
        self.update_bot(bot_id, "gmail_after = ?2", &[&ms])
    }

    /// All tags, by name.
    pub fn tags(&self) -> Vec<Tag> {
        let query = || -> rusqlite::Result<Vec<Tag>> {
            self.conn
                .prepare_cached("SELECT id, name, color FROM tags ORDER BY name COLLATE NOCASE, created_at")?
                .query_map([], tag_from_row)?
                .collect()
        };
        query().unwrap_or_else(|e| {
            eprintln!("list tags failed: {e}");
            Vec::new()
        })
    }

    /// Adds a tag named `name` (already cleaned) in the first palette color no
    /// tag uses yet, cycling once all are taken.
    pub fn insert_tag(&self, name: &str) -> Result<Tag, String> {
        let used: Vec<String> = self.tags().into_iter().map(|t| t.color).collect();
        let color = Tag::COLORS
            .iter()
            .find(|c| !used.iter().any(|u| u == *c))
            .unwrap_or(&Tag::COLORS[used.len() % Tag::COLORS.len()]);
        let tag = Tag { id: uuid::Uuid::new_v4().to_string(), name: name.into(), color: color.to_string() };
        self.conn
            .execute(
                "INSERT INTO tags (id, name, color, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![tag.id, tag.name, tag.color, chrono::Utc::now().timestamp_millis()],
            )
            .map_err(tag_err(name))?;
        Ok(tag)
    }

    /// Runs `UPDATE tags SET <assignment> WHERE id = ?1` and fails on an unknown tag.
    fn update_tag(&self, tag_id: &str, assignment: &str, value: &str) -> Result<(), String> {
        let sql = format!("UPDATE tags SET {assignment} WHERE id = ?1");
        match self.conn.execute(&sql, params![tag_id, value]).map_err(tag_err(value))? {
            0 => Err(format!("unknown tag {tag_id}")),
            _ => Ok(()),
        }
    }

    pub fn rename_tag(&self, tag_id: &str, name: &str) -> Result<(), String> {
        self.update_tag(tag_id, "name = ?2", name)
    }

    pub fn set_tag_color(&self, tag_id: &str, color: &str) -> Result<(), String> {
        Tag::check_color(color)?;
        self.update_tag(tag_id, "color = ?2", color)
    }

    /// Deletes a tag; it comes off every bot (`ON DELETE CASCADE`).
    pub fn delete_tag(&self, tag_id: &str) -> Result<(), String> {
        match self.conn.execute("DELETE FROM tags WHERE id = ?1", [tag_id]).map_err(err)? {
            0 => Err(format!("unknown tag {tag_id}")),
            _ => Ok(()),
        }
    }

    /// Puts a tag on a bot or takes it off. Returns whether anything changed.
    pub fn set_bot_tag(&self, bot_id: &str, tag_id: &str, on: bool) -> Result<bool, String> {
        let changed = if on {
            self.conn.execute(
                "INSERT OR IGNORE INTO bot_tags (bot_id, tag_id, added_at) VALUES (?1, ?2, ?3)",
                params![bot_id, tag_id, chrono::Utc::now().timestamp_millis()],
            )
        } else {
            self.conn.execute("DELETE FROM bot_tags WHERE bot_id = ?1 AND tag_id = ?2", [bot_id, tag_id])
        };
        changed.map(|n| n > 0).map_err(|e| match e {
            rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation => {
                format!("unknown bot {bot_id} or tag {tag_id}")
            }
            e => e.to_string(),
        })
    }

    /// Teams, newest activity first.
    pub fn teams(&self) -> Vec<Team> {
        let query = || -> rusqlite::Result<Vec<Team>> {
            self.conn
                .prepare_cached(&format!("{TEAMS} ORDER BY updated_at DESC, rowid DESC"))?
                .query_map([], team_from_row)?
                .collect()
        };
        query().unwrap_or_else(|e| {
            eprintln!("list teams failed: {e}");
            Vec::new()
        })
    }

    pub fn team(&self, team_id: &str) -> Result<Team, String> {
        self.conn
            .query_row(&format!("{TEAMS} WHERE id = ?1"), [team_id], team_from_row)
            .optional()
            .map_err(err)?
            .ok_or_else(|| format!("unknown team {team_id}"))
    }

    /// Adds `team`; its lead must already be a bot, and joins it.
    pub fn insert_team(&mut self, team: &Team) -> Result<(), String> {
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute(
            "INSERT INTO teams (id, name, purpose, color, lead_id, mode, flow, collapsed, created_at, updated_at, preview)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)",
            params![
                team.id,
                team.name,
                team.purpose,
                team.color,
                team.lead_id,
                to_text(&team.mode),
                serde_json::to_string(&team.flow).map_err(err)?,
                team.collapsed,
                team.updated_at,
                team.preview,
            ],
        )
        .map_err(err)?;
        tx.execute("UPDATE bots SET team_id = ?2, team_order = 0 WHERE id = ?1", params![team.lead_id, team.id])
            .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// Runs `UPDATE teams SET <assignments> WHERE id = ?1` and fails on an unknown team.
    fn update_team(&self, team_id: &str, assignments: &str, values: &[&dyn rusqlite::ToSql]) -> Result<(), String> {
        let mut params: Vec<&dyn rusqlite::ToSql> = vec![&team_id];
        params.extend_from_slice(values);
        let sql = format!("UPDATE teams SET {assignments} WHERE id = ?1");
        match self.conn.execute(&sql, params.as_slice()).map_err(err)? {
            0 => Err(format!("unknown team {team_id}")),
            _ => Ok(()),
        }
    }

    /// Saves the name, purpose, color, mode and flow of "Team settings".
    pub fn set_team_info(&self, team: &Team) -> Result<(), String> {
        let flow = serde_json::to_string(&team.flow).map_err(err)?;
        self.update_team(
            &team.id,
            "name = ?2, purpose = ?3, color = ?4, mode = ?5, flow = ?6",
            &[&team.name, &team.purpose, &team.color, &to_text(&team.mode), &flow],
        )
    }

    pub fn set_team_flow(&self, team_id: &str, mode: TeamMode, flow: &Flow) -> Result<(), String> {
        let flow = serde_json::to_string(flow).map_err(err)?;
        self.update_team(team_id, "mode = ?2, flow = ?3", &[&to_text(&mode), &flow])
    }

    pub fn set_team_collapsed(&self, team_id: &str, collapsed: bool) -> Result<(), String> {
        self.update_team(team_id, "collapsed = ?2", &[&collapsed])
    }

    pub fn set_team_lead(&self, team_id: &str, lead_id: &str) -> Result<(), String> {
        self.update_team(team_id, "lead_id = ?2", &[&lead_id])
    }

    /// Returns whether the flag changed.
    pub fn set_team_unread(&self, team_id: &str, unread: bool) -> Result<bool, String> {
        self.conn
            .execute("UPDATE teams SET unread = ?2 WHERE id = ?1 AND unread != ?2", params![team_id, unread])
            .map(|n| n > 0)
            .map_err(err)
    }

    /// Puts a bot in a team (last in order), moving it out of any other, or
    /// takes it out (`None`).
    pub fn set_bot_team(&self, bot_id: &str, team_id: Option<&str>) -> Result<(), String> {
        let order: i64 = match team_id {
            Some(team_id) => self
                .conn
                .query_row("SELECT COALESCE(MAX(team_order), 0) + 1 FROM bots WHERE team_id = ?1", [team_id], |r| r.get(0))
                .map_err(err)?,
            None => 0,
        };
        self.update_bot(bot_id, "team_id = ?2, team_order = ?3", &[&team_id, &order])
    }

    pub fn set_team_role(&self, bot_id: &str, role: &str) -> Result<(), String> {
        self.update_bot(bot_id, "team_role = ?2", &[&role])
    }

    /// The team's bots, lead included, in order.
    pub fn team_bots(&self, team_id: &str) -> Vec<Bot> {
        let sql = format!("{BOTS} WHERE team_id = ?1 ORDER BY team_order, created_at, rowid");
        let query = || -> rusqlite::Result<Vec<Bot>> {
            self.conn.prepare_cached(&sql)?.query_map([team_id], bot_from_row)?.collect()
        };
        query().unwrap_or_else(|e| {
            eprintln!("list team bots failed: {e}");
            Vec::new()
        })
    }

    /// Disbands a team: its bots leave it, and the team chat moves into
    /// `archive_to`'s chat (the orchestrator's) so it isn't lost.
    pub fn delete_team(&mut self, team_id: &str, archive_to: &str) -> Result<(), String> {
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute("UPDATE messages SET bot_id = ?2 WHERE bot_id = ?1", params![team_id, archive_to]).map_err(err)?;
        tx.execute("UPDATE bots SET team_id = NULL, team_order = 0 WHERE team_id = ?1", [team_id]).map_err(err)?;
        let deleted = tx.execute("DELETE FROM teams WHERE id = ?1", [team_id]).map_err(err)?;
        if deleted == 0 {
            return Err(format!("unknown team {team_id}"));
        }
        tx.commit().map_err(err)
    }

    pub fn app_setting(&self, key: &str) -> Option<String> {
        self.conn
            .query_row("SELECT value FROM app_settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .unwrap_or_else(|e| {
                eprintln!("read app setting {key} failed: {e}");
                None
            })
    }

    pub fn set_app_setting(&self, key: &str, value: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map(|_| ())
            .map_err(err)
    }

    /// The tag picked to filter the sidebar; `None` = "All".
    pub fn sidebar_tag(&self) -> Option<String> {
        self.app_setting("sidebar_tag").filter(|t| !t.is_empty())
    }

    pub fn set_sidebar_tag(&self, tag_id: Option<&str>) -> Result<(), String> {
        self.set_app_setting("sidebar_tag", tag_id.unwrap_or(""))
    }

    /// A setting saved with `to_text`; `None` when missing or unknown.
    fn app_setting_enum<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        serde_json::from_value(self.app_setting(key)?.into()).ok()
    }

    pub fn app_settings(&self) -> AppSettings {
        AppSettings {
            provider: self.app_setting_enum("provider").unwrap_or_default(),
            default_model: self.app_setting("default_model").unwrap_or_else(|| DEFAULT_MODEL.into()),
            codex_model: self.app_setting("codex_model").filter(|m| !m.is_empty()),
            antigravity_model: self.app_setting("antigravity_model").filter(|m| !m.is_empty()),
            effort: self.app_setting_enum("effort").unwrap_or_default(),
            theme: self.app_setting_enum("theme").unwrap_or_default(),
            memory_rotate_tokens: self
                .app_setting("memory_rotate_tokens")
                .and_then(|v| v.parse::<u32>().ok())
                .filter(|v| ROTATE_CHOICES.contains(v))
                .unwrap_or(DEFAULT_ROTATE_TOKENS),
        }
    }

    pub fn set_app_settings(&self, settings: &AppSettings) -> Result<(), String> {
        self.set_app_setting("provider", &to_text(&settings.provider))?;
        self.set_app_setting("default_model", &settings.default_model)?;
        self.set_app_setting("codex_model", settings.codex_model.as_deref().unwrap_or(""))?;
        self.set_app_setting("antigravity_model", settings.antigravity_model.as_deref().unwrap_or(""))?;
        self.set_app_setting("effort", &to_text(&settings.effort))?;
        self.set_app_setting("theme", &to_text(&settings.theme))?;
        self.set_app_setting("memory_rotate_tokens", &settings.memory_rotate_tokens.to_string())
    }

    // Memory (TASK-003, PRD Part B). Rules and limits live in `memory.rs`.

    /// The bot's name, or `unknown bot {id}` (also for a team id).
    fn memory_bot(&self, bot_id: &str) -> Result<String, String> {
        Ok(self.bot(bot_id)?.name)
    }

    /// An active fact of this bot, or `unknown memory {id}`.
    fn memory_item(&self, bot_id: &str, item_id: &str) -> Result<MemoryItem, String> {
        self.conn
            .query_row(
                "SELECT id, kind, text, source, pinned, importance, created_at, updated_at
                 FROM bot_memory_items WHERE id = ?1 AND bot_id = ?2 AND archived = 0",
                params![item_id, bot_id],
                memory_item_from_row,
            )
            .optional()
            .map_err(err)?
            .ok_or_else(|| memory::unknown_item(item_id))
    }

    /// A bot's memory: summary, active facts in fill order and the block size.
    pub fn memory(&self, bot_id: &str) -> Result<Memory, String> {
        self.memory_bot(bot_id)?;
        let (summary, version, watermark_at, updated_at) = memory_row(&self.conn, bot_id)?;
        let can_undo = undo_target(&self.conn, bot_id)?.is_some();
        let mut memory = Memory {
            summary,
            version,
            watermark_at,
            updated_at,
            items: memory_items(&self.conn, bot_id)?,
            block_chars: 0,
            error: None,
            can_undo,
        };
        memory.block_chars = memory::block(&memory).chars().count();
        Ok(memory)
    }

    /// The `# Memory` section for the system prompt (R15); `""` when empty.
    /// Doesn't look at `config.memory` (the caller does, TASK-004).
    #[allow(dead_code)] // Tests; `memory_for_turn` builds the same block.
    pub fn memory_block(&self, bot_id: &str) -> Result<String, String> {
        Ok(memory::block(&self.memory(bot_id)?))
    }

    /// Adds a fact the user typed (`source: user`, importance 2).
    pub fn add_memory_item(&mut self, bot_id: &str, kind: MemoryKind, text: &str, pinned: bool) -> Result<MemoryItem, String> {
        let name = self.memory_bot(bot_id)?;
        let text = memory::clean_fact(text)?;
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        let count = |sql: &str| -> Result<usize, String> {
            tx.query_row(sql, [bot_id], |r| r.get::<_, i64>(0)).map(|n| n as usize).map_err(err)
        };
        if count("SELECT COUNT(*) FROM bot_memory_items WHERE bot_id = ?1 AND archived = 0")? >= memory::MAX_ACTIVE {
            return Err(memory::too_many(&name));
        }
        if pinned
            && count("SELECT COUNT(*) FROM bot_memory_items WHERE bot_id = ?1 AND archived = 0 AND pinned = 1")?
                >= memory::MAX_PINNED
        {
            return Err(memory::PIN_LIMIT.into());
        }
        ensure_memory_row(&tx, bot_id, now)?;
        memory_snapshot(&tx, bot_id, RevisionReason::User, now)?;
        let item = MemoryItem {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            text,
            source: MemorySource::User,
            pinned,
            importance: 2,
            created_at: now,
            updated_at: now,
        };
        tx.execute(
            "INSERT INTO bot_memory_items (id, bot_id, kind, text, source, pinned, importance, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'user', ?5, ?6, ?7, ?7)",
            params![item.id, bot_id, kind.label(), item.text, pinned, item.importance, now],
        )
        .map_err(err)?;
        bump_memory(&tx, bot_id, None, now)?;
        tx.commit().map_err(err)?;
        Ok(item)
    }

    /// Changes a fact's text, kind and/or pin. A new text makes it a `user`
    /// fact (R9). Nothing changed → the fact as it is, no version bump.
    pub fn update_memory_item(
        &mut self,
        bot_id: &str,
        item_id: &str,
        patch: &MemoryItemPatch,
        expected_version: Option<i64>,
    ) -> Result<MemoryItem, String> {
        self.memory_bot(bot_id)?;
        let old = self.memory_item(bot_id, item_id)?;
        check_version(&self.conn, bot_id, expected_version)?;
        let text = match &patch.text {
            Some(text) => memory::clean_fact(text)?,
            None => old.text.clone(),
        };
        let kind = patch.kind.unwrap_or(old.kind);
        let pinned = patch.pinned.unwrap_or(old.pinned);
        if text == old.text && kind == old.kind && pinned == old.pinned {
            return Ok(old);
        }
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        if pinned && !old.pinned {
            let pins: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM bot_memory_items WHERE bot_id = ?1 AND archived = 0 AND pinned = 1",
                    [bot_id],
                    |r| r.get(0),
                )
                .map_err(err)?;
            if pins as usize >= memory::MAX_PINNED {
                return Err(memory::PIN_LIMIT.into());
            }
        }
        ensure_memory_row(&tx, bot_id, now)?;
        memory_snapshot(&tx, bot_id, RevisionReason::User, now)?;
        let source = if text != old.text { MemorySource::User } else { old.source };
        tx.execute(
            "UPDATE bot_memory_items SET text = ?2, kind = ?3, pinned = ?4, source = ?5, updated_at = ?6 WHERE id = ?1",
            params![item_id, text, kind.label(), pinned, source.label(), now],
        )
        .map_err(err)?;
        bump_memory(&tx, bot_id, expected_version, now)?;
        tx.commit().map_err(err)?;
        Ok(MemoryItem { text, kind, pinned, source, updated_at: now, ..old })
    }

    /// Removes a fact from memory; it is archived (R12, R6).
    pub fn delete_memory_item(&mut self, bot_id: &str, item_id: &str) -> Result<(), String> {
        self.memory_bot(bot_id)?;
        self.memory_item(bot_id, item_id)?;
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now)?;
        memory_snapshot(&tx, bot_id, RevisionReason::User, now)?;
        archive_item(&tx, item_id, now)?;
        purge_archived(&tx, bot_id)?;
        bump_memory(&tx, bot_id, None, now)?;
        tx.commit().map_err(err)
    }

    /// Replaces the summary (`""` clears it). Same summary → no-op.
    pub fn set_memory_summary(&mut self, bot_id: &str, summary: &str, expected_version: Option<i64>) -> Result<Memory, String> {
        self.memory_bot(bot_id)?;
        check_version(&self.conn, bot_id, expected_version)?;
        let summary = memory::clean_summary(summary)?;
        if summary == memory_row(&self.conn, bot_id)?.0 {
            return self.memory(bot_id);
        }
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now)?;
        memory_snapshot(&tx, bot_id, RevisionReason::User, now)?;
        tx.execute("UPDATE bot_memory SET summary = ?2 WHERE bot_id = ?1", params![bot_id, summary]).map_err(err)?;
        bump_memory(&tx, bot_id, expected_version, now)?;
        tx.commit().map_err(err)?;
        self.memory(bot_id)
    }

    /// R13: empties summary and facts (archived ones too) and, with
    /// `memory::FORGET_KEEPS_UNDO` off (the owner's choice), every undo
    /// snapshot, so nothing can be restored; with it on, keeps one `clear`
    /// snapshot instead. Moves the watermark
    /// to the newest user/agent message so the chat on screen isn't learned again.
    pub fn forget_memory(&mut self, bot_id: &str) -> Result<(), String> {
        self.forget_memory_with(bot_id, memory::FORGET_KEEPS_UNDO)
    }

    /// `forget_memory` with or without the undo snapshot (both are tested).
    fn forget_memory_with(&mut self, bot_id: &str, keep_undo: bool) -> Result<(), String> {
        self.memory_bot(bot_id)?;
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now)?;
        if keep_undo {
            memory_snapshot(&tx, bot_id, RevisionReason::Clear, now)?;
        } else {
            tx.execute("DELETE FROM bot_memory_revisions WHERE bot_id = ?1", [bot_id]).map_err(err)?;
        }
        tx.execute("DELETE FROM bot_memory_items WHERE bot_id = ?1", [bot_id]).map_err(err)?;
        tx.execute(
            "UPDATE bot_memory SET summary = '', watermark_at = COALESCE(
                (SELECT MAX(created_at) FROM messages
                 WHERE bot_id = ?1 AND json_extract(body, '$.type') IN ('user', 'agent')),
                watermark_at)
             WHERE bot_id = ?1",
            [bot_id],
        )
        .map_err(err)?;
        bump_memory(&tx, bot_id, None, now)?;
        tx.commit().map_err(err)
    }

    /// Summarizer writes (R18, PRD B.4): checks every op, drops (and logs)
    /// the ones it may not make, applies the rest in one transaction with an
    /// undo snapshot of the state before. Stale `expected_version` →
    /// `MEMORY_CHANGED`, nothing written. The caller emits `kbot://memory`
    /// when the returned version differs.
    pub fn apply_memory_ops(
        &mut self,
        bot_id: &str,
        expected_version: i64,
        ops: &MemoryOps,
        reason: RevisionReason,
    ) -> Result<Memory, String> {
        self.memory_bot(bot_id)?;
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now)?;
        let (old_summary, version, watermark, _) = memory_row(&tx, bot_id)?;
        if version != expected_version {
            return Err(memory::MEMORY_CHANGED.into());
        }
        let items = memory_items(&tx, bot_id)?;
        let dropped = |op: &str, why: &str| log_memory(format!("memory {bot_id}: dropped {op}: {why}"));
        // Facts the summarizer may change: auto and not pinned.
        let editable = |id: &str, op: &str| -> bool {
            match items.iter().find(|i| i.id == id) {
                None => dropped(op, "unknown or archived fact"),
                Some(i) if i.source == MemorySource::User => dropped(op, "user fact"),
                Some(i) if i.pinned => dropped(op, "pinned fact"),
                Some(_) => return true,
            }
            false
        };

        let mut removes: Vec<&str> = Vec::new();
        for id in &ops.remove {
            if editable(id, &format!("remove {id}")) && !removes.contains(&id.as_str()) {
                removes.push(id);
            }
        }
        let mut updates: Vec<(&str, String)> = Vec::new();
        for u in &ops.update {
            let op = format!("update {}", u.id);
            if removes.contains(&u.id.as_str()) {
                dropped(&op, "fact removed in the same run");
                continue;
            }
            if !editable(&u.id, &op) {
                continue;
            }
            match memory::clean_fact(&u.text) {
                Err(e) => dropped(&op, &e),
                Ok(text) if items.iter().any(|i| i.id == u.id && i.text == text) => {}
                Ok(text) => {
                    updates.retain(|(id, _)| *id != u.id);
                    updates.push((&u.id, text));
                }
            }
        }
        // Texts active after removes and updates, for duplicate checks.
        let mut texts: Vec<String> = items
            .iter()
            .filter(|i| !removes.contains(&i.id.as_str()))
            .map(|i| updates.iter().find(|(id, _)| *id == i.id).map_or(&i.text, |(_, t)| t).to_lowercase())
            .collect();
        let mut adds = Vec::new();
        for (n, add) in ops.add.iter().enumerate() {
            // Never the fact's text: logs carry no memory or message text (TASK-005 F-3).
            let op = format!("add #{} ({})", n + 1, add.kind.label());
            match memory::clean_fact(&add.text) {
                Err(e) => dropped(&op, &e),
                Ok(text) if texts.contains(&text.to_lowercase()) => dropped(&op, "duplicate"),
                Ok(_) if texts.len() >= memory::MAX_ACTIVE => dropped(&op, "60 facts already"),
                Ok(text) => {
                    texts.push(text.to_lowercase());
                    adds.push((add, text));
                }
            }
        }
        let summary = match ops.summary.as_deref().map(memory::clean_summary) {
            None => None,
            Some(Err(e)) => {
                dropped("summary", &e);
                None
            }
            Some(Ok(s)) if s == old_summary => None,
            Some(Ok(s)) => Some(s),
        };
        let new_watermark = match (watermark, ops.watermark_at) {
            (Some(old), Some(new)) => Some(old.max(new)),
            (old, new) => old.or(new),
        };

        if removes.is_empty() && updates.is_empty() && adds.is_empty() && summary.is_none() {
            if new_watermark != watermark {
                tx.execute("UPDATE bot_memory SET watermark_at = ?2 WHERE bot_id = ?1", params![bot_id, new_watermark])
                    .map_err(err)?;
            }
            tx.commit().map_err(err)?;
            return self.memory(bot_id);
        }

        memory_snapshot(&tx, bot_id, reason, now)?;
        for id in &removes {
            archive_item(&tx, id, now)?;
        }
        for (id, text) in &updates {
            tx.execute("UPDATE bot_memory_items SET text = ?2, updated_at = ?3 WHERE id = ?1", params![id, text, now])
                .map_err(err)?;
        }
        for (add, text) in &adds {
            tx.execute(
                "INSERT INTO bot_memory_items (id, bot_id, kind, text, source, pinned, importance, source_message_id,
                                               created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'auto', 0, ?5, ?6, ?7, ?7)",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    bot_id,
                    add.kind.label(),
                    text,
                    add.importance.clamp(1, 3),
                    add.source_message_id,
                    now
                ],
            )
            .map_err(err)?;
        }
        if let Some(summary) = &summary {
            tx.execute("UPDATE bot_memory SET summary = ?2 WHERE bot_id = ?1", params![bot_id, summary]).map_err(err)?;
        }
        tx.execute("UPDATE bot_memory SET watermark_at = ?2 WHERE bot_id = ?1", params![bot_id, new_watermark])
            .map_err(err)?;
        purge_archived(&tx, bot_id)?;
        bump_memory(&tx, bot_id, Some(expected_version), now)?;
        tx.commit().map_err(err)?;
        self.memory(bot_id)
    }

    /// Undo snapshots, newest first.
    #[allow(dead_code)] // Used by TASK-006.
    pub fn memory_revisions(&self, bot_id: &str) -> Result<Vec<MemoryRevision>, String> {
        self.memory_bot(bot_id)?;
        self.conn
            .prepare_cached(
                "SELECT id, version, reason, created_at FROM bot_memory_revisions WHERE bot_id = ?1 ORDER BY id DESC",
            )
            .map_err(err)?
            .query_map([bot_id], |r| {
                Ok(MemoryRevision {
                    id: r.get(0)?,
                    version: r.get(1)?,
                    reason: RevisionReason::parse(&r.get::<_, String>(2)?),
                    created_at: r.get(3)?,
                })
            })
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)
    }

    /// Brings back a snapshot's summary and facts (facts added since are
    /// archived). Itself saves a `user` snapshot, so it can be undone too.
    #[allow(dead_code)] // Used by TASK-006.
    pub fn restore_memory_revision(&mut self, bot_id: &str, revision_id: i64) -> Result<Memory, String> {
        self.memory_bot(bot_id)?;
        let (summary, items): (String, String) = self
            .conn
            .query_row(
                "SELECT summary, items FROM bot_memory_revisions WHERE id = ?1 AND bot_id = ?2",
                params![revision_id, bot_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(err)?
            .ok_or_else(|| format!("unknown memory revision {revision_id}"))?;
        let items: Vec<MemoryItem> = serde_json::from_str(&items).map_err(err)?;
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now)?;
        memory_snapshot(&tx, bot_id, RevisionReason::User, now)?;
        restore_snapshot(&tx, bot_id, &summary, &items, now)?;
        purge_archived(&tx, bot_id)?;
        bump_memory(&tx, bot_id, None, now)?;
        tx.commit().map_err(err)?;
        self.memory(bot_id)
    }

    /// Undo (TASK-006, plan B.3.1): puts memory back to how it was before
    /// the latest change that isn't itself an Undo, whatever made it (user,
    /// summarizer, `/remember`). Each call goes one step further back. The
    /// state before it is saved as an `undo` revision (so a live session can
    /// be told, TASK-004) and the revision it went back to is deleted. The
    /// watermark doesn't move. Errors: `unknown bot`, `MEMORY_CHANGED` (stale
    /// `expected_version`), `NOTHING_TO_UNDO`.
    pub fn undo_memory(&mut self, bot_id: &str, expected_version: Option<i64>) -> Result<Memory, String> {
        self.memory_bot(bot_id)?;
        check_version(&self.conn, bot_id, expected_version)?;
        let (target, summary, items) = undo_target(&self.conn, bot_id)?.ok_or_else(|| memory::NOTHING_TO_UNDO.to_string())?;
        let items: Vec<MemoryItem> = serde_json::from_str(&items).map_err(err)?;
        let now = now_ms();
        let tx = self.conn.transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now)?;
        // Delete first, so the cap never drops an older step to make room.
        tx.execute("DELETE FROM bot_memory_revisions WHERE id = ?1", [target]).map_err(err)?;
        memory_snapshot(&tx, bot_id, RevisionReason::Undo, now)?;
        restore_snapshot(&tx, bot_id, &summary, &items, now)?;
        purge_archived(&tx, bot_id)?;
        bump_memory(&tx, bot_id, expected_version, now)?;
        tx.commit().map_err(err)?;
        self.memory(bot_id)
    }

    /// What each provider's current session has seen of memory
    /// (`bot_memory.injected`, provider label → version). Empty without a
    /// row; bad JSON reads as empty (logged).
    pub fn memory_injected(&self, bot_id: &str) -> Result<BTreeMap<String, i64>, String> {
        let json: Option<String> = self
            .conn
            .query_row("SELECT injected FROM bot_memory WHERE bot_id = ?1", [bot_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        let Some(json) = json else { return Ok(BTreeMap::new()) };
        Ok(serde_json::from_str(&json).unwrap_or_else(|e| {
            log_memory(format!("memory {bot_id}: bad injected record {json:?}, reading it as empty: {e}"));
            BTreeMap::new()
        }))
    }

    /// Records that `provider`'s session has seen memory `version`.
    /// Bookkeeping only: no version bump, revision, `updated_at` or event.
    pub fn set_memory_injected(&self, bot_id: &str, provider: Provider, version: i64) -> Result<(), String> {
        let tx = self.conn.unchecked_transaction().map_err(err)?;
        ensure_memory_row(&tx, bot_id, now_ms())?;
        tx.execute(
            "UPDATE bot_memory SET injected = json_set(
                CASE WHEN json_valid(injected) AND json_type(injected) = 'object' THEN injected ELSE '{}' END,
                '$.' || ?2, ?3)
             WHERE bot_id = ?1",
            params![bot_id, to_text(&provider), version],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// What one turn on `provider` sends (TASK-004, plan B.4): the `# Memory`
    /// block and, when `resume`, the `<memory_update>` for the changes the
    /// user made since that session last saw memory (`memory::update_block`).
    /// Doesn't look at `config.memory` (the caller does).
    pub fn memory_for_turn(&self, bot_id: &str, provider: Provider, resume: bool) -> Result<TurnMemory, String> {
        let memory = self.memory(bot_id)?;
        let block = memory::block(&memory);
        let version = memory.version;
        if !resume {
            return Ok(TurnMemory { version, block, update: None });
        }
        let update = match self.memory_injected(bot_id)?.get(&to_text(&provider)).copied() {
            None => memory::update_block(memory::UpdateBase::Unknown, &memory),
            Some(seen) if seen >= version => None,
            Some(seen) => self.memory_update_since(bot_id, seen, &memory)?,
        };
        Ok(TurnMemory { version, block, update })
    }

    /// `memory_for_turn` for a session that saw version `seen` (< current).
    /// Each revision holds the memory as it was at its `version`, saved just
    /// before the change to the next one, so the revision at `seen` is what
    /// the session saw and the ones after it are every change since.
    fn memory_update_since(&self, bot_id: &str, seen: i64, memory: &Memory) -> Result<Option<String>, String> {
        let revs: Vec<(i64, String, String, String)> = self
            .conn
            .prepare_cached(
                "SELECT version, reason, summary, items FROM bot_memory_revisions
                 WHERE bot_id = ?1 AND version >= ?2 ORDER BY id",
            )
            .map_err(err)?
            .query_map(params![bot_id, seen], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)?;
        let Some((first_version, _, summary, items)) = revs.first() else {
            return Ok(memory::update_block(memory::UpdateBase::Lost, memory));
        };
        if *first_version != seen {
            return Ok(memory::update_block(memory::UpdateBase::Lost, memory));
        }
        let by_user = revs.iter().any(|(_, reason, ..)| {
            matches!(RevisionReason::parse(reason), RevisionReason::User | RevisionReason::Clear | RevisionReason::Undo)
        });
        if !by_user {
            return Ok(None);
        }
        match serde_json::from_str::<Vec<MemoryItem>>(items) {
            Ok(items) => Ok(memory::update_block(memory::UpdateBase::Seen { summary, items: &items }, memory)),
            Err(e) => {
                log_memory(format!("memory {bot_id}: bad snapshot of version {seen}, sending all of memory: {e}"));
                Ok(memory::update_block(memory::UpdateBase::Lost, memory))
            }
        }
    }

    /// User/agent messages not folded into memory yet, oldest first: newer
    /// than `watermark_at`, or the last `BACKFILL_MESSAGES` when it's unset.
    pub fn pending_messages(&self, bot_id: &str) -> Result<Vec<Message>, String> {
        self.memory_bot(bot_id)?;
        const KINDS: &str = "json_extract(body, '$.type') IN ('user', 'agent')";
        // Onboarding is never pending.
        const AFTER_SETUP: &str = "onboarding = 0";
        let collect = |sql: &str, p: &[&dyn rusqlite::ToSql]| -> Result<Vec<Message>, String> {
            self.conn
                .prepare_cached(sql)
                .map_err(err)?
                .query_map(p, message_from_row)
                .map_err(err)?
                .collect::<rusqlite::Result<_>>()
                .map_err(err)
        };
        match memory_row(&self.conn, bot_id)?.2 {
            Some(watermark) => collect(
                &format!(
                    "SELECT id, created_at, body FROM messages WHERE bot_id = ?1 AND {KINDS} AND created_at > ?2
                       AND {AFTER_SETUP}
                     ORDER BY created_at, rowid"
                ),
                &[&bot_id, &watermark],
            ),
            None => {
                let mut last = collect(
                    &format!(
                        "SELECT id, created_at, body FROM messages WHERE bot_id = ?1 AND {KINDS} AND {AFTER_SETUP}
                         ORDER BY created_at DESC, rowid DESC LIMIT ?2"
                    ),
                    &[&bot_id, &(memory::BACKFILL_MESSAGES as i64)],
                )?;
                last.reverse();
                Ok(last)
            }
        }
    }

    /// The newest message of a bot's chat, if any (TASK-021: a Gmail error
    /// line isn't posted twice in a row).
    pub fn last_message(&self, bot_id: &str) -> Result<Option<Message>, String> {
        self.conn
            .query_row(
                "SELECT id, created_at, body FROM messages WHERE bot_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                [bot_id],
                message_from_row,
            )
            .optional()
            .map_err(err)
    }

    /// When the newest message of a bot's chat (any kind) was posted.
    pub fn last_message_at(&self, bot_id: &str) -> Result<Option<i64>, String> {
        self.conn
            .query_row("SELECT MAX(created_at) FROM messages WHERE bot_id = ?1", [bot_id], |r| r.get(0))
            .map_err(err)
    }

    /// Idle flush candidates (TASK-005 T2): set-up bots (not teams, not in a
    /// `/setup` change) with memory on, whose newest message is at or before
    /// `before_ms` and with at least 2 user/agent messages after the
    /// watermark (all of them when it is unset; `memory::pending` checks the
    /// exact count). Quietest chat first.
    pub fn idle_memory_bots(&self, before_ms: i64) -> Result<Vec<String>, String> {
        self.conn
            .prepare_cached(
                "SELECT b.id FROM (
                     SELECT bots.id, (SELECT MAX(created_at) FROM messages WHERE bot_id = bots.id) AS newest,
                            (SELECT watermark_at FROM bot_memory WHERE bot_id = bots.id) AS watermark
                     FROM bots
                     WHERE setup_state != 'pending'
                       AND NOT (setup_state = 'done' AND setup_step IS NOT NULL)
                       AND COALESCE(json_extract(config, '$.memory'), 1) = 1
                 ) AS b
                 WHERE b.newest <= ?1
                   AND (SELECT COUNT(*) FROM messages
                        WHERE bot_id = b.id AND json_extract(body, '$.type') IN ('user', 'agent')
                          AND created_at > COALESCE(b.watermark, -9223372036854775808)
                          AND onboarding = 0) >= 2
                 ORDER BY b.newest, b.id",
            )
            .map_err(err)?
            .query_map([before_ms], |r| r.get(0))
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)
    }

    // Connectors (TASK-018). Only ids, the account and status are stored here;
    // the client secret and tokens are in the OS keychain.

    /// The connector `id`, if a client was imported for it.
    pub fn connector(&self, id: &str) -> Result<Option<Connector>, String> {
        self.conn.query_row(&format!("{CONNECTORS} WHERE id = ?1"), [id], connector_from_row).optional().map_err(err)
    }

    /// Every connector (0 or 1 today), by id.
    pub fn connectors(&self) -> Result<Vec<Connector>, String> {
        self.conn
            .prepare_cached(&format!("{CONNECTORS} ORDER BY id"))
            .map_err(err)?
            .query_map([], connector_from_row)
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)
    }

    /// Saves an imported client: `client_only`, with no account; keeps `permissions`.
    pub fn set_connector_client(&self, id: &str, project_id: &str, client_id: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO connectors (id, project_id, client_id, status) VALUES (?1, ?2, ?3, 'client_only')
                 ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id, client_id = excluded.client_id,
                    status = 'client_only', account = NULL, scopes = NULL, connected_at = NULL",
                params![id, project_id, client_id],
            )
            .map_err(err)?;
        Ok(())
    }

    /// A sign-in finished: `connected` as `account` with the granted `scopes`.
    pub fn set_connector_connected(&self, id: &str, account: &str, scopes: &str, now_ms: i64) -> Result<(), String> {
        self.update_connector(
            id,
            "UPDATE connectors SET status = 'connected', account = ?2, scopes = ?3, connected_at = ?4 WHERE id = ?1",
            params![id, account, scopes, now_ms],
        )
    }

    /// Sets the status alone (`reconnect` keeps the account).
    pub fn set_connector_status(&self, id: &str, status: ConnectorStatus) -> Result<(), String> {
        self.update_connector(id, "UPDATE connectors SET status = ?2 WHERE id = ?1", params![id, to_text(&status)])
    }

    /// Disconnected: back to `client_only` with no account.
    pub fn clear_connector_connection(&self, id: &str) -> Result<(), String> {
        self.update_connector(
            id,
            "UPDATE connectors SET status = 'client_only', account = NULL, scopes = NULL, connected_at = NULL WHERE id = ?1",
            params![id],
        )
    }

    /// Puts a connector row back exactly as it was read (undoes a sign-in
    /// or import that failed half-way); keeps `permissions`.
    pub fn restore_connector(&self, c: &Connector) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO connectors (id, project_id, client_id, account, scopes, status, connected_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id, client_id = excluded.client_id,
                    account = excluded.account, scopes = excluded.scopes, status = excluded.status,
                    connected_at = excluded.connected_at",
                params![c.id, c.project_id, c.client_id, c.account, c.scopes, to_text(&c.status), c.connected_at],
            )
            .map_err(err)?;
        Ok(())
    }

    /// Runs raw SQL (tests only: e.g. a trigger that makes the next write fail).
    #[cfg(test)]
    pub fn execute_batch_for_test(&self, sql: &str) -> Result<(), String> {
        self.conn.execute_batch(sql).map_err(err)
    }

    /// The raw `permissions` JSON of connector `id` (TASK-024); `None`
    /// when there is no row.
    pub fn connector_permissions(&self, id: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row("SELECT permissions FROM connectors WHERE id = ?1", [id], |r| r.get(0))
            .optional()
            .map_err(err)
    }

    /// Replaces connector `id`'s `permissions` JSON; `unknown connector {id}`
    /// when there is no row.
    pub fn set_connector_permissions(&self, id: &str, json: &str) -> Result<(), String> {
        self.update_connector(id, "UPDATE connectors SET permissions = ?2 WHERE id = ?1", params![id, json])
    }

    /// Removes the row; a missing one is fine.
    pub fn delete_connector(&self, id: &str) -> Result<(), String> {
        self.conn.execute("DELETE FROM connectors WHERE id = ?1", [id]).map_err(err)?;
        Ok(())
    }

    fn update_connector(&self, id: &str, sql: &str, params: impl rusqlite::Params) -> Result<(), String> {
        match self.conn.execute(sql, params).map_err(err)? {
            0 => Err(format!("unknown connector {id}")),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{BotIcon, BotImage, Control, Effort, Schedule, Theme};

    fn bot(id: &str, updated_at: i64) -> Bot {
        Bot {
            id: id.into(),
            name: format!("Bot {id}"),
            avatar: Avatar::Icon { icon: BotIcon::Happy, color: "#ff8800".into() },
            pinned: false,
            updated_at,
            preview: String::new(),
            setup_state: SetupState::Pending,
            config: AgentConfig::default(),
            last_run_at: None,
            editing: false,
            unread: false,
            tags: Vec::new(),
            team_id: None,
            team_role: String::new(),
        }
    }

    #[test]
    fn bots_round_trip_newest_first() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.insert_bot(bot("b", 2)).unwrap();
        let bots = store.bots();
        assert_eq!(bots.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert!(matches!(
            &bots[1].avatar,
            Avatar::Icon { icon: BotIcon::Happy, color } if color == "#ff8800"
        ));
    }

    #[test]
    fn pictures_round_trip_next_to_older_avatars() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("old", 1)).unwrap();
        store.insert_bot(Bot { avatar: Avatar::Image { image: BotImage::Bot07 }, ..bot("new", 2) }).unwrap();
        assert!(matches!(store.bot("new").unwrap().avatar, Avatar::Image { image: BotImage::Bot07 }));
        assert!(matches!(store.bot("old").unwrap().avatar, Avatar::Icon { icon: BotIcon::Happy, .. }));
    }

    #[test]
    fn app_settings_default_to_claude_sonnet_and_save() {
        let store = Store::open_in_memory().unwrap();
        let defaults = store.app_settings();
        assert_eq!(defaults.provider, Provider::Claude);
        assert_eq!(defaults.default_model, DEFAULT_MODEL);
        assert_eq!(defaults.codex_model, None);
        assert_eq!(defaults.antigravity_model, None);
        assert_eq!(defaults.effort, Effort::Medium);
        assert_eq!(defaults.theme, Theme::Light);
        let saved = AppSettings {
            provider: Provider::Codex,
            default_model: "claude-opus-5-5".into(),
            codex_model: Some("gpt-5.2-codex".into()),
            antigravity_model: Some("gemini-4-neon".into()),
            effort: Effort::High,
            theme: Theme::Dark,
            memory_rotate_tokens: 50_000,
        };
        store.set_app_settings(&saved).unwrap();
        assert_eq!(store.app_settings(), saved);
        store.set_app_settings(&AppSettings { codex_model: None, antigravity_model: None, ..saved.clone() }).unwrap();
        assert_eq!(store.app_settings().codex_model, None);
        assert_eq!(store.app_settings().antigravity_model, None);
        let agy = AppSettings { provider: Provider::Antigravity, ..saved };
        store.set_app_settings(&agy).unwrap();
        assert_eq!(store.app_settings().provider, Provider::Antigravity);
    }

    #[test]
    fn sidebar_tag_is_saved_and_cleared() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.sidebar_tag(), None);
        store.set_sidebar_tag(Some("tag-1")).unwrap();
        assert_eq!(store.sidebar_tag().as_deref(), Some("tag-1"));
        store.set_sidebar_tag(None).unwrap();
        assert_eq!(store.sidebar_tag(), None);
    }

    #[test]
    fn sessions_are_kept_per_provider() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.set_session_id("a", Provider::Claude, Some("c1")).unwrap();
        store.set_session_id("a", Provider::Codex, Some("x1")).unwrap();
        store.set_session_id("a", Provider::Antigravity, Some("g1")).unwrap();
        assert_eq!(store.session_id("a", Provider::Claude).unwrap().as_deref(), Some("c1"));
        assert_eq!(store.session_id("a", Provider::Codex).unwrap().as_deref(), Some("x1"));
        assert_eq!(store.session_id("a", Provider::Antigravity).unwrap().as_deref(), Some("g1"));
        store.forget_sessions("a").unwrap();
        assert_eq!(store.session_id("a", Provider::Claude).unwrap(), None);
        assert_eq!(store.session_id("a", Provider::Codex).unwrap(), None);
        assert_eq!(store.session_id("a", Provider::Antigravity).unwrap(), None);
        store.set_session_id("a", Provider::Antigravity, Some("g2")).unwrap();
        store.clear_messages("a").unwrap();
        assert_eq!(store.session_id("a", Provider::Antigravity).unwrap(), None);
    }

    #[test]
    fn first_run_creates_db_and_reopen_keeps_bots() {
        let dir = std::env::temp_dir().join(format!("kbot-test-{}", uuid::Uuid::new_v4()));
        Store::open(dir.clone()).unwrap().insert_bot(bot("a", 1)).unwrap();
        let store = Store::open(dir.clone()).unwrap();
        assert_eq!(store.bots().len(), 1);
        let applied: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(applied, migrate::MIGRATIONS.len() as i64);
        drop(store);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn messages_update_preview_and_control() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store
            .push_message("a", Message::new(MessageBody::User { text: "hi".into() }))
            .unwrap();
        let card = store
            .push_message(
                "a",
                Message::new(MessageBody::Computer { prompt: "log in".into(), control: Control::User }),
            )
            .unwrap();
        assert_eq!(store.bots()[0].preview, "hi");

        store
            .update_message("a", &card.id, |m| {
                if let MessageBody::Computer { control, .. } = &mut m.body {
                    *control = Control::Agent;
                }
            })
            .unwrap();
        let messages = store.messages("a");
        assert_eq!(messages.len(), 2);
        assert!(matches!(messages[1].body, MessageBody::Computer { control: Control::Agent, .. }));
        assert!(store.push_message("missing", Message::new(MessageBody::System { text: "x".into() })).is_err());
    }

    #[test]
    fn clear_messages_keeps_the_bot_and_other_chats() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.insert_bot(bot("b", 2)).unwrap();
        for id in ["a", "b"] {
            store.push_message(id, Message::new(MessageBody::User { text: "hi".into() })).unwrap();
        }
        store.set_session_id("a", Provider::Claude, Some("s1")).unwrap();

        store.clear_messages("a").unwrap();
        assert!(store.messages("a").is_empty());
        assert_eq!(store.messages("b").len(), 1);
        assert_eq!(store.bot("a").unwrap().preview, "");
        assert_eq!(store.session_id("a", Provider::Claude).unwrap(), None);
        assert!(store.clear_messages("missing").is_err());
    }

    #[test]
    fn scheduled_bots_are_set_up_with_a_daily_job() {
        let mut store = Store::open_in_memory().unwrap();
        let job = AgentConfig { schedule: Some(Schedule::default()), ..AgentConfig::default() };
        for (id, state, config) in [
            ("job", SetupState::Done, job.clone()),
            ("skipped", SetupState::Skipped, job.clone()),
            ("pending", SetupState::Pending, job),
            ("chat", SetupState::Done, AgentConfig::default()),
        ] {
            store.insert_bot(bot(id, 1)).unwrap();
            store.set_config(id, &config).unwrap();
            store.set_setup(id, state, None).unwrap();
        }
        let mut ids: Vec<_> = store.scheduled_bots().into_iter().map(|b| b.id).collect();
        ids.sort();
        assert_eq!(ids, ["job", "skipped"]);
    }

    #[test]
    fn unread_reports_changes() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        assert!(!store.bot("a").unwrap().unread);
        assert!(store.set_unread("a", true).unwrap());
        assert!(!store.set_unread("a", true).unwrap(), "already unread");
        assert!(store.bot("a").unwrap().unread);
        assert!(store.set_unread("a", false).unwrap());
        assert!(!store.set_unread("missing", true).unwrap());
    }

    #[test]
    fn delete_bot_removes_its_messages() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.insert_bot(bot("b", 2)).unwrap();
        for id in ["a", "b"] {
            store.push_message(id, Message::new(MessageBody::User { text: "hi".into() })).unwrap();
        }

        store.delete_bot("a").unwrap();
        assert_eq!(store.bots().iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), ["b"]);
        assert!(store.messages("a").is_empty());
        assert_eq!(store.messages("b").len(), 1);
        assert!(store.delete_bot("a").is_err());
    }

    #[test]
    fn tags_go_on_bots_in_order_and_come_off_when_deleted() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.insert_bot(bot("b", 2)).unwrap();
        let work = store.insert_tag("work").unwrap();
        let home = store.insert_tag("Home").unwrap();
        // New tags take the first unused palette colors.
        assert_eq!([work.color.as_str(), home.color.as_str()], [Tag::COLORS[0], Tag::COLORS[1]]);
        assert_eq!(store.tags().iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["Home", "work"]);

        assert!(store.set_bot_tag("a", &work.id, true).unwrap());
        assert!(store.set_bot_tag("a", &home.id, true).unwrap());
        assert!(!store.set_bot_tag("a", &work.id, true).unwrap());
        store.set_bot_tag("b", &work.id, true).unwrap();
        assert_eq!(store.bot("a").unwrap().tags, [work.id.clone(), home.id.clone()]);
        assert_eq!(store.bots()[0].tags, [work.id.clone()]);
        assert!(store.set_bot_tag("missing", &work.id, true).is_err());

        assert!(store.set_bot_tag("a", &work.id, false).unwrap());
        assert_eq!(store.bot("a").unwrap().tags, [home.id.clone()]);

        store.delete_tag(&home.id).unwrap();
        assert!(store.bot("a").unwrap().tags.is_empty());
        assert!(store.delete_tag(&home.id).is_err());
        // Deleting a bot drops its tags but keeps the tag.
        store.delete_bot("b").unwrap();
        assert_eq!(store.tags().len(), 1);
    }

    #[test]
    fn tag_names_are_unique_ignoring_case() {
        let store = Store::open_in_memory().unwrap();
        let work = store.insert_tag("work").unwrap();
        let other = store.insert_tag("other").unwrap();
        assert_eq!(store.insert_tag("Work").unwrap_err(), "A tag named “Work” already exists");
        assert_eq!(store.rename_tag(&other.id, "WORK").unwrap_err(), "A tag named “WORK” already exists");
        store.rename_tag(&work.id, "Work").unwrap();
        store.set_tag_color(&work.id, "#16B364").unwrap();
        assert!(store.set_tag_color(&work.id, "red").is_err());
        assert_eq!(store.tags()[1], Tag { id: work.id, name: "Work".into(), color: "#16B364".into() });
    }

    #[test]
    fn migration_0002_keeps_old_bots_and_marks_them_pending() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        let first = &migrate::MIGRATIONS[0];
        conn.execute_batch(first.sql).unwrap();
        conn.execute(
            "INSERT INTO schema_migrations VALUES (?1, ?2, 0)",
            params![first.version, first.name],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO bots (id, name, kind, icon, color, created_at, updated_at, preview)
             VALUES ('old', 'Old', 'icon', 'happy', '#000', 1, 1, 'hi')",
            [],
        )
        .unwrap();

        let store = Store::init(conn).unwrap();
        let old = store.bot("old").unwrap();
        assert_eq!(old.setup_state, SetupState::Pending);
        assert_eq!(old.config, AgentConfig::default());
        assert_eq!(old.preview, "hi");
        assert_eq!(store.session_id("old", Provider::Claude).unwrap(), None);
        assert_eq!(store.setup_step("old").unwrap(), None);
    }

    #[test]
    fn config_setup_and_session_round_trip() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        let config = AgentConfig {
            description: "AI news brief".into(),
            schedule: Some(Schedule { task: "Brief me".into(), ..Schedule::default() }),
            workspace_folders: vec!["/Users/me/notes".into()],
            web_access: true,
            ..AgentConfig::default()
        };
        store.set_config("a", &config).unwrap();
        store.set_setup("a", SetupState::Pending, Some(&Step::Web)).unwrap();
        store.set_session_id("a", Provider::Claude, Some("s1")).unwrap();
        store.set_last_run_at("a", 42).unwrap();

        let a = store.bot("a").unwrap();
        assert_eq!(a.config, config);
        assert_eq!(a.last_run_at, Some(42));
        assert_eq!(store.setup_step("a").unwrap(), Some(Step::Web));
        assert_eq!(store.session_id("a", Provider::Claude).unwrap().as_deref(), Some("s1"));

        store.set_setup("a", SetupState::Done, None).unwrap();
        assert_eq!(store.bot("a").unwrap().setup_state, SetupState::Done);
        assert_eq!(store.setup_step("a").unwrap(), None);
        assert!(!a.editing && !store.bot("a").unwrap().editing, "onboarding isn't editing");
        store.set_setup("a", SetupState::Done, Some(&Step::Edit { draft: config.clone(), name: None })).unwrap();
        assert!(store.bot("a").unwrap().editing);
        assert!(store.set_config("missing", &config).is_err());
    }

    fn team(id: &str, lead: &str) -> Team {
        Team {
            id: id.into(),
            name: format!("Team {id}"),
            purpose: "Sell".into(),
            color: "#1A73F0".into(),
            lead_id: lead.into(),
            mode: TeamMode::Auto,
            flow: Flow::default(),
            collapsed: false,
            updated_at: 5,
            preview: String::new(),
            unread: false,
            members: Vec::new(),
            activity: None,
        }
    }

    #[test]
    fn teams_round_trip_with_members_in_order() {
        let mut store = Store::open_in_memory().unwrap();
        for id in ["lead", "a", "b", "c"] {
            store.insert_bot(bot(id, 1)).unwrap();
        }
        store.insert_team(&team("t", "lead")).unwrap();
        store.set_bot_team("b", Some("t")).unwrap();
        store.set_bot_team("a", Some("t")).unwrap();
        store.set_team_role("a", "Researches").unwrap();
        let saved = store.team("t").unwrap();
        assert_eq!(saved.members, vec!["b".to_string(), "a".to_string()]);
        assert_eq!(saved.mode, TeamMode::Auto);
        assert_eq!(store.bot("lead").unwrap().team_id.as_deref(), Some("t"));
        assert_eq!(store.bot("a").unwrap().team_role, "Researches");
        assert_eq!(store.team_bots("t").iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), ["lead", "b", "a"]);

        let flow = Flow {
            nodes: vec![crate::models::FlowNode { id: "n".into(), member_id: "a".into(), ..Default::default() }],
            skip_unneeded: true,
        };
        store.set_team_flow("t", TeamMode::Flow, &flow).unwrap();
        let saved = store.team("t").unwrap();
        assert_eq!(saved.mode, TeamMode::Flow);
        assert_eq!(saved.flow, flow);

        store.set_bot_team("b", None).unwrap();
        assert_eq!(store.team("t").unwrap().members, vec!["a".to_string()]);
        assert!(store.set_team_unread("t", true).unwrap());
        assert!(!store.set_team_unread("t", true).unwrap());
    }

    #[test]
    fn team_chat_updates_the_team_and_moves_on_disband() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("lead", 1)).unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.insert_team(&team("t", "lead")).unwrap();
        store.set_bot_team("a", Some("t")).unwrap();
        store.push_message("t", Message::new(MessageBody::User { text: "find leads".into() })).unwrap();
        store
            .push_message("t", Message::new(MessageBody::Member { bot_id: "a".into(), name: "A".into(), text: "done".into() }))
            .unwrap();
        assert_eq!(store.team("t").unwrap().preview, "A: done");
        assert_eq!(store.messages("t").len(), 2);
        assert!(store.push_message("nobody", Message::new(MessageBody::User { text: "x".into() })).is_err());

        store.delete_team("t", "lead").unwrap();
        assert!(store.team("t").is_err());
        assert_eq!(store.messages("lead").len(), 2);
        assert!(store.bot("a").unwrap().team_id.is_none());
        assert!(store.bot("lead").unwrap().team_id.is_none());
    }

    #[test]
    fn deleting_a_bot_deletes_its_messages() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        store.push_message("a", Message::new(MessageBody::User { text: "hi".into() })).unwrap();
        store.delete_bot("a").unwrap();
        assert!(store.messages("a").is_empty());
    }

    // Memory (TASK-003)

    use crate::memory::{ITEM_LENGTH, MEMORY_CHANGED, PIN_LIMIT, SUMMARY_LENGTH};
    use crate::models::{FactUpdate, NewFact};

    /// Set-up bots "a" (Scout) and "b": chat in a bot still being set up is
    /// onboarding and never pending for memory.
    fn memory_store() -> Store {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(Bot { name: "Scout".into(), setup_state: SetupState::Done, ..bot("a", 1) }).unwrap();
        store.insert_bot(Bot { setup_state: SetupState::Done, ..bot("b", 2) }).unwrap();
        store
    }

    fn count(store: &Store, table: &str, bot_id: &str) -> i64 {
        store
            .conn
            .query_row(&format!("SELECT COUNT(*) FROM {table} WHERE bot_id = ?1"), [bot_id], |r| r.get(0))
            .unwrap()
    }

    fn add(store: &mut Store, text: &str) -> MemoryItem {
        store.add_memory_item("a", MemoryKind::Fact, text, false).unwrap()
    }

    /// An `auto` fact as the summarizer would write it.
    fn add_auto(store: &mut Store, text: &str, importance: u8) -> MemoryItem {
        let version = store.memory("a").unwrap().version;
        let ops = MemoryOps {
            add: vec![NewFact { kind: MemoryKind::Fact, text: text.into(), importance, source_message_id: None }],
            ..MemoryOps::default()
        };
        let memory = store.apply_memory_ops("a", version, &ops, RevisionReason::Auto).unwrap();
        memory.items.into_iter().find(|i| i.text == text).unwrap()
    }

    fn patch(text: Option<&str>, kind: Option<MemoryKind>, pinned: Option<bool>) -> MemoryItemPatch {
        MemoryItemPatch { text: text.map(String::from), kind, pinned }
    }

    #[test]
    fn migration_0008_keeps_bots_and_starts_memory_empty() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        for m in migrate::MIGRATIONS.iter().filter(|m| m.version <= 7) {
            conn.execute_batch(m.sql).unwrap();
            conn.execute("INSERT INTO schema_migrations VALUES (?1, ?2, 0)", params![m.version, m.name]).unwrap();
        }
        conn.execute(
            "INSERT INTO bots (id, name, kind, icon, color, created_at, updated_at, preview, setup_state, config)
             VALUES ('old', 'Old', 'icon', 'happy', '#000', 1, 1, '', 'done', '{\"webAccess\":true}')",
            [],
        )
        .unwrap();

        let mut store = Store::init(conn).unwrap();
        let applied: i64 = store.conn.query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0)).unwrap();
        assert_eq!(applied, migrate::MIGRATIONS.len() as i64);
        let old = store.bot("old").unwrap();
        assert!(old.config.memory && old.config.web_access);
        assert_eq!(store.memory("old").unwrap(), Memory::default());
        assert_eq!(store.memory_block("old").unwrap(), "");
        // A new bot starts empty too.
        store.insert_bot(Bot { config: AgentConfig::for_new_bot(), ..bot("new", 2) }).unwrap();
        let new = store.memory("new").unwrap();
        assert_eq!((new.summary.as_str(), new.version, new.watermark_at, new.updated_at, new.block_chars), ("", 0, None, None, 0));
        assert!(store.bot("new").unwrap().config.memory);
        // Applying again does nothing.
        migrate::run(&mut store.conn).unwrap();
        let applied: i64 = store.conn.query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0)).unwrap();
        assert_eq!(applied, migrate::MIGRATIONS.len() as i64);
    }

    #[test]
    fn memory_unknown_bot_and_team_ids() {
        let mut store = memory_store();
        store.insert_team(&team("t", "a")).unwrap();
        for id in ["missing", "t"] {
            let want = format!("unknown bot {id}");
            assert_eq!(store.memory(id).unwrap_err(), want);
            assert_eq!(store.memory_block(id).unwrap_err(), want);
            assert_eq!(store.add_memory_item(id, MemoryKind::Fact, "x", false).unwrap_err(), want);
            assert_eq!(store.update_memory_item(id, "i", &MemoryItemPatch::default(), None).unwrap_err(), want);
            assert_eq!(store.delete_memory_item(id, "i").unwrap_err(), want);
            assert_eq!(store.set_memory_summary(id, "s", None).unwrap_err(), want);
            assert_eq!(store.forget_memory(id).unwrap_err(), want);
            assert_eq!(store.apply_memory_ops(id, 0, &MemoryOps::default(), RevisionReason::Auto).unwrap_err(), want);
            assert_eq!(store.memory_revisions(id).unwrap_err(), want);
            assert_eq!(store.restore_memory_revision(id, 1).unwrap_err(), want);
            assert_eq!(store.undo_memory(id, None).unwrap_err(), want);
            assert_eq!(memory::remember_with(&mut store, id, "x").unwrap_err(), want);
            assert_eq!(store.pending_messages(id).unwrap_err(), want);
        }
    }

    #[test]
    fn add_update_delete_round_trip() {
        let mut store = memory_store();
        let item = store.add_memory_item("a", MemoryKind::Preference, "  Answer in\nVietnamese ", false).unwrap();
        assert_eq!((item.text.as_str(), item.source, item.importance, item.pinned), ("Answer in Vietnamese", MemorySource::User, 2, false));
        let m = store.memory("a").unwrap();
        assert_eq!((m.version, m.items.len()), (1, 1));
        assert!(m.updated_at.is_some());
        assert_eq!(m.block_chars, store.memory_block("a").unwrap().chars().count());
        assert!(store.memory_block("a").unwrap().contains("- (preference) Answer in Vietnamese\n"));

        // An auto fact whose text the user edits becomes a user fact; kind/pin keep the source.
        let auto = add_auto(&mut store, "Team lead is An", 3);
        assert_eq!(auto.source, MemorySource::Auto);
        let v = store.memory("a").unwrap().version;
        let pinned = store.update_memory_item("a", &auto.id, &patch(None, Some(MemoryKind::Profile), Some(true)), None).unwrap();
        assert_eq!((pinned.source, pinned.kind, pinned.pinned), (MemorySource::Auto, MemoryKind::Profile, true));
        assert_eq!(store.memory("a").unwrap().version, v + 1);
        assert_eq!(store.memory("a").unwrap().items[0].id, auto.id);
        let edited = store.update_memory_item("a", &auto.id, &patch(Some("Team lead is Binh"), None, None), Some(v + 1)).unwrap();
        assert_eq!((edited.source, edited.text.as_str()), (MemorySource::User, "Team lead is Binh"));
        assert_eq!(store.memory("a").unwrap().version, v + 2);

        // An identical patch is a no-op: same version, no revision.
        let revisions = store.memory_revisions("a").unwrap().len();
        let same = store.update_memory_item("a", &auto.id, &patch(Some(" Team lead  is Binh"), Some(MemoryKind::Profile), Some(true)), None).unwrap();
        assert_eq!(same, edited);
        assert_eq!(store.memory("a").unwrap().version, v + 2);
        assert_eq!(store.memory_revisions("a").unwrap().len(), revisions);

        // Stale version: refused before anything else is checked, nothing written.
        assert_eq!(store.update_memory_item("a", &item.id, &patch(Some(""), None, None), Some(v)).unwrap_err(), MEMORY_CHANGED);
        assert_eq!(store.update_memory_item("a", &item.id, &patch(Some(&"x".repeat(301)), None, None), None).unwrap_err(), ITEM_LENGTH);
        assert_eq!(store.memory("a").unwrap().version, v + 2);

        store.delete_memory_item("a", &item.id).unwrap();
        let m = store.memory("a").unwrap();
        assert_eq!(m.version, v + 3);
        assert!(m.items.iter().all(|i| i.id != item.id));
        let archived: bool = store.conn.query_row("SELECT archived FROM bot_memory_items WHERE id = ?1", [&item.id], |r| r.get(0)).unwrap();
        assert!(archived);
        let unknown = format!("unknown memory {}", item.id);
        assert_eq!(store.delete_memory_item("a", &item.id).unwrap_err(), unknown);
        assert_eq!(store.update_memory_item("a", &item.id, &patch(Some("x"), None, None), None).unwrap_err(), unknown);
        // Another bot's fact is unknown here.
        assert_eq!(store.delete_memory_item("b", &auto.id).unwrap_err(), format!("unknown memory {}", auto.id));
        assert_eq!(store.memory("a").unwrap().version, v + 3);
    }

    #[test]
    fn plan_flow_f2_versions() {
        let mut store = memory_store();
        let item = add(&mut store, "Answer in Vietnamese");
        assert_eq!(store.memory("a").unwrap().version, 1);
        store.update_memory_item("a", &item.id, &patch(Some("Answer in Vietnamese, briefly"), None, None), None).unwrap();
        assert_eq!(store.memory("a").unwrap().version, 2);
        add(&mut store, "Other");
        store.update_memory_item("a", &item.id, &patch(None, None, Some(true)), None).unwrap();
        assert_eq!(store.memory("a").unwrap().items[0].id, item.id);
        store.delete_memory_item("a", &item.id).unwrap();
        assert_eq!(store.memory("a").unwrap().version, 5);
    }

    #[test]
    fn limits_60_active_20_pinned() {
        let mut store = memory_store();
        let first = add(&mut store, "fact 0");
        for n in 1..60 {
            store.add_memory_item("a", MemoryKind::Fact, &format!("fact {n}"), n < 20).unwrap();
        }
        assert_eq!(store.memory("a").unwrap().items.len(), 60);
        let v = store.memory("a").unwrap().version;
        assert_eq!(
            store.add_memory_item("a", MemoryKind::Fact, "one more", false).unwrap_err(),
            "Scout remembers 60 things at most. Remove or merge some first."
        );
        assert_eq!(store.memory("a").unwrap().version, v);
        // Archived facts don't count.
        store.delete_memory_item("a", &first.id).unwrap();
        let last = add(&mut store, "fact 60");
        // 19 pinned so far: the 20th is fine, the 21st isn't (add or update).
        store.update_memory_item("a", &last.id, &patch(None, None, Some(true)), None).unwrap();
        let pins = store.memory("a").unwrap().items.iter().filter(|i| i.pinned).count();
        assert_eq!(pins, 20);
        store.delete_memory_item("a", &store.memory("a").unwrap().items.last().unwrap().id.clone()).unwrap();
        assert_eq!(store.add_memory_item("a", MemoryKind::Fact, "pin me", true).unwrap_err(), PIN_LIMIT);
        let unpinned = store.memory("a").unwrap().items.iter().find(|i| !i.pinned).unwrap().id.clone();
        let v = store.memory("a").unwrap().version;
        assert_eq!(store.update_memory_item("a", &unpinned, &patch(None, None, Some(true)), None).unwrap_err(), PIN_LIMIT);
        // Re-pinning a pinned fact is a no-op; unpinning is always allowed.
        store.update_memory_item("a", &last.id, &patch(None, None, Some(true)), None).unwrap();
        assert_eq!(store.memory("a").unwrap().version, v);
        store.update_memory_item("a", &last.id, &patch(None, None, Some(false)), None).unwrap();
        assert_eq!(store.memory("a").unwrap().version, v + 1);
        // Length is checked before the count (order of checks).
        assert_eq!(store.add_memory_item("a", MemoryKind::Fact, "", true).unwrap_err(), ITEM_LENGTH);
        // 300 chars is accepted.
        store.update_memory_item("a", &last.id, &patch(Some(&"é".repeat(300)), None, None), None).unwrap();
    }

    #[test]
    fn summary_set_and_limit() {
        let mut store = memory_store();
        let m = store.set_memory_summary("a", "  User plans Q1.\nWaiting on budget.  ", None).unwrap();
        assert_eq!((m.summary.as_str(), m.version), ("User plans Q1.\nWaiting on budget.", 1));
        assert_eq!(store.set_memory_summary("a", &"x".repeat(2401), None).unwrap_err(), SUMMARY_LENGTH);
        assert_eq!(store.memory("a").unwrap().summary, "User plans Q1.\nWaiting on budget.");
        // Same summary: no-op.
        assert_eq!(store.set_memory_summary("a", "User plans Q1.\nWaiting on budget.", Some(1)).unwrap().version, 1);
        // Stale version is checked before the length.
        assert_eq!(store.set_memory_summary("a", &"x".repeat(2401), Some(0)).unwrap_err(), MEMORY_CHANGED);
        assert_eq!(store.set_memory_summary("a", &"x".repeat(2400), Some(1)).unwrap().version, 2);
        let m = store.set_memory_summary("a", "Key sk-abcdefghijklmnopqrstu and password: hunter2", None).unwrap();
        assert_eq!(m.summary, "Key [redacted] and password: [redacted]");
        assert_eq!(store.set_memory_summary("a", "", None).unwrap().summary, "");
        // A no-op on a bot that was never written keeps it "never written".
        assert_eq!(store.set_memory_summary("b", "", None).unwrap(), Memory::default());
    }

    #[test]
    fn sql_checks_back_up_validation() {
        let store = memory_store();
        let insert = |text: &str, kind: &str, importance: i64| {
            store.conn.execute(
                "INSERT INTO bot_memory_items (id, bot_id, kind, text, source, importance, created_at, updated_at)
                 VALUES (?1, 'a', ?2, ?3, 'user', ?4, 0, 0)",
                params![uuid::Uuid::new_v4().to_string(), kind, text, importance],
            )
        };
        assert!(insert("ok", "fact", 2).is_ok());
        assert!(insert(&"😀".repeat(300), "fact", 2).is_ok());
        assert!(insert(&"😀".repeat(301), "fact", 2).is_err());
        assert!(insert("", "fact", 2).is_err());
        assert!(insert("x", "secret", 2).is_err());
        assert!(insert("x", "fact", 4).is_err());
        assert!(store.conn.execute("INSERT INTO bot_memory (bot_id, summary, updated_at) VALUES ('a', ?1, 0)", [&"s".repeat(2401)]).is_err());
        assert!(store.conn.execute("INSERT INTO bot_memory (bot_id, updated_at) VALUES ('nobody', 0)", []).is_err());
    }

    #[test]
    fn apply_ops_validates_and_snapshots() {
        let mut store = memory_store();
        let user = add(&mut store, "User fact");
        let pinned = add_auto(&mut store, "Pinned auto", 2);
        store.update_memory_item("a", &pinned.id, &patch(None, None, Some(true)), None).unwrap();
        let plain = add_auto(&mut store, "Plain auto", 1);
        let gone = add_auto(&mut store, "Stale task", 1);
        store.set_memory_summary("a", "Old summary", None).unwrap();
        let before = store.memory("a").unwrap();
        let revisions = store.memory_revisions("a").unwrap().len();

        let ops = MemoryOps {
            summary: Some("New summary".into()),
            update: vec![
                FactUpdate { id: user.id.clone(), text: "hacked".into() },
                FactUpdate { id: pinned.id.clone(), text: "hacked".into() },
                FactUpdate { id: plain.id.clone(), text: "Plain auto, refined".into() },
                FactUpdate { id: "nope".into(), text: "x".into() },
            ],
            remove: vec![user.id.clone(), pinned.id.clone(), gone.id.clone(), "nope".into()],
            add: vec![
                NewFact { kind: MemoryKind::Decision, text: "USER FACT".into(), importance: 2, source_message_id: None },
                NewFact { kind: MemoryKind::Fact, text: "x".repeat(301), importance: 2, source_message_id: None },
                NewFact { kind: MemoryKind::Decision, text: "Use Postgres".into(), importance: 9, source_message_id: Some("m1".into()) },
                NewFact { kind: MemoryKind::Decision, text: "use postgres".into(), importance: 1, source_message_id: None },
            ],
            watermark_at: Some(500),
        };
        let after = store.apply_memory_ops("a", before.version, &ops, RevisionReason::Auto).unwrap();
        assert_eq!(after.version, before.version + 1);
        assert_eq!(after.summary, "New summary");
        assert_eq!(after.watermark_at, Some(500));
        let text = |id: &str| after.items.iter().find(|i| i.id == id).map(|i| i.text.clone());
        assert_eq!(text(&user.id).as_deref(), Some("User fact"));
        assert_eq!(text(&pinned.id).as_deref(), Some("Pinned auto"));
        assert_eq!(text(&plain.id).as_deref(), Some("Plain auto, refined"));
        assert_eq!(text(&gone.id), None);
        let added: Vec<_> = after.items.iter().filter(|i| i.kind == MemoryKind::Decision).collect();
        assert_eq!(added.len(), 1);
        assert_eq!((added[0].text.as_str(), added[0].source, added[0].importance), ("Use Postgres", MemorySource::Auto, 3));
        let source_message: Option<String> = store
            .conn
            .query_row("SELECT source_message_id FROM bot_memory_items WHERE id = ?1", [&added[0].id], |r| r.get(0))
            .unwrap();
        assert_eq!(source_message.as_deref(), Some("m1"));
        // One snapshot of the state before.
        let revs = store.memory_revisions("a").unwrap();
        assert_eq!(revs.len(), revisions + 1);
        assert_eq!((revs[0].version, revs[0].reason), (before.version, RevisionReason::Auto));
        let (summary, items): (String, String) = store
            .conn
            .query_row("SELECT summary, items FROM bot_memory_revisions WHERE id = ?1", [revs[0].id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(summary, "Old summary");
        assert_eq!(serde_json::from_str::<Vec<MemoryItem>>(&items).unwrap(), before.items);

        // Stale version: nothing changes.
        assert_eq!(store.apply_memory_ops("a", before.version, &ops, RevisionReason::Auto).unwrap_err(), MEMORY_CHANGED);
        assert_eq!(store.memory("a").unwrap(), after);

        // An older watermark never moves it back; empty ops only move it forward.
        let older = MemoryOps { watermark_at: Some(100), ..MemoryOps::default() };
        assert_eq!(store.apply_memory_ops("a", after.version, &older, RevisionReason::Auto).unwrap(), after);
        let newer = MemoryOps { watermark_at: Some(900), ..MemoryOps::default() };
        let moved = store.apply_memory_ops("a", after.version, &newer, RevisionReason::Auto).unwrap();
        assert_eq!((moved.version, moved.watermark_at), (after.version, Some(900)));
        assert_eq!(store.memory_revisions("a").unwrap().len(), revisions + 1);
        // An over-long summary is dropped, the old one kept; other ops still apply.
        let long = MemoryOps {
            summary: Some("y".repeat(2401)),
            add: vec![NewFact { kind: MemoryKind::Task, text: "Send report".into(), importance: 0, source_message_id: None }],
            ..MemoryOps::default()
        };
        let m = store.apply_memory_ops("a", moved.version, &long, RevisionReason::Auto).unwrap();
        assert_eq!(m.summary, "New summary");
        assert_eq!(m.items.iter().find(|i| i.text == "Send report").unwrap().importance, 1);
    }

    #[test]
    fn apply_ops_never_passes_60_active() {
        let mut store = memory_store();
        for n in 0..58 {
            add(&mut store, &format!("fact {n}"));
        }
        let auto = add_auto(&mut store, "auto 58", 2);
        let ops = MemoryOps {
            remove: vec![auto.id.clone()],
            add: (0..5).map(|n| NewFact { kind: MemoryKind::Fact, text: format!("new {n}"), importance: 2, source_message_id: None }).collect(),
            ..MemoryOps::default()
        };
        let v = store.memory("a").unwrap().version;
        let m = store.apply_memory_ops("a", v, &ops, RevisionReason::Auto).unwrap();
        assert_eq!(m.items.len(), 60);
        assert!(m.items.iter().any(|i| i.text == "new 1") && !m.items.iter().any(|i| i.text == "new 2"));
    }

    #[test]
    fn revisions_capped_and_restorable() {
        let mut store = memory_store();
        let keep = add(&mut store, "Keep me");
        store.set_memory_summary("a", "Summary one", None).unwrap();
        // Snapshot taken before the next change = this state (version 2).
        let later = add(&mut store, "Added later");
        store.delete_memory_item("a", &keep.id).unwrap();
        for n in 0..8 {
            store.set_memory_summary("a", &format!("Summary {n}"), None).unwrap();
        }
        let revs = store.memory_revisions("a").unwrap();
        assert_eq!(revs.len(), 10);
        assert!(revs.windows(2).all(|w| w[0].id > w[1].id));
        assert_eq!(revs[0].version, 11);
        let at_v2 = revs.iter().find(|r| r.version == 2).unwrap();
        let before = store.memory("a").unwrap();
        let restored = store.restore_memory_revision("a", at_v2.id).unwrap();
        assert_eq!(restored.summary, "Summary one");
        assert_eq!(restored.items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), [keep.id.as_str()]);
        assert_eq!(restored.items[0].text, "Keep me");
        assert_eq!(restored.version, before.version + 1);
        let archived: bool = store.conn.query_row("SELECT archived FROM bot_memory_items WHERE id = ?1", [&later.id], |r| r.get(0)).unwrap();
        assert!(archived);
        let revs = store.memory_revisions("a").unwrap();
        assert_eq!(revs.len(), 10);
        assert_eq!((revs[0].version, revs[0].reason), (before.version, RevisionReason::User));
        // Undo the undo.
        let back = store.restore_memory_revision("a", revs[0].id).unwrap();
        assert_eq!(back.summary, before.summary);
        assert_eq!(back.items, before.items);
        assert_eq!(store.restore_memory_revision("a", 9999).unwrap_err(), "unknown memory revision 9999");
        assert_eq!(store.restore_memory_revision("b", revs[0].id).unwrap_err(), format!("unknown memory revision {}", revs[0].id));
    }

    #[test]
    fn archived_capped_at_200() {
        let mut store = memory_store();
        let mut ids = Vec::new();
        for round in 0..4 {
            let batch: Vec<_> = (0..55).map(|n| add(&mut store, &format!("r{round} f{n}")).id).collect();
            for id in &batch {
                store.delete_memory_item("a", id).unwrap();
            }
            ids.extend(batch);
        }
        assert_eq!(ids.len(), 220);
        let archived: Vec<String> = store
            .conn
            .prepare("SELECT id FROM bot_memory_items WHERE bot_id = 'a' AND archived = 1")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(archived.len(), 200);
        for oldest in &ids[..20] {
            assert!(!archived.contains(oldest));
        }
        assert!(archived.contains(&ids[20]) && archived.contains(&ids[219]));
    }

    #[test]
    fn forget_empties_and_moves_watermark() {
        let mut store = memory_store();
        // A bot with no row and no messages: still a change.
        store.forget_memory("b").unwrap();
        let b = store.memory("b").unwrap();
        assert_eq!((b.version, b.watermark_at, b.items.len()), (1, None, 0));

        let gone = add(&mut store, "Archived one");
        store.delete_memory_item("a", &gone.id).unwrap();
        add(&mut store, "Fact");
        store.set_memory_summary("a", "Summary", None).unwrap();
        let user = store.push_message("a", Message { created_at: 100, ..Message::new(MessageBody::User { text: "hi".into() }) }).unwrap();
        store.push_message("a", Message { created_at: 200, ..Message::new(MessageBody::agent("hello")) }).unwrap();
        store.push_message("a", Message { created_at: 300, ..Message::new(MessageBody::System { text: "note".into() }) }).unwrap();
        let v = store.memory("a").unwrap().version;
        assert!(!store.memory_revisions("a").unwrap().is_empty(), "edits before Forget left snapshots");
        store.forget_memory("a").unwrap();
        let m = store.memory("a").unwrap();
        assert_eq!((m.summary.as_str(), m.items.len(), m.version, m.watermark_at, m.block_chars), ("", 0, v + 1, Some(200), 0));
        assert_eq!(count(&store, "bot_memory_items", "a"), 0);
        // Owner decision (TASK-005): Forget is for good, every snapshot goes too.
        const { assert!(!memory::FORGET_KEEPS_UNDO) };
        assert!(store.memory_revisions("a").unwrap().is_empty());
        assert_eq!(count(&store, "bot_memory_revisions", "a"), 0);
        assert!(store.pending_messages("a").unwrap().is_empty());
        assert_eq!(user.created_at, 100);
    }

    #[test]
    fn forget_without_undo_deletes_every_revision_and_spares_other_bots() {
        let mut store = memory_store();
        add(&mut store, "A fact");
        store.set_memory_summary("a", "Summary", None).unwrap();
        store.add_memory_item("b", MemoryKind::Fact, "B fact", false).unwrap();
        store.set_memory_summary("b", "B summary", None).unwrap();
        let b_revisions = count(&store, "bot_memory_revisions", "b");
        assert!(count(&store, "bot_memory_revisions", "a") > 0 && b_revisions > 0);
        store.forget_memory_with("a", false).unwrap();
        assert_eq!(count(&store, "bot_memory_revisions", "a"), 0, "nothing left to restore");
        assert_eq!(count(&store, "bot_memory_items", "a"), 0, "archived facts go too");
        assert_eq!(count(&store, "bot_memory_revisions", "b"), b_revisions);
        assert_eq!(store.memory("b").unwrap().summary, "B summary");
        // The next change starts a fresh history.
        add(&mut store, "After");
        assert_eq!(store.memory_revisions("a").unwrap().len(), 1);
    }

    #[test]
    fn forget_with_undo_keeps_one_clear_snapshot() {
        let mut store = memory_store();
        add(&mut store, "Fact");
        store.set_memory_summary("a", "Summary", None).unwrap();
        let v = store.memory("a").unwrap().version;
        store.forget_memory_with("a", true).unwrap();
        let revs = store.memory_revisions("a").unwrap();
        assert_eq!((revs[0].reason, revs[0].version), (RevisionReason::Clear, v));
        let back = store.restore_memory_revision("a", revs[0].id).unwrap();
        assert_eq!((back.summary.as_str(), back.items.len()), ("Summary", 1));
    }

    #[test]
    fn pending_messages_after_watermark() {
        let mut store = memory_store();
        for n in 0..45 {
            let body = if n % 2 == 0 { MessageBody::User { text: format!("u{n}") } } else { MessageBody::agent(format!("a{n}")) };
            store.push_message("a", Message { created_at: 1000 + n * 10, ..Message::new(body) }).unwrap();
            store.push_message("a", Message { created_at: 1001 + n * 10, ..Message::new(MessageBody::System { text: "s".into() }) }).unwrap();
        }
        let pending = store.pending_messages("a").unwrap();
        assert_eq!(pending.len(), 40);
        assert_eq!(pending[0].created_at, 1050);
        assert_eq!(pending[39].created_at, 1440);
        assert!(pending.windows(2).all(|w| w[0].created_at < w[1].created_at));
        let v = store.memory("a").unwrap().version;
        store.apply_memory_ops("a", v, &MemoryOps { watermark_at: Some(1400), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
        let pending = store.pending_messages("a").unwrap();
        assert_eq!(pending.iter().map(|m| m.created_at).collect::<Vec<_>>(), [1410, 1420, 1430, 1440]);
        assert!(store.pending_messages("b").unwrap().is_empty());
    }

    #[test]
    fn idle_memory_bots_filters() {
        let mut store = Store::open_in_memory().unwrap();
        let say = |store: &mut Store, id: &str, at: i64, n: i64| {
            for k in 0..n {
                let body = if k % 2 == 0 { MessageBody::User { text: "u".into() } } else { MessageBody::agent("a") };
                store.push_message(id, Message { created_at: at + k, ..Message::new(body) }).unwrap();
            }
        };
        for (id, state) in [("ok", SetupState::Done), ("old", SetupState::Skipped), ("off", SetupState::Done), ("setup", SetupState::Pending),
            ("editing", SetupState::Done), ("one", SetupState::Done), ("recent", SetupState::Done), ("folded", SetupState::Done)]
        {
            store.insert_bot(bot(id, 1)).unwrap();
            store.set_setup(id, state, None).unwrap();
        }
        store.set_config("off", &AgentConfig { memory: false, ..AgentConfig::default() }).unwrap();
        store.set_setup("editing", SetupState::Done, Some(&Step::Description)).unwrap();
        say(&mut store, "ok", 2000, 2);
        say(&mut store, "old", 1000, 3);
        say(&mut store, "off", 1000, 4);
        say(&mut store, "setup", 1000, 4);
        say(&mut store, "editing", 1000, 4);
        say(&mut store, "one", 1000, 1);
        store.push_message("one", Message { created_at: 1001, ..Message::new(MessageBody::System { text: "s".into() }) }).unwrap();
        say(&mut store, "recent", 9000, 4);
        say(&mut store, "folded", 1000, 3);
        let v = store.memory("folded").unwrap().version;
        store.apply_memory_ops("folded", v, &MemoryOps { watermark_at: Some(1001), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
        // A team chat is never listed.
        store.insert_team(&team("t1", "ok")).unwrap();
        store.push_message("t1", Message { created_at: 10, ..Message::new(MessageBody::User { text: "u".into() }) }).unwrap();
        store.push_message("t1", Message { created_at: 11, ..Message::new(MessageBody::agent("a")) }).unwrap();
        // Quietest first; not recent, not 1 pending, not past the watermark.
        assert_eq!(store.idle_memory_bots(5000).unwrap(), ["old", "ok"]);
        assert_eq!(store.idle_memory_bots(1500).unwrap(), ["old"]);
        assert!(store.idle_memory_bots(500).unwrap().is_empty());
        assert_eq!(store.last_message_at("one").unwrap(), Some(1001), "any kind of message");
        assert_eq!(store.last_message_at("nope").unwrap(), None);
    }

    /// TASK-005 F-1 (TC-005-01/04/21/24): the onboarding conversation (its
    /// prompts and the user's answers, stored as plain agent/user messages) is
    /// never pending, for after-turn, flush, backfill and the idle list. The
    /// watermark stays unset.
    #[test]
    fn onboarding_messages_are_never_pending() {
        let at = |store: &mut Store, id: &str, at: i64, body: MessageBody| {
            store.push_message(id, Message { created_at: at, ..Message::new(body) }).unwrap();
        };
        let onboard = |store: &mut Store, id: &str| {
            store.insert_bot(bot(id, 1)).unwrap();
            at(store, id, 10, MessageBody::SetupChoice { step: "kind".into(), question: "q".into(), options: vec![], selected: None });
            at(store, id, 11, MessageBody::agent("Describe what I should do. For example: Help me write replies to customer emails"));
            at(store, id, 12, MessageBody::User { text: "Help me plan my week".into() });
            at(store, id, 13, MessageBody::agent("A few quick questions so I get this right. Which topics matter most to you?"));
            at(store, id, 14, MessageBody::User { text: "Work and gym".into() });
        };
        for state in [SetupState::Done, SetupState::Skipped] {
            let mut store = Store::open_in_memory().unwrap();
            onboard(&mut store, "a");
            store.set_setup("a", state, None).unwrap();
            at(&mut store, "a", 15, MessageBody::System { text: "Setup complete".into() });
            assert!(store.pending_messages("a").unwrap().is_empty(), "{state:?}: onboarding is not pending");
            assert_eq!(store.memory("a").unwrap().watermark_at, None, "the watermark is untouched");
            at(&mut store, "a", 20, MessageBody::User { text: "m1".into() });
            at(&mut store, "a", 21, MessageBody::agent("r1"));
            let texts: Vec<_> = store.pending_messages("a").unwrap().iter().map(|m| m.created_at).collect();
            assert_eq!(texts, [20, 21], "{state:?}: only the chat after setup");
            // Idle: 2 pending after setup → listed; the 4 onboarding ones don't count.
            assert_eq!(store.idle_memory_bots(100).unwrap(), ["a"]);
            store.conn.execute("DELETE FROM messages WHERE bot_id = 'a' AND created_at = 21", []).unwrap();
            assert!(store.idle_memory_bots(100).unwrap().is_empty(), "1 pending after setup is not enough");
        }
        // With a watermark set later, onboarding stays out too.
        let mut store = Store::open_in_memory().unwrap();
        onboard(&mut store, "b");
        store.set_setup("b", SetupState::Done, None).unwrap();
        let v = store.memory("b").unwrap().version;
        store.apply_memory_ops("b", v, &MemoryOps { watermark_at: Some(5), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
        at(&mut store, "b", 30, MessageBody::User { text: "m".into() });
        assert_eq!(store.pending_messages("b").unwrap().len(), 1);
        // A `/setup` change (done → done) doesn't move the start: the chat
        // before it stays pending.
        at(&mut store, "b", 31, MessageBody::agent("r"));
        store.set_setup("b", SetupState::Done, Some(&Step::Description)).unwrap();
        store.set_setup("b", SetupState::Done, None).unwrap();
        assert_eq!(store.pending_messages("b").unwrap().len(), 2);
        // Skipping with no message at all leaves nothing out.
        store.insert_bot(bot("c", 1)).unwrap();
        store.set_setup("c", SetupState::Skipped, None).unwrap();
        at(&mut store, "c", 1, MessageBody::User { text: "first".into() });
        assert_eq!(store.pending_messages("c").unwrap().len(), 1);
    }

    /// Code review r1: "Redo setup" leaves out only the new onboarding. Chat
    /// from before the redo that memory hadn't folded in yet stays pending
    /// (and counts for idle); so does the first onboarding.
    #[test]
    fn redo_setup_keeps_unfolded_chat_and_leaves_out_only_onboarding() {
        let at = |store: &mut Store, at: i64, body: MessageBody| {
            store.push_message("a", Message { created_at: at, ..Message::new(body) }).unwrap();
        };
        for first in [SetupState::Skipped, SetupState::Done] {
            let mut store = Store::open_in_memory().unwrap();
            store.insert_bot(bot("a", 1)).unwrap();
            at(&mut store, 10, MessageBody::agent("Describe what I should do."));
            at(&mut store, 11, MessageBody::User { text: "first onboarding answer".into() });
            store.set_setup("a", first, None).unwrap();
            // Chat, still under the after-turn thresholds (not folded in).
            at(&mut store, 20, MessageBody::User { text: "m1".into() });
            at(&mut store, 21, MessageBody::agent("r1"));
            at(&mut store, 22, MessageBody::User { text: "m2".into() });
            // Redo setup (`setup::restart`), onboarding again, then done.
            store.set_setup("a", SetupState::Pending, None).unwrap();
            assert!(store.idle_memory_bots(100).unwrap().is_empty(), "{first:?}: no idle compaction during setup");
            at(&mut store, 30, MessageBody::agent("Describe what I should do."));
            at(&mut store, 31, MessageBody::User { text: "second onboarding answer".into() });
            store.set_setup("a", SetupState::Done, None).unwrap();
            at(&mut store, 32, MessageBody::System { text: "Setup complete".into() });
            at(&mut store, 40, MessageBody::User { text: "m3".into() });
            let pending: Vec<_> = store.pending_messages("a").unwrap().iter().map(|m| m.created_at).collect();
            assert_eq!(pending, [20, 21, 22, 40], "{first:?}: the chat before the redo is kept, onboarding left out");
            assert_eq!(store.idle_memory_bots(100).unwrap(), ["a"], "{first:?}: it counts for idle");
            // After a compaction up to 21, the rest is still pending.
            let v = store.memory("a").unwrap().version;
            store.apply_memory_ops("a", v, &MemoryOps { watermark_at: Some(21), ..MemoryOps::default() }, RevisionReason::Auto).unwrap();
            let pending: Vec<_> = store.pending_messages("a").unwrap().iter().map(|m| m.created_at).collect();
            assert_eq!(pending, [22, 40]);
        }
    }

    /// Migration 0010 on a database from 0009: what `bots.memory_from` left
    /// out (and the chat of a bot being set up) is onboarding; the rest isn't.
    #[test]
    fn migration_0010_marks_what_memory_from_left_out() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        for m in migrate::MIGRATIONS.iter().filter(|m| m.version <= 9) {
            conn.execute_batch(m.sql).unwrap();
            conn.execute("INSERT INTO schema_migrations VALUES (?1, ?2, 0)", params![m.version, m.name]).unwrap();
        }
        for (id, state, from) in [("set", "done", Some(11)), ("old", "done", None), ("new", "pending", None)] {
            conn.execute(
                "INSERT INTO bots (id, name, kind, icon, color, created_at, updated_at, preview, setup_state, config, memory_from)
                 VALUES (?1, ?1, 'icon', 'happy', '#000', 1, 1, '', ?2, '{}', ?3)",
                params![id, state, from],
            )
            .unwrap();
            for (k, at) in [10, 11, 12].into_iter().enumerate() {
                let body = serde_json::to_string(&MessageBody::User { text: format!("{id} {k}") }).unwrap();
                conn.execute("INSERT INTO messages (id, bot_id, created_at, body) VALUES (?1, ?2, ?3, ?4)", params![format!("{id}{k}"), id, at, body])
                    .unwrap();
            }
        }
        let store = Store::init(conn).unwrap();
        let pending = |id: &str| store.pending_messages(id).unwrap().iter().map(|m| m.created_at).collect::<Vec<_>>();
        assert_eq!(pending("set"), [12], "at or before memory_from: onboarding");
        assert_eq!(pending("old"), [10, 11, 12], "no memory_from: nothing left out");
        assert_eq!(pending("new"), Vec::<i64>::new(), "being set up: onboarding");
        // 0012 ran after 0010 in the same run and dropped the column.
        assert!(!has_column(&store.conn, "bots", "memory_from"));
    }

    fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
        conn.query_row("SELECT COUNT(*) FROM pragma_table_info(?1) WHERE name = ?2", params![table, column], |r| r.get::<_, i64>(0))
            .unwrap()
            > 0
    }

    /// Every bot as the app reads it, as JSON (`Bot` has no `PartialEq`).
    fn bots_json(conn: &Connection) -> serde_json::Value {
        let bots: Vec<Bot> = conn
            .prepare(&format!("{BOTS} ORDER BY id"))
            .unwrap()
            .query_map([], bot_from_row)
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        serde_json::to_value(bots).unwrap()
    }

    /// Every row `sql` returns, as text, for before/after checks.
    fn rows(conn: &Connection, sql: &str) -> Vec<String> {
        let mut stmt = conn.prepare(sql).unwrap();
        let n = stmt.column_count();
        stmt.query_map([], |r| {
            (0..n).map(|i| r.get::<_, rusqlite::types::Value>(i).map(|v| format!("{v:?}"))).collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
        .map(|r| r.unwrap().join("|"))
        .collect()
    }

    /// Migration 0012 on a database from 0011 (TASK-017 AC-2): `bots.memory_from`
    /// is dropped, set or not, and every bot keeps everything else.
    /// TASK-021 U11: 0014 adds `bots.gmail_after` (NULL) to a database at
    /// 0013, keeping its bots; then it is read, set and cleared.
    #[test]
    fn store_gmail_after() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        for m in migrate::MIGRATIONS.iter().filter(|m| m.version <= 13) {
            conn.execute_batch(m.sql).unwrap();
            conn.execute("INSERT INTO schema_migrations VALUES (?1, ?2, 0)", params![m.version, m.name]).unwrap();
        }
        assert!(!has_column(&conn, "bots", "gmail_after"));
        conn.execute_batch(
            "INSERT INTO bots (id, name, kind, icon, shape, color, pinned, created_at, updated_at, preview, unread, setup_state, config, last_run_at)
             VALUES ('old', 'Old', 'icon', 'happy', NULL, '#ff8800', 0, 1, 5, '', 0, 'done',
                     '{\"schedule\":{\"time\":\"08:00\",\"days\":[\"mon\"],\"task\":\"Brief me\"}}', 42);",
        )
        .unwrap();
        let before = bots_json(&conn);
        let store = Store::init(conn).unwrap();
        assert!(has_column(&store.conn, "bots", "gmail_after"));
        let name: String = store.conn.query_row("SELECT name FROM schema_migrations WHERE version = 14", [], |r| r.get(0)).unwrap();
        assert_eq!(name, "gmail_after");
        assert_eq!(bots_json(&store.conn), before, "nothing else changed");
        let old = store.bot("old").unwrap();
        assert_eq!((old.last_run_at, old.config.schedule.unwrap().gmail), (Some(42), None));

        assert_eq!(store.gmail_after("old"), Ok(None), "never searched");
        store.set_gmail_after("old", Some(1_734_500_000_123)).unwrap();
        assert_eq!(store.gmail_after("old"), Ok(Some(1_734_500_000_123)));
        store.set_gmail_after("old", None).unwrap();
        assert_eq!(store.gmail_after("old"), Ok(None));
        assert_eq!(store.gmail_after("nobody"), Err("unknown bot nobody".to_string()));
        assert_eq!(store.set_gmail_after("nobody", Some(1)), Err("unknown bot nobody".to_string()));
        assert_eq!(store.bot("old").unwrap().last_run_at, Some(42), "last_run_at is separate");
    }

    /// TASK-021 U11: `last_message` is the newest message, or `None`.
    #[test]
    fn last_message_is_the_newest() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        assert!(store.last_message("a").unwrap().is_none());
        let first = store.push_message("a", Message { created_at: 10, ..Message::new(MessageBody::User { text: "hi".into() }) }).unwrap();
        assert_eq!(store.last_message("a").unwrap().map(|m| m.id), Some(first.id));
        // Same time: the one posted later wins.
        store.push_message("a", Message { created_at: 20, ..Message::new(MessageBody::agent("one")) }).unwrap();
        let last = store.push_message("a", Message { created_at: 20, ..Message::new(MessageBody::System { text: "two".into() }) }).unwrap();
        let got = store.last_message("a").unwrap().unwrap();
        assert_eq!(got.id, last.id);
        assert!(matches!(got.body, MessageBody::System { text } if text == "two"));
        assert!(store.last_message("nobody").unwrap().is_none());
    }

    #[test]
    fn migration_0012_drops_memory_from_on_an_upgraded_db() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL);",
        )
        .unwrap();
        for m in migrate::MIGRATIONS.iter().filter(|m| m.version <= 11) {
            conn.execute_batch(m.sql).unwrap();
            conn.execute("INSERT INTO schema_migrations VALUES (?1, ?2, 0)", params![m.version, m.name]).unwrap();
        }
        assert!(has_column(&conn, "bots", "memory_from"), "0009 added it");
        conn.execute_batch(
            "INSERT INTO tags (id, name, color, created_at) VALUES ('work', 'Work', '#123456', 1);
             INSERT INTO teams (id, name, color, lead_id, created_at, updated_at) VALUES ('crew', 'Crew', '#654321', 'lead', 1, 1);
             INSERT INTO bots (id, name, kind, icon, shape, color, pinned, created_at, updated_at, preview, unread, setup_state, config,
                               last_run_at, team_id, team_role, team_order, memory_from)
             VALUES ('lead', 'Lead', 'icon', 'happy', NULL, '#ff8800', 1, 1, 5, 'hi', 0, 'done',
                     '{\"memory\":true,\"extendedTools\":true,\"webAccess\":true}', 42, 'crew', '', 0, 11),
                    ('mate', 'Mate', 'shape', NULL, 'circle', '#00ff00', 0, 2, 6, '', 1, 'skipped',
                     '{\"memory\":false,\"extendedTools\":false}', NULL, 'crew', 'Writes the brief', 1, NULL);
             INSERT INTO bot_tags (bot_id, tag_id, added_at) VALUES ('lead', 'work', 3);
             INSERT INTO bot_memory (bot_id, summary, version, updated_at) VALUES ('lead', 'Likes tea', 1, 7);
             INSERT INTO bot_memory_items (id, bot_id, kind, text, source, created_at, updated_at)
             VALUES ('f1', 'lead', 'fact', 'Works in Hanoi', 'user', 7, 7);",
        )
        .unwrap();
        for id in ["lead", "mate"] {
            for (k, at) in [10, 11, 12].into_iter().enumerate() {
                let body = serde_json::to_string(&MessageBody::User { text: format!("{id} {k}") }).unwrap();
                // The lead's first message was posted during onboarding.
                let onboarding = id == "lead" && k == 0;
                conn.execute(
                    "INSERT INTO messages (id, bot_id, created_at, body, onboarding) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![format!("{id}{k}"), id, at, body, onboarding],
                )
                .unwrap();
            }
        }
        let bots_before = bots_json(&conn);
        let others = [
            "SELECT * FROM messages ORDER BY id",
            "SELECT * FROM bot_tags ORDER BY bot_id, tag_id",
            "SELECT * FROM tags ORDER BY id",
            "SELECT * FROM teams ORDER BY id",
            "SELECT * FROM bot_memory ORDER BY bot_id",
            "SELECT * FROM bot_memory_items ORDER BY id",
            "SELECT * FROM bot_memory_revisions ORDER BY rowid",
        ];
        let others_before: Vec<_> = others.iter().map(|sql| rows(&conn, sql)).collect();

        let mut store = Store::init(conn).unwrap();
        assert!(!has_column(&store.conn, "bots", "memory_from"));
        let (applied, max): (i64, i64) =
            store.conn.query_row("SELECT COUNT(*), MAX(version) FROM schema_migrations", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(applied, migrate::MIGRATIONS.len() as i64);
        let name: String = store.conn.query_row("SELECT name FROM schema_migrations WHERE version = 12", [], |r| r.get(0)).unwrap();
        assert_eq!((max >= 12, name.as_str()), (true, "drop_memory_from"));

        // Nothing else changed (R3).
        assert_eq!(bots_json(&store.conn), bots_before);
        let others_after: Vec<_> = others.iter().map(|sql| rows(&store.conn, sql)).collect();
        assert_eq!(others_after, others_before);
        let lead = store.bot("lead").unwrap();
        assert!(lead.pinned && !lead.unread && lead.config.memory && lead.config.extended_tools && lead.config.web_access);
        assert_eq!((lead.setup_state, lead.last_run_at, lead.preview.as_str()), (SetupState::Done, Some(42), "hi"));
        assert_eq!((lead.tags, lead.team_id.as_deref()), (vec!["work".to_string()], Some("crew")));
        let mate = store.bot("mate").unwrap();
        assert!(!mate.pinned && mate.unread && !mate.config.memory && !mate.config.extended_tools);
        assert_eq!((mate.setup_state, mate.team_role.as_str()), (SetupState::Skipped, "Writes the brief"));
        assert_eq!(store.team("crew").unwrap().members, ["mate"]);
        let memory = store.memory("lead").unwrap();
        assert_eq!((memory.summary.as_str(), memory.items.len()), ("Likes tea", 1));
        let pending = |store: &Store, id: &str| store.pending_messages(id).unwrap().iter().map(|m| m.created_at).collect::<Vec<_>>();
        assert_eq!(pending(&store, "lead"), [11, 12], "onboarding flags kept");
        assert_eq!(pending(&store, "mate"), [10, 11, 12]);

        // Once only (R5): running again changes nothing and doesn't fail.
        migrate::run(&mut store.conn).unwrap();
        let applied: i64 = store.conn.query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0)).unwrap();
        assert_eq!(applied, migrate::MIGRATIONS.len() as i64);
        assert_eq!(bots_json(&store.conn), bots_before);
    }

    /// A fresh database never has `bots.memory_from` (TASK-017 AC-1), and a
    /// new bot's config (Memory and MCP servers & tools) still round-trips.
    #[test]
    fn fresh_db_has_no_memory_from() {
        let mut store = Store::open_in_memory().unwrap();
        assert!(!has_column(&store.conn, "bots", "memory_from"));
        let (applied, max): (i64, i64) =
            store.conn.query_row("SELECT COUNT(*), MAX(version) FROM schema_migrations", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(applied, migrate::MIGRATIONS.len() as i64);
        assert!(max >= 12);

        store.insert_bot(Bot { config: AgentConfig::for_new_bot(), setup_state: SetupState::Done, ..bot("a", 1) }).unwrap();
        let mut config = store.bot("a").unwrap().config;
        assert!(config.memory && config.extended_tools);
        config.memory = false;
        config.extended_tools = false;
        store.set_config("a", &config).unwrap();
        assert_eq!(store.bot("a").unwrap().config, config);
        config.memory = true;
        store.set_config("a", &config).unwrap();
        let a = store.bot("a").unwrap();
        assert!(a.config.memory && !a.config.extended_tools);
        assert_eq!(a.config, config);
    }

    /// TC-005-26 rows 4–5: a team chat never compacts (after-turn, idle tick,
    /// flush) and gets no memory row; a team member's own chat follows the
    /// idle rules like any bot's.
    #[test]
    fn tc_005_26_team_chat_never_compacts_and_members_follow_idle_rules() {
        use crate::memory::{self, Compactions};
        use std::sync::Mutex;
        let min = 60_000;
        let now = 1_000 * min;
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("lead", 1)).unwrap();
        store.set_setup("lead", SetupState::Skipped, None).unwrap();
        store.insert_team(&team("t1", "lead")).unwrap();
        assert_eq!(store.bot("lead").unwrap().team_id.as_deref(), Some("t1"));
        // The team chat: 10 messages, 8,000 chars, idle for 30 min.
        for k in 0..10 {
            let body = if k % 2 == 0 { MessageBody::User { text: "u".repeat(800) } } else { MessageBody::agent("a".repeat(800)) };
            store.push_message("t1", Message { created_at: now - 30 * min + k, ..Message::new(body) }).unwrap();
        }
        let store = Mutex::new(store);
        let c = Compactions::default();
        assert!(memory::after_turn_start(&store, &c, "t1", None, true).is_none(), "after-turn: no call");
        assert!(memory::idle_start(&store, &c, &[], now, memory::IDLE_AFTER, true).is_none(), "idle tick: no call");
        assert!(memory::flush_applies(&store, "t1").unwrap_err().starts_with("unknown bot"), "flush: no call");
        assert!(!c.any_running());
        // The member's own chat, idle for 10:00 with 2 pending: idle rules apply.
        for (k, body) in [MessageBody::User { text: "m".into() }, MessageBody::agent("r")].into_iter().enumerate() {
            let at = now - 10 * min - 1 + k as i64;
            store.lock().unwrap().push_message("lead", Message { created_at: at, ..Message::new(body) }).unwrap();
        }
        let (guard, snap) = memory::idle_start(&store, &c, &[], now, memory::IDLE_AFTER, true).expect("member's chat is due");
        assert_eq!(snap.bot.id, "lead");
        drop(guard);
        // Nothing was written for the team id.
        let s = store.lock().unwrap();
        for table in ["bot_memory", "bot_memory_items", "bot_memory_revisions"] {
            let n: i64 = s.conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE bot_id = 't1'"), [], |r| r.get(0)).unwrap();
            assert_eq!(n, 0, "{table}");
        }
    }

    #[test]
    fn deleting_a_bot_deletes_its_memory() {
        let mut store = memory_store();
        let gone = add(&mut store, "Archived");
        store.delete_memory_item("a", &gone.id).unwrap();
        add(&mut store, "Active");
        store.set_memory_summary("a", "Summary", None).unwrap();
        store.add_memory_item("b", MemoryKind::Fact, "B's fact", false).unwrap();
        for table in ["bot_memory", "bot_memory_items", "bot_memory_revisions"] {
            assert!(count(&store, table, "a") > 0, "{table}");
        }
        store.delete_bot("a").unwrap();
        for table in ["bot_memory", "bot_memory_items", "bot_memory_revisions"] {
            assert_eq!(count(&store, table, "a"), 0, "{table}");
        }
        assert_eq!(store.memory("a").unwrap_err(), "unknown bot a");
        assert_eq!(store.memory("b").unwrap().items.len(), 1);
    }

    #[test]
    fn memory_block_orders_and_caps() {
        let mut store = memory_store();
        let low = add_auto(&mut store, "auto low", 1);
        add_auto(&mut store, "auto high", 3);
        let user = add(&mut store, "user fact");
        store.update_memory_item("a", &low.id, &patch(None, None, Some(true)), None).unwrap();
        let block = store.memory_block("a").unwrap();
        let lines: Vec<_> = block.lines().filter(|l| l.starts_with("- ")).collect();
        assert_eq!(lines, ["- (fact) auto low", "- (fact) user fact", "- (fact) auto high"]);
        assert_eq!(store.memory("a").unwrap().items[1].id, user.id);
        // Full memory: never over 6,000.
        store.forget_memory("a").unwrap();
        store.set_memory_summary("a", &"S".repeat(2400), None).unwrap();
        for n in 0..60 {
            store.add_memory_item("a", MemoryKind::Fact, &format!("{n:02}{}", "x".repeat(298)), n < 20).unwrap();
        }
        let m = store.memory("a").unwrap();
        assert!(m.block_chars <= 6000 && m.block_chars > 5000, "{}", m.block_chars);
        assert_eq!(m.block_chars, store.memory_block("a").unwrap().chars().count());
    }

    // Round 2 (TASK-003 E2E r1 gaps): TC-003-24, -27, -28, -29.

    fn new_fact(kind: MemoryKind, text: &str, importance: u8) -> NewFact {
        NewFact { kind, text: text.into(), importance, source_message_id: None }
    }

    /// An `auto` fact of `kind`, as the summarizer would write it.
    fn add_auto_kind(store: &mut Store, bot_id: &str, kind: MemoryKind, text: &str) -> MemoryItem {
        let version = store.memory(bot_id).unwrap().version;
        let ops = MemoryOps { add: vec![new_fact(kind, text, 2)], ..MemoryOps::default() };
        store.apply_memory_ops(bot_id, version, &ops, RevisionReason::Auto).unwrap().items.into_iter().find(|i| i.text == text).unwrap()
    }

    fn apply(store: &mut Store, bot_id: &str, ops: MemoryOps) -> Memory {
        let version = store.memory(bot_id).unwrap().version;
        store.apply_memory_ops(bot_id, version, &ops, RevisionReason::Auto).unwrap()
    }

    /// What `log_memory` wrote on this thread since the last call.
    // TASK-004: what sessions saw of memory, and what a turn sends.

    fn injected(store: &Store, bot_id: &str) -> Vec<(String, i64)> {
        store.memory_injected(bot_id).unwrap().into_iter().collect()
    }

    fn see(store: &Store, provider: Provider) {
        let version = store.memory("a").unwrap().version;
        store.set_memory_injected("a", provider, version).unwrap();
    }

    fn update(store: &Store, provider: Provider) -> Option<String> {
        store.memory_for_turn("a", provider, true).unwrap().update
    }

    #[test]
    fn injected_is_bookkeeping_only() {
        let mut store = memory_store();
        // A bot with no memory row: recording makes one that still reads as never written.
        store.set_memory_injected("b", Provider::Claude, 0).unwrap();
        assert_eq!(injected(&store, "b"), [("claude".to_string(), 0)]);
        let empty = store.memory("b").unwrap();
        assert_eq!((empty.version, empty.updated_at), (0, None));

        add(&mut store, "Alpha");
        let before = store.memory("a").unwrap();
        let revisions = count(&store, "bot_memory_revisions", "a");
        store.set_memory_injected("a", Provider::Claude, 3).unwrap();
        store.set_memory_injected("a", Provider::Codex, 2).unwrap();
        store.set_memory_injected("a", Provider::Claude, 1).unwrap();
        assert_eq!(injected(&store, "a"), [("claude".to_string(), 1), ("codex".to_string(), 2)]);
        assert_eq!(store.memory("a").unwrap(), before, "version and updated_at unchanged");
        assert_eq!(count(&store, "bot_memory_revisions", "a"), revisions);
        assert!(injected(&store, "b").iter().all(|(p, _)| p == "claude"), "other bots untouched");

        // A corrupt record reads as empty (logged) and is rewritten on the next record.
        store.conn.execute("UPDATE bot_memory SET injected = 'not json' WHERE bot_id = 'a'", []).unwrap();
        take_log();
        assert!(injected(&store, "a").is_empty());
        assert!(take_log()[0].starts_with("memory a: bad injected record"));
        store.set_memory_injected("a", Provider::Antigravity, 4).unwrap();
        assert_eq!(injected(&store, "a"), [("antigravity".to_string(), 4)]);
    }

    #[test]
    fn forgetting_sessions_resets_injected() {
        let mut store = memory_store();
        add(&mut store, "Alpha");
        let all = |store: &Store| {
            for p in [Provider::Claude, Provider::Codex, Provider::Antigravity] {
                store.set_memory_injected("a", p, 1).unwrap();
            }
        };
        all(&store);
        store.set_session_id("a", Provider::Claude, Some("x")).unwrap();
        assert_eq!(injected(&store, "a").len(), 3, "a saved session id leaves the record alone");
        store.set_session_id("a", Provider::Claude, None).unwrap();
        assert_eq!(injected(&store, "a"), [("antigravity".to_string(), 1), ("codex".to_string(), 1)]);
        assert_eq!(store.session_id("a", Provider::Claude).unwrap(), None);
        store.forget_sessions("a").unwrap();
        assert!(injected(&store, "a").is_empty());
        all(&store);
        store.set_session_id("a", Provider::Codex, Some("t")).unwrap();
        store.clear_messages("a").unwrap();
        assert!(injected(&store, "a").is_empty());
        assert_eq!(store.session_id("a", Provider::Codex).unwrap(), None);
        assert_eq!(store.memory("a").unwrap().items.len(), 1, "Clear History keeps memory");
        // Bots without a memory row, and unknown bots, behave as before.
        store.forget_sessions("b").unwrap();
        store.set_session_id("b", Provider::Claude, None).unwrap();
        assert!(store.forget_sessions("nope").is_err());
        assert!(store.set_session_id("nope", Provider::Claude, None).is_err());
    }

    #[test]
    fn memory_for_turn_new_session_has_block_and_no_update() {
        let mut store = memory_store();
        let empty = store.memory_for_turn("a", Provider::Claude, false).unwrap();
        assert_eq!(empty, TurnMemory { version: 0, block: String::new(), update: None });
        add(&mut store, "Alpha");
        see(&store, Provider::Claude);
        add(&mut store, "Beta");
        let turn = store.memory_for_turn("a", Provider::Claude, false).unwrap();
        assert_eq!(turn.block, store.memory_block("a").unwrap());
        assert!(turn.block.contains("- (fact) Beta"));
        assert_eq!(turn.version, store.memory("a").unwrap().version);
        assert_eq!(turn.update, None, "a new session gets everything in # Memory");
        assert!(store.memory_for_turn("nope", Provider::Claude, false).is_err());
    }

    #[test]
    fn memory_for_turn_resume_user_edit_sends_form1() {
        let mut store = memory_store();
        let f1 = add(&mut store, "F1");
        add(&mut store, "F2");
        see(&store, Provider::Claude);
        assert_eq!(update(&store, Provider::Claude), None, "nothing changed");
        store.delete_memory_item("a", &f1.id).unwrap();
        let turn = store.memory_for_turn("a", Provider::Claude, true).unwrap();
        assert_eq!(
            turn.update.as_deref(),
            Some(format!("<memory_update>\n{}\nRemoved:\n- (fact) F1\n</memory_update>", memory::UPDATE_CHANGED).as_str())
        );
        // Once the CLI took the turn, the next one has nothing to say.
        store.set_memory_injected("a", Provider::Claude, turn.version).unwrap();
        assert_eq!(update(&store, Provider::Claude), None);
        // Each provider keeps its own record: Codex never saw anything yet.
        see(&store, Provider::Codex);
        let f3 = add(&mut store, "F3");
        store.update_memory_item("a", &f3.id, &patch(Some("F3 v2"), Some(MemoryKind::Decision), None), None).unwrap();
        store.set_memory_summary("a", "Plans Q1.", None).unwrap();
        let both = format!(
            "<memory_update>\n{}\nAdded:\n- (decision) F3 v2\nSummary now:\nPlans Q1.\n</memory_update>",
            memory::UPDATE_CHANGED
        );
        assert_eq!(update(&store, Provider::Claude).as_deref(), Some(both.as_str()));
        assert_eq!(update(&store, Provider::Codex).as_deref(), Some(both.as_str()));
        // Pin-only and net-zero changes say nothing.
        see(&store, Provider::Claude);
        store.update_memory_item("a", &f3.id, &patch(None, None, Some(true)), None).unwrap();
        let tmp = add(&mut store, "Gone again");
        store.delete_memory_item("a", &tmp.id).unwrap();
        assert_eq!(update(&store, Provider::Claude), None);
        // Restoring an undo snapshot is a user change too.
        store.set_memory_summary("a", "Plans Q2.", None).unwrap();
        see(&store, Provider::Claude);
        let undo = store.memory_revisions("a").unwrap()[0].id;
        store.restore_memory_revision("a", undo).unwrap();
        assert_eq!(
            update(&store, Provider::Claude),
            Some(format!("<memory_update>\n{}\nSummary now:\nPlans Q1.\n</memory_update>", memory::UPDATE_CHANGED))
        );
    }

    #[test]
    fn memory_for_turn_ignores_auto_changes() {
        let mut store = memory_store();
        add(&mut store, "User fact");
        see(&store, Provider::Claude);
        add_auto(&mut store, "Auto fact", 2);
        assert_eq!(update(&store, Provider::Claude), None, "summarizer changes don't reach a live session");
        // A user edit after it: the net change, auto fact included.
        add(&mut store, "Typed fact");
        let text = update(&store, Provider::Claude).unwrap();
        assert!(text.contains("Added:\n- (fact) Typed fact\n- (fact) Auto fact\n"), "{text}");
    }

    #[test]
    fn memory_for_turn_ignores_auto_summary_changes() {
        // TC-004-22 row 2: a summarizer summary change between two resumed turns.
        let mut store = memory_store();
        add(&mut store, "User fact");
        store.set_memory_summary("a", "Plans Q1.", None).unwrap();
        // Turn 1 (resumed) took the memory as it was.
        see(&store, Provider::Claude);
        assert_eq!(update(&store, Provider::Claude), None);
        let before = store.memory("a").unwrap();
        let ops = MemoryOps { summary: Some("Plans Q1 and the Hanoi trip.".into()), ..MemoryOps::default() };
        let after = store.apply_memory_ops("a", before.version, &ops, RevisionReason::Auto).unwrap();
        assert_eq!(after.summary, "Plans Q1 and the Hanoi trip.");
        assert!(after.version > before.version, "the summary change is a new version");
        // Turn 2 (resumed): no <memory_update>, for any provider that saw the old version.
        let turn = store.memory_for_turn("a", Provider::Claude, true).unwrap();
        assert_eq!(turn.update, None, "summarizer summary changes don't reach a live session");
        assert_eq!(turn.version, after.version);
        see(&store, Provider::Codex);
        let ops = MemoryOps { summary: Some("Plans Q2.".into()), ..MemoryOps::default() };
        store.apply_memory_ops("a", after.version, &ops, RevisionReason::Auto).unwrap();
        assert_eq!(update(&store, Provider::Codex), None);
        assert_eq!(update(&store, Provider::Claude), None, "two auto changes in a row: still nothing");
        // A new session gets the new summary in # Memory.
        let fresh = store.memory_for_turn("a", Provider::Claude, false).unwrap();
        assert!(fresh.block.contains("## Summary\nPlans Q2.\n"), "{}", fresh.block);
        assert_eq!(fresh.update, None);
    }

    #[test]
    fn memory_for_turn_lost_and_unknown() {
        let mut store = memory_store();
        add(&mut store, "Alpha");
        let all = |store: &Store| format!("<memory_update>\n{}\n\n{}</memory_update>", memory::UPDATE_ALL, store.memory_block("a").unwrap());
        let cleared = format!("<memory_update>\n{}\n</memory_update>", memory::UPDATE_CLEARED);
        // No record (a session from before this version) with memory: all of it, once.
        assert_eq!(update(&store, Provider::Claude), Some(all(&store)));
        // No record and empty memory: nothing.
        let b = store.memory_for_turn("b", Provider::Claude, true).unwrap();
        assert_eq!(b.update, None);
        // A record at or past the current version: nothing.
        see(&store, Provider::Claude);
        assert_eq!(update(&store, Provider::Claude), None);
        let v = store.memory("a").unwrap().version;
        store.set_memory_injected("a", Provider::Claude, v + 5).unwrap();
        assert_eq!(update(&store, Provider::Claude), None);
        // More than 10 changes since: the snapshot it saw is purged → Form 2.
        see(&store, Provider::Claude);
        for n in 0..11 {
            add(&mut store, &format!("More {n}"));
        }
        assert_eq!(update(&store, Provider::Claude), Some(all(&store)));
        // Exactly 10 changes since still lists them.
        let mut store = memory_store();
        add(&mut store, "Alpha");
        see(&store, Provider::Claude);
        for n in 0..10 {
            add(&mut store, &format!("More {n}"));
        }
        assert!(update(&store, Provider::Claude).unwrap().contains("Added:\n"));
        // Forget after recording → Form 3. Forget then a new fact: Forget
        // deleted the snapshot the session saw (FORGET_KEEPS_UNDO off) → Form 2.
        see(&store, Provider::Claude);
        store.forget_memory("a").unwrap();
        assert_eq!(update(&store, Provider::Claude), Some(cleared.clone()));
        add(&mut store, "Fresh");
        let text = update(&store, Provider::Claude).unwrap();
        assert_eq!(text, all(&store));
        assert!(text.contains("- (fact) Fresh\n") && !text.contains("More 9"), "{text}");
        // Lost snapshot and empty memory now → Form 3.
        see(&store, Provider::Claude);
        for n in 0..11 {
            store.set_memory_summary("a", &format!("S{n}"), None).unwrap();
        }
        store.forget_memory("a").unwrap();
        assert_eq!(update(&store, Provider::Claude), Some(cleared));
        // A snapshot that can't be read → Form 2 (logged).
        see(&store, Provider::Claude);
        add(&mut store, "Beta");
        store.conn.execute("UPDATE bot_memory_revisions SET items = 'oops' WHERE bot_id = 'a'", []).unwrap();
        take_log();
        assert_eq!(update(&store, Provider::Claude), Some(all(&store)));
        assert!(take_log()[0].contains("bad snapshot"));
    }

    #[test]
    fn memory_for_turn_fails_when_memory_unreadable() {
        let mut store = memory_store();
        add(&mut store, "Alpha");
        store.conn.execute_batch("ALTER TABLE bot_memory_items RENAME TO x").unwrap();
        assert!(store.memory_for_turn("a", Provider::Claude, false).is_err());
        assert!(store.memory_for_turn("a", Provider::Claude, true).is_err());
    }

    fn take_log() -> Vec<String> {
        MEMORY_LOG.with(|log| std::mem::take(&mut *log.borrow_mut()))
    }

    /// `(id, summary, items)` of every revision of a bot, newest first.
    fn revision_rows(store: &Store, bot_id: &str) -> Vec<(i64, String, Vec<MemoryItem>)> {
        store
            .conn
            .prepare("SELECT id, summary, items FROM bot_memory_revisions WHERE bot_id = ?1 ORDER BY id DESC")
            .unwrap()
            .query_map([bot_id], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?)))
            .unwrap()
            .map(|r| {
                let (id, summary, items) = r.unwrap();
                (id, summary, serde_json::from_str(&items).unwrap())
            })
            .collect()
    }

    fn archived_row(store: &Store, item_id: &str) -> (bool, String) {
        store
            .conn
            .query_row("SELECT archived, text FROM bot_memory_items WHERE id = ?1", [item_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
    }

    /// TC-003-24 (P1): the case's Given/When/Then as written, incl. the
    /// archived fact X, the empty add, the redacted add and the log lines.
    #[test]
    fn tc_003_24_apply_ops_drops_protected_archived_and_invalid_ops() {
        let mut store = memory_store();
        let u = add(&mut store, "Team lead is An");
        let p = add_auto_kind(&mut store, "a", MemoryKind::Fact, "Use Postgres");
        store.update_memory_item("a", &p.id, &patch(None, None, Some(true)), None).unwrap();
        let a1 = add_auto_kind(&mut store, "a", MemoryKind::Fact, "Ship on Friday");
        let a2 = add_auto_kind(&mut store, "a", MemoryKind::Task, "Send draft");
        let x = add_auto_kind(&mut store, "a", MemoryKind::Fact, "Gone");
        apply(&mut store, "a", MemoryOps { remove: vec![x.id.clone()], ..MemoryOps::default() });
        store.set_memory_summary("a", "Old summary", None).unwrap();
        apply(&mut store, "a", MemoryOps { watermark_at: Some(100), ..MemoryOps::default() });
        let before = store.memory("a").unwrap();
        assert_eq!((before.summary.as_str(), before.watermark_at, before.items.len()), ("Old summary", Some(100), 4));
        assert_eq!(archived_row(&store, &x.id), (true, "Gone".into()));
        let revisions = revision_rows(&store, "a").len();
        take_log();

        let ops = MemoryOps {
            summary: Some("New summary".into()),
            update: vec![
                FactUpdate { id: u.id.clone(), text: "Team lead is Binh".into() },
                FactUpdate { id: a1.id.clone(), text: "Ship on Monday".into() },
                FactUpdate { id: x.id.clone(), text: "Back".into() },
            ],
            remove: vec![p.id.clone(), a2.id.clone()],
            add: vec![
                new_fact(MemoryKind::Fact, "team lead is an", 2),
                new_fact(MemoryKind::Fact, &"x".repeat(301), 2),
                new_fact(MemoryKind::Fact, "", 2),
                new_fact(MemoryKind::Preference, "Answer briefly", 3),
                new_fact(MemoryKind::Fact, "Key is sk-abcdefghijklmnop1234", 2),
            ],
            watermark_at: Some(200),
        };
        let after = store.apply_memory_ops("a", before.version, &ops, RevisionReason::Auto).unwrap();
        let log = take_log();

        let item = |id: &str| after.items.iter().find(|i| i.id == id).cloned();
        let u_after = item(&u.id).unwrap();
        assert_eq!((u_after.text.as_str(), u_after.source), ("Team lead is An", MemorySource::User));
        let p_after = item(&p.id).unwrap();
        assert_eq!((p_after.text.as_str(), p_after.pinned, p_after.source), ("Use Postgres", true, MemorySource::Auto));
        assert_eq!(item(&x.id), None);
        assert_eq!(archived_row(&store, &x.id), (true, "Gone".into()));
        assert_eq!(item(&a1.id).unwrap().text, "Ship on Monday");
        assert_eq!(item(&a2.id), None);
        let mut added: Vec<_> = after
            .items
            .iter()
            .filter(|i| ![&u.id, &p.id, &a1.id].contains(&&i.id))
            .map(|i| (i.text.clone(), i.kind, i.importance, i.source))
            .collect();
        added.sort_by(|l, r| l.0.cmp(&r.0));
        assert_eq!(
            added,
            [
                ("Answer briefly".to_string(), MemoryKind::Preference, 3, MemorySource::Auto),
                ("Key is [redacted]".to_string(), MemoryKind::Fact, 2, MemorySource::Auto),
            ]
        );
        assert_eq!((after.summary.as_str(), after.version, after.watermark_at), ("New summary", before.version + 1, Some(200)));

        // Exactly one new revision, holding the state before: U, P, A1 "Ship on Friday", A2.
        let revs = revision_rows(&store, "a");
        assert_eq!(revs.len(), revisions + 1);
        let (_, summary, items) = &revs[0];
        assert_eq!(summary, "Old summary");
        assert_eq!(items, &before.items);
        let mut held: Vec<_> = items.iter().map(|i| (i.id.as_str(), i.text.as_str())).collect();
        held.sort();
        let mut want = vec![(u.id.as_str(), "Team lead is An"), (p.id.as_str(), "Use Postgres"), (a1.id.as_str(), "Ship on Friday"), (a2.id.as_str(), "Send draft")];
        want.sort();
        assert_eq!(held, want);

        // The six dropped ops are logged, one line each, and nothing else. An
        // add is named by its place in `add` and its kind, never its text
        // (TASK-005 F-3).
        let dropped = |op: &str, why: &str| format!("memory a: dropped {op}: {why}");
        let mut want = vec![
            dropped(&format!("remove {}", p.id), "pinned fact"),
            dropped(&format!("update {}", u.id), "user fact"),
            dropped(&format!("update {}", x.id), "unknown or archived fact"),
            dropped("add #1 (fact)", "duplicate"),
            dropped("add #2 (fact)", ITEM_LENGTH),
            dropped("add #3 (fact)", ITEM_LENGTH),
        ];
        let mut log_sorted = log.clone();
        log_sorted.sort();
        want.sort();
        assert_eq!(log_sorted, want, "{log:#?}");
    }

    /// TC-003-24 (redaction on the apply path): a secret is redacted in an
    /// added fact, an updated fact and the summary, and never written to the
    /// log when its op is dropped.
    #[test]
    fn tc_003_24_apply_ops_redacts_and_never_logs_a_secret() {
        let mut store = memory_store();
        let auto = add_auto_kind(&mut store, "a", MemoryKind::Fact, "Deploy key");
        let secret = "sk-abcdefghijklmnop1234";
        take_log();
        let m = apply(
            &mut store,
            "a",
            MemoryOps {
                summary: Some(format!("User shared password: hunter2 and {secret}")),
                update: vec![FactUpdate { id: auto.id.clone(), text: format!("Deploy key is {secret}") }],
                add: vec![new_fact(MemoryKind::Fact, "password: hunter2", 2)],
                ..MemoryOps::default()
            },
        );
        assert_eq!(m.summary, "User shared password: [redacted]");
        assert_eq!(m.items.iter().find(|i| i.id == auto.id).unwrap().text, "Deploy key is [redacted]");
        assert!(m.items.iter().any(|i| i.text == "password: [redacted]" && i.source == MemorySource::Auto));
        let stored: String =
            store.conn.query_row("SELECT group_concat(text, '|') FROM bot_memory_items WHERE bot_id = 'a'", [], |r| r.get(0)).unwrap();
        assert!(!stored.contains(secret) && !stored.contains("hunter2"), "{stored}");
        assert!(take_log().is_empty());

        // Dropped ops that carry a secret: a duplicate, an over-long fact,
        // and an update of a user fact. The log names them without their text.
        let user = add(&mut store, "User fact");
        let m = apply(
            &mut store,
            "a",
            MemoryOps {
                update: vec![FactUpdate { id: user.id.clone(), text: format!("x {secret}") }],
                add: vec![
                    new_fact(MemoryKind::Fact, "PASSWORD: hunter2", 2),
                    new_fact(MemoryKind::Fact, &format!("{} {secret}", "y".repeat(300)), 2),
                ],
                ..MemoryOps::default()
            },
        );
        assert_eq!(m.items.len(), 3);
        let log = take_log();
        assert_eq!(log.len(), 3, "{log:#?}");
        for line in &log {
            assert!(!line.contains(secret) && !line.contains("hunter2"), "secret in log: {line}");
        }
        assert!(log.iter().any(|l| l == "memory a: dropped add #1 (fact): duplicate"), "{log:#?}");
        for line in &log {
            assert!(!line.contains("PASSWORD") && !line.contains("yyy") && !line.contains("[redacted]"), "fact text in log: {line}");
        }
    }

    /// TC-003-27 row 1: 10 revisions kept, built with `apply_memory_ops`;
    /// another bot's revision and archived fact are untouched.
    #[test]
    fn tc_003_27_revision_cap_with_apply_ops_spares_other_bots() {
        let mut store = memory_store();
        let b_fact = store.add_memory_item("b", MemoryKind::Fact, "B fact", false).unwrap();
        store.delete_memory_item("b", &b_fact.id).unwrap();
        // B: exactly 1 revision and 1 archived fact (the add's snapshot is dropped by hand).
        store.conn.execute("DELETE FROM bot_memory_revisions WHERE bot_id = 'b' AND id <> (SELECT MAX(id) FROM bot_memory_revisions WHERE bot_id = 'b')", []).unwrap();
        let b_revs = revision_rows(&store, "b");
        assert_eq!(b_revs.len(), 1);
        assert_eq!(archived_row(&store, &b_fact.id), (true, "B fact".into()));

        store.set_memory_summary("a", "S1", None).unwrap();
        for n in 2..=12 {
            let m = apply(&mut store, "a", MemoryOps { summary: Some(format!("S{n}")), ..MemoryOps::default() });
            assert_eq!(m.summary, format!("S{n}"));
        }
        let summaries: Vec<String> = revision_rows(&store, "a").into_iter().map(|(_, s, _)| s).collect();
        assert_eq!(summaries, (2..=11).rev().map(|n| format!("S{n}")).collect::<Vec<_>>());
        assert!(!summaries.contains(&"S1".to_string()));
        let reasons: Vec<_> = store.memory_revisions("a").unwrap().into_iter().map(|r| r.reason).collect();
        assert_eq!(reasons, [RevisionReason::Auto; 10]);

        assert_eq!(revision_rows(&store, "b"), b_revs);
        assert_eq!(archived_row(&store, &b_fact.id), (true, "B fact".into()));
        assert_eq!(count(&store, "bot_memory_items", "b"), 1);
    }

    /// TC-003-27 row 2: 201 facts added and deleted one by one: 200 archived
    /// remain, "D1" purged, "D201" kept; another bot untouched.
    #[test]
    fn tc_003_27_archived_cap_201_spares_other_bots() {
        let mut store = memory_store();
        let b_fact = store.add_memory_item("b", MemoryKind::Fact, "B fact", false).unwrap();
        store.delete_memory_item("b", &b_fact.id).unwrap();
        let b_revs = revision_rows(&store, "b");

        let mut ids = Vec::new();
        for n in 1..=201 {
            let item = add(&mut store, &format!("D{n}"));
            store.delete_memory_item("a", &item.id).unwrap();
            ids.push(item.id);
        }
        let archived: Vec<String> = store
            .conn
            .prepare("SELECT text FROM bot_memory_items WHERE bot_id = 'a' AND archived = 1")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(archived.len(), 200);
        assert!(!archived.contains(&"D1".to_string()));
        assert!(archived.contains(&"D2".to_string()) && archived.contains(&"D201".to_string()));
        assert_eq!(count(&store, "bot_memory_items", "a"), 200);

        assert_eq!(revision_rows(&store, "b"), b_revs);
        assert_eq!(archived_row(&store, &b_fact.id), (true, "B fact".into()));
    }

    /// TC-003-28: restoring an `apply_memory_ops` snapshot brings back the
    /// summary, the pinned user fact and the auto fact with their kinds;
    /// `memory_block` follows.
    #[test]
    fn tc_003_28_restore_an_apply_ops_snapshot() {
        let mut store = memory_store();
        store.set_memory_summary("a", "Before", None).unwrap();
        let f1 = store.add_memory_item("a", MemoryKind::Preference, "Answer in Vietnamese", true).unwrap();
        let f2 = add_auto_kind(&mut store, "a", MemoryKind::Task, "Send the Q1 draft");
        let m = apply(
            &mut store,
            "a",
            MemoryOps {
                summary: Some("After".into()),
                remove: vec![f2.id.clone()],
                add: vec![new_fact(MemoryKind::Decision, "Use MySQL", 3)],
                ..MemoryOps::default()
            },
        );
        assert_eq!(m.summary, "After");
        assert_eq!(m.items.iter().map(|i| i.text.as_str()).collect::<Vec<_>>(), ["Answer in Vietnamese", "Use MySQL"]);
        let f3 = m.items.iter().find(|i| i.text == "Use MySQL").unwrap().clone();
        let r = store.memory_revisions("a").unwrap()[0].clone();
        assert_eq!(r.reason, RevisionReason::Auto);
        assert_eq!(revision_rows(&store, "a")[0].1, "Before");
        let v = m.version;

        let restored = store.restore_memory_revision("a", r.id).unwrap();
        assert_eq!(restored, store.memory("a").unwrap());
        assert_eq!(restored.summary, "Before");
        assert!(restored.version > v);
        let ids: Vec<_> = restored.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, [f1.id.as_str(), f2.id.as_str()]);
        let r1 = &restored.items[0];
        assert_eq!(
            (r1.text.as_str(), r1.kind, r1.pinned, r1.source),
            ("Answer in Vietnamese", MemoryKind::Preference, true, MemorySource::User)
        );
        let r2 = &restored.items[1];
        assert_eq!((r2.text.as_str(), r2.kind, r2.pinned, r2.source), ("Send the Q1 draft", MemoryKind::Task, false, MemorySource::Auto));
        assert_eq!(archived_row(&store, &f3.id), (true, "Use MySQL".into()));

        let block = store.memory_block("a").unwrap();
        assert!(block.contains("## Summary\nBefore\n"), "{block}");
        assert!(block.contains("- (preference) Answer in Vietnamese"), "{block}");
        assert!(block.contains("- (task) Send the Q1 draft"), "{block}");
        assert!(!block.contains("Use MySQL") && !block.contains("After"), "{block}");
        assert_eq!(restored.block_chars, block.chars().count());
    }

    /// TC-003-29, all three rows with 50 user/agent messages M1…M50 and
    /// system notes between them.
    #[test]
    fn tc_003_29_pending_messages_rows_1_to_3() {
        let mut store = memory_store();
        let mut m = Vec::new();
        for n in 1..=50i64 {
            let body = if n % 2 == 1 { MessageBody::User { text: format!("M{n}") } } else { MessageBody::agent(format!("M{n}")) };
            m.push(store.push_message("a", Message { created_at: 1000 + n * 10, ..Message::new(body) }).unwrap());
            store.push_message("a", Message { created_at: 1005 + n * 10, ..Message::new(MessageBody::System { text: "note".into() }) }).unwrap();
        }
        let ids = |list: Vec<Message>| list.into_iter().map(|x| x.id).collect::<Vec<_>>();
        let want = |range: std::ops::RangeInclusive<usize>| m[range.start() - 1..*range.end()].iter().map(|x| x.id.clone()).collect::<Vec<_>>();

        // Row 1: watermarkAt null → M11…M50, oldest first.
        assert_eq!(store.memory("a").unwrap().watermark_at, None);
        assert_eq!(ids(store.pending_messages("a").unwrap()), want(11..=50));
        // Row 2: watermarkAt = created_at of M45 → M46…M50.
        let w = apply(&mut store, "a", MemoryOps { watermark_at: Some(m[44].created_at), ..MemoryOps::default() }).watermark_at;
        assert_eq!(w, Some(m[44].created_at));
        assert_eq!(ids(store.pending_messages("a").unwrap()), want(46..=50));
        // Row 3: watermarkAt = created_at of M50 (the newest) → empty.
        let w = apply(&mut store, "a", MemoryOps { watermark_at: Some(m[49].created_at), ..MemoryOps::default() }).watermark_at;
        assert_eq!(w, Some(m[49].created_at));
        assert!(store.pending_messages("a").unwrap().is_empty());
        // A system note after M50 doesn't make it non-empty.
        store.push_message("a", Message { created_at: 9000, ..Message::new(MessageBody::System { text: "late note".into() }) }).unwrap();
        assert!(store.pending_messages("a").unwrap().is_empty());
    }

    // TASK-006: Undo (plan B.3.1).

    /// Fact texts, sorted: facts written in the same millisecond have no fixed order.
    fn texts_of(m: &Memory) -> Vec<&str> {
        let mut texts: Vec<&str> = m.items.iter().map(|i| i.text.as_str()).collect();
        texts.sort();
        texts
    }

    fn reasons(store: &Store, bot_id: &str) -> Vec<RevisionReason> {
        store.memory_revisions(bot_id).unwrap().into_iter().map(|r| r.reason).collect()
    }

    #[test]
    fn undo_walks_back_one_step_per_call() {
        let mut store = memory_store();
        assert!(!store.memory("a").unwrap().can_undo, "nothing written yet");
        assert_eq!(store.undo_memory("a", None).unwrap_err(), memory::NOTHING_TO_UNDO);
        add(&mut store, "A");
        add(&mut store, "B");
        let s2 = store.memory("a").unwrap();
        assert_eq!((s2.version, s2.can_undo, texts_of(&s2)), (2, true, vec!["A", "B"]));
        let s3 = store.undo_memory("a", Some(2)).unwrap();
        assert_eq!((s3.version, s3.can_undo, texts_of(&s3)), (3, true, vec!["A"]), "B removed");
        assert_eq!(reasons(&store, "a"), [RevisionReason::Undo, RevisionReason::User], "u1 added, r2 deleted");
        let s4 = store.undo_memory("a", Some(3)).unwrap();
        assert_eq!((s4.version, s4.can_undo, texts_of(&s4)), (4, false, vec![]), "A removed: back to s0");
        assert_eq!(s4.summary, "");
        assert_eq!(store.undo_memory("a", Some(4)).unwrap_err(), memory::NOTHING_TO_UNDO);
        assert_eq!(store.undo_memory("a", None).unwrap_err(), memory::NOTHING_TO_UNDO);
        assert_eq!(reasons(&store, "a"), [RevisionReason::Undo, RevisionReason::Undo], "only undo rows left");
        assert_eq!(store.memory("a").unwrap().version, 4, "a refused undo changes nothing");
        // The other bot is untouched.
        assert!(!store.memory("b").unwrap().can_undo);
    }

    #[test]
    fn undo_reaches_all_ten_kept_steps() {
        let mut store = memory_store();
        for k in 0..12 {
            add(&mut store, &format!("F{k}"));
        }
        assert_eq!(store.memory_revisions("a").unwrap().len(), memory::MAX_REVISIONS);
        let mut steps = 0;
        while store.undo_memory("a", None).is_ok() {
            steps += 1;
        }
        assert_eq!(steps, memory::MAX_REVISIONS, "every kept step");
        assert_eq!(texts_of(&store.memory("a").unwrap()), vec!["F0", "F1"], "back to before the oldest kept step");
        assert!(store.memory_revisions("a").unwrap().len() <= memory::MAX_REVISIONS);
    }

    #[test]
    fn undo_rows_dont_use_up_the_ten_steps() {
        // Review r1 m1: 10 edits, Undo ×3, 3 new edits → still 10 steps back.
        let mut store = memory_store();
        for k in 0..10 {
            add(&mut store, &format!("F{k}"));
        }
        for _ in 0..3 {
            store.undo_memory("a", None).unwrap();
        }
        assert_eq!(texts_of(&store.memory("a").unwrap()).len(), 7);
        for k in 0..3 {
            add(&mut store, &format!("N{k}"));
        }
        let reasons: Vec<String> = store.memory_revisions("a").unwrap().iter().map(|r| r.reason.label().to_string()).collect();
        assert_eq!(reasons.iter().filter(|r| *r != "undo").count(), memory::MAX_REVISIONS, "{reasons:?}");
        assert_eq!(reasons.iter().filter(|r| *r == "undo").count(), 3, "the undo rows since the oldest kept step stay");
        let mut steps = 0;
        while store.undo_memory("a", None).is_ok() {
            steps += 1;
        }
        assert_eq!(steps, memory::MAX_REVISIONS, "every kept step");
        // N2, N1, N0, then F6 … F0: back to before the first add.
        assert!(texts_of(&store.memory("a").unwrap()).is_empty());
        assert!(store.memory_revisions("a").unwrap().iter().all(|r| r.reason == RevisionReason::Undo));
        assert!(store.memory_revisions("a").unwrap().len() <= memory::MAX_REVISIONS, "undo rows are capped too");
    }

    #[test]
    fn undo_restores_an_auto_compaction_and_keeps_the_watermark() {
        let mut store = memory_store();
        let u = add(&mut store, "Typed");
        let x = add_auto(&mut store, "Auto X", 3);
        let before = store.memory("a").unwrap();
        let ops = MemoryOps {
            summary: Some("New summary".into()),
            add: vec![NewFact { kind: MemoryKind::Task, text: "Auto Y".into(), importance: 1, source_message_id: None }],
            remove: vec![x.id.clone()],
            watermark_at: Some(500),
            ..MemoryOps::default()
        };
        let after = store.apply_memory_ops("a", before.version, &ops, RevisionReason::Auto).unwrap();
        assert_eq!((after.summary.as_str(), after.watermark_at), ("New summary", Some(500)));
        assert_eq!(texts_of(&after), vec!["Auto Y", "Typed"]);
        let undone = store.undo_memory("a", Some(after.version)).unwrap();
        assert_eq!(undone.summary, before.summary);
        assert_eq!(undone.items, before.items, "X back as it was, Y gone");
        assert_eq!(undone.watermark_at, Some(500), "the watermark doesn't move back");
        assert_eq!(undone.version, after.version + 1);
        let y_archived: bool = store
            .conn
            .query_row("SELECT archived FROM bot_memory_items WHERE bot_id = 'a' AND text = 'Auto Y'", [], |r| r.get(0))
            .unwrap();
        assert!(y_archived);
        assert!(undone.items.iter().any(|i| i.id == u.id && i.source == MemorySource::User));
    }

    #[test]
    fn undo_checks_the_version() {
        let mut store = memory_store();
        add(&mut store, "A");
        let m = store.memory("a").unwrap();
        let revs = store.memory_revisions("a").unwrap();
        assert_eq!(store.undo_memory("a", Some(m.version - 1)).unwrap_err(), memory::MEMORY_CHANGED);
        assert_eq!(store.memory("a").unwrap(), m, "nothing changed");
        assert_eq!(store.memory_revisions("a").unwrap(), revs);
        assert_eq!(texts_of(&store.undo_memory("a", Some(m.version)).unwrap()), Vec::<&str>::new());
    }

    #[test]
    fn undo_after_forget_has_nothing_to_undo() {
        let mut store = memory_store();
        add(&mut store, "A");
        store.set_memory_summary("a", "Sum", None).unwrap();
        store.forget_memory("a").unwrap();
        assert!(!store.memory("a").unwrap().can_undo);
        assert_eq!(store.undo_memory("a", None).unwrap_err(), memory::NOTHING_TO_UNDO);
        add(&mut store, "B");
        assert!(store.memory("a").unwrap().can_undo, "a later edit makes Undo available again");
        let m = store.undo_memory("a", None).unwrap();
        assert_eq!((m.summary.as_str(), m.items.len(), m.can_undo), ("", 0, false), "only back to the empty memory");
        assert_eq!(store.undo_memory("a", None).unwrap_err(), memory::NOTHING_TO_UNDO);
    }

    #[test]
    fn undo_keeps_user_and_pinned_flags() {
        let mut store = memory_store();
        let p = store.add_memory_item("a", MemoryKind::Preference, "Short answers", true).unwrap();
        let x = add_auto(&mut store, "Auto fact", 3);
        store.update_memory_item("a", &p.id, &patch(Some("Long answers"), Some(MemoryKind::Decision), Some(false)), None).unwrap();
        store.update_memory_item("a", &x.id, &patch(Some("Edited fact"), None, None), None).unwrap();
        let edited = store.memory("a").unwrap();
        assert!(edited.items.iter().all(|i| i.source == MemorySource::User), "edited text makes both `you`");
        store.undo_memory("a", None).unwrap();
        let m = store.undo_memory("a", None).unwrap();
        let back = |id: &str| m.items.iter().find(|i| i.id == id).unwrap().clone();
        let (p2, x2) = (back(&p.id), back(&x.id));
        assert_eq!((p2.text.as_str(), p2.kind, p2.pinned, p2.source, p2.importance), ("Short answers", MemoryKind::Preference, true, MemorySource::User, 2));
        assert_eq!((x2.text.as_str(), x2.kind, x2.pinned, x2.source, x2.importance), ("Auto fact", MemoryKind::Fact, false, MemorySource::Auto, 3));
    }

    #[test]
    fn memory_for_turn_sends_an_undo_as_a_user_change() {
        let mut store = memory_store();
        add(&mut store, "F1");
        see(&store, Provider::Codex); // Codex saw v1 (F1 only).
        add(&mut store, "F2");
        see(&store, Provider::Claude); // Claude saw v2 (F1, F2).
        store.undo_memory("a", None).unwrap();
        assert_eq!(
            update(&store, Provider::Claude),
            Some(format!("<memory_update>\n{}\nRemoved:\n- (fact) F2\n</memory_update>", memory::UPDATE_CHANGED)),
            "Form 1 with the restored change"
        );
        // Codex saw the version whose revision Undo deleted: it gets all of memory.
        let codex = update(&store, Provider::Codex).unwrap();
        assert!(codex.starts_with(&format!("<memory_update>\n{}", memory::UPDATE_ALL)), "{codex}");
        assert!(codex.contains("- (fact) F1"));
        // An undo even with only auto revisions before it is still a user change.
        let mut store = memory_store();
        add_auto(&mut store, "Auto 1", 2);
        add_auto(&mut store, "Auto 2", 2);
        see(&store, Provider::Claude);
        store.undo_memory("a", None).unwrap();
        assert_eq!(
            update(&store, Provider::Claude),
            Some(format!("<memory_update>\n{}\nRemoved:\n- (fact) Auto 2\n</memory_update>", memory::UPDATE_CHANGED))
        );
    }

    #[test]
    fn remembered_note_is_never_pending() {
        let mut store = memory_store();
        store.push_message("a", Message { created_at: 10, ..Message::new(MessageBody::User { text: "hi".into() }) }).unwrap();
        let item = memory::remember_with(&mut store, "a", "My manager is Lan").unwrap();
        store
            .push_message("a", Message { created_at: 11, ..Message::new(MessageBody::System { text: memory::remembered(&item.text) }) })
            .unwrap();
        let pending = store.pending_messages("a").unwrap();
        assert_eq!(pending.len(), 1, "only the user message");
        assert!(matches!(pending[0].body, MessageBody::User { .. }));
    }

    // TASK-007: session size, rotation and the rotation setting.

    fn context_row(store: &Store, bot_id: &str) -> (i64, Option<String>) {
        store
            .conn
            .query_row("SELECT context_tokens, context_provider FROM bot_memory WHERE bot_id = ?1", [bot_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap()
    }

    #[test]
    fn context_is_per_provider_and_reset_with_sessions() {
        let mut store = memory_store();
        // No bot_memory row yet.
        assert_eq!(store.context("a").unwrap(), (0, None));
        assert_eq!(store.context("nope").unwrap(), (0, None), "unknown bot reads as nothing measured");
        store.set_context("a", Provider::Claude, 110_000).unwrap();
        assert_eq!(store.context("a").unwrap(), (110_000, Some(Provider::Claude)));
        assert_eq!(context_row(&store, "a"), (110_000, Some("claude".into())));
        // Bookkeeping only: the memory still reads as never written.
        let m = store.memory("a").unwrap();
        assert_eq!((m.version, m.updated_at), (0, None));
        store.set_context("a", Provider::Claude, -5).unwrap();
        assert_eq!(store.context("a").unwrap(), (0, Some(Provider::Claude)), "never negative");

        // Forgetting another provider's session keeps a Claude count.
        store.set_context("a", Provider::Claude, 90_000).unwrap();
        store.set_session_id("a", Provider::Codex, None).unwrap();
        assert_eq!(store.context("a").unwrap(), (90_000, Some(Provider::Claude)));
        // Forgetting Claude's zeroes it.
        store.set_session_id("a", Provider::Claude, None).unwrap();
        assert_eq!(store.context("a").unwrap(), (0, None));
        // A Codex count isn't touched by forgetting Claude's session.
        store.set_context("a", Provider::Codex, 5_000).unwrap();
        store.set_session_id("a", Provider::Claude, None).unwrap();
        assert_eq!(store.context("a").unwrap(), (5_000, Some(Provider::Codex)));
        // Saving a session id leaves it.
        store.set_session_id("a", Provider::Codex, Some("t1")).unwrap();
        assert_eq!(store.context("a").unwrap(), (5_000, Some(Provider::Codex)));

        // forget_sessions (a config change) and clear_messages zero it.
        store.forget_sessions("a").unwrap();
        assert_eq!(context_row(&store, "a"), (0, None));
        store.set_context("a", Provider::Antigravity, 7_000).unwrap();
        store.clear_messages("a").unwrap();
        assert_eq!(context_row(&store, "a"), (0, None));

        // Forget everything (memory) keeps it: the session continues.
        store.set_context("a", Provider::Claude, 120_000).unwrap();
        add(&mut store, "Alpha");
        store.forget_memory("a").unwrap();
        assert_eq!(store.context("a").unwrap(), (120_000, Some(Provider::Claude)));
        // Other bots are untouched.
        assert_eq!(store.context("b").unwrap(), (0, None));
    }

    #[test]
    fn rotate_session_forgets_only_that_provider() {
        let store = memory_store();
        store.set_session_id("a", Provider::Claude, Some("c1")).unwrap();
        store.set_session_id("a", Provider::Codex, Some("x1")).unwrap();
        store.set_memory_injected("a", Provider::Claude, 3).unwrap();
        store.set_memory_injected("a", Provider::Codex, 2).unwrap();
        store.set_context("a", Provider::Claude, 110_000).unwrap();
        store.rotate_session("a", Provider::Claude).unwrap();
        assert_eq!(store.session_id("a", Provider::Claude).unwrap(), None);
        assert_eq!(store.session_id("a", Provider::Codex).unwrap().as_deref(), Some("x1"));
        assert_eq!(injected(&store, "a"), [("codex".to_string(), 2)]);
        assert_eq!(store.context("a").unwrap(), (0, None));
        assert!(store.rotate_session("nope", Provider::Claude).is_err());
        // A bot with no memory row rotates too.
        store.set_session_id("b", Provider::Antigravity, Some("g1")).unwrap();
        store.rotate_session("b", Provider::Antigravity).unwrap();
        assert_eq!(store.session_id("b", Provider::Antigravity).unwrap(), None);
    }

    #[test]
    fn recent_messages_skips_onboarding_and_newer() {
        let mut store = Store::open_in_memory().unwrap();
        store.insert_bot(bot("a", 1)).unwrap();
        let at = |store: &mut Store, t: i64, body: MessageBody| {
            store.push_message("a", Message { created_at: t, ..Message::new(body) }).unwrap();
        };
        // Pending setup: onboarding.
        at(&mut store, 1, MessageBody::User { text: "onboarding answer".into() });
        at(&mut store, 2, MessageBody::agent("onboarding question"));
        store.set_setup("a", SetupState::Done, None).unwrap();
        for t in 10..18 {
            let body = if t % 2 == 0 { MessageBody::User { text: format!("u{t}") } } else { MessageBody::agent(format!("b{t}")) };
            at(&mut store, t, body);
        }
        at(&mut store, 18, MessageBody::System { text: "note".into() });
        at(&mut store, 20, MessageBody::User { text: "the message being answered".into() });
        let texts = |m: Vec<Message>| -> Vec<i64> { m.iter().map(|m| m.created_at).collect() };
        assert_eq!(texts(store.recent_messages("a", Some(20), 6).unwrap()), [12, 13, 14, 15, 16, 17]);
        assert_eq!(texts(store.recent_messages("a", Some(20), 100).unwrap()), [10, 11, 12, 13, 14, 15, 16, 17]);
        assert_eq!(texts(store.recent_messages("a", None, 2).unwrap()), [17, 20]);
        assert_eq!(texts(store.recent_messages("a", Some(10), 6).unwrap()), Vec::<i64>::new(), "onboarding left out");
    }

    #[test]
    fn app_settings_rotate_tokens() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.app_settings().memory_rotate_tokens, 100_000);
        for v in [0, 50_000, 150_000, 100_000] {
            store.set_app_settings(&AppSettings { memory_rotate_tokens: v, ..store.app_settings() }).unwrap();
            assert_eq!(store.app_settings().memory_rotate_tokens, v);
        }
        for junk in ["12345", "abc", "", "-1"] {
            store.set_app_setting("memory_rotate_tokens", junk).unwrap();
            assert_eq!(store.app_settings().memory_rotate_tokens, 100_000, "{junk:?}");
        }
        // An older caller's object without the field keeps 100k.
        let old = r#"{"provider":"claude","defaultModel":"claude-sonnet-5-5","codexModel":null,"effort":"medium","theme":"light"}"#;
        let parsed: AppSettings = serde_json::from_str(old).unwrap();
        assert_eq!(parsed.memory_rotate_tokens, 100_000);
        let json = serde_json::to_value(store.app_settings()).unwrap();
        assert_eq!(json["memoryRotateTokens"], 100_000);
        assert!(json.get("memory_rotate_tokens").is_none());
    }

    // TASK-018: connector rows.

    #[test]
    fn connectors_round_trip() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.connectors().unwrap(), Vec::<Connector>::new());
        assert_eq!(store.connector("gmail").unwrap(), None);

        store.set_connector_client("gmail", "proj-1", "client-1").unwrap();
        let row = store.connector("gmail").unwrap().unwrap();
        assert_eq!(row.project_id, "proj-1");
        assert_eq!(row.client_id, "client-1");
        assert_eq!(row.status, ConnectorStatus::ClientOnly);
        assert_eq!((row.account, row.scopes, row.connected_at), (None, None, None));

        store.set_connector_connected("gmail", "me@gmail.com", "scope-a", 42).unwrap();
        let row = store.connector("gmail").unwrap().unwrap();
        assert_eq!(row.status, ConnectorStatus::Connected);
        assert_eq!(row.account.as_deref(), Some("me@gmail.com"));
        assert_eq!(row.scopes.as_deref(), Some("scope-a"));
        assert_eq!(row.connected_at, Some(42));

        store.set_connector_status("gmail", ConnectorStatus::Reconnect).unwrap();
        let row = store.connector("gmail").unwrap().unwrap();
        assert_eq!(row.status, ConnectorStatus::Reconnect);
        assert_eq!(row.account.as_deref(), Some("me@gmail.com"), "reconnect keeps the account (R8)");

        store.clear_connector_connection("gmail").unwrap();
        let row = store.connector("gmail").unwrap().unwrap();
        assert_eq!(row.status, ConnectorStatus::ClientOnly);
        assert_eq!((row.account, row.scopes, row.connected_at), (None, None, None));
        assert_eq!(row.project_id, "proj-1");

        assert_eq!(store.connectors().unwrap().len(), 1);
        store.delete_connector("gmail").unwrap();
        assert_eq!(store.connectors().unwrap(), Vec::<Connector>::new());
        store.delete_connector("gmail").unwrap();
    }

    #[test]
    fn set_connector_client_on_conflict_resets_connection_and_keeps_permissions() {
        let store = Store::open_in_memory().unwrap();
        store.set_connector_client("gmail", "proj-1", "client-1").unwrap();
        store.set_connector_connected("gmail", "me@gmail.com", "scope-a", 42).unwrap();
        store.conn.execute("UPDATE connectors SET permissions = '{\"search\":\"ask\"}' WHERE id = 'gmail'", []).unwrap();

        store.set_connector_client("gmail", "proj-2", "client-2").unwrap();
        let row = store.connector("gmail").unwrap().unwrap();
        assert_eq!((row.project_id.as_str(), row.client_id.as_str()), ("proj-2", "client-2"));
        assert_eq!(row.status, ConnectorStatus::ClientOnly);
        assert_eq!((row.account, row.scopes, row.connected_at), (None, None, None));
        let permissions: String =
            store.conn.query_row("SELECT permissions FROM connectors WHERE id = 'gmail'", [], |r| r.get(0)).unwrap();
        assert_eq!(permissions, "{\"search\":\"ask\"}");
    }

    #[test]
    fn restore_connector_puts_the_row_back_and_keeps_permissions() {
        let store = Store::open_in_memory().unwrap();
        store.set_connector_client("gmail", "proj-1", "client-1").unwrap();
        store.set_connector_connected("gmail", "me@gmail.com", "scope-a", 42).unwrap();
        store.set_connector_status("gmail", ConnectorStatus::Reconnect).unwrap();
        store.conn.execute("UPDATE connectors SET permissions = '{\"search\":\"ask\"}' WHERE id = 'gmail'", []).unwrap();
        let before = store.connector("gmail").unwrap().unwrap();

        store.set_connector_client("gmail", "proj-2", "client-2").unwrap();
        store.restore_connector(&before).unwrap();
        assert_eq!(store.connector("gmail").unwrap(), Some(before.clone()));
        let permissions: String = store.conn.query_row("SELECT permissions FROM connectors WHERE id = 'gmail'", [], |r| r.get(0)).unwrap();
        assert_eq!(permissions, "{\"search\":\"ask\"}");

        // A deleted row comes back too.
        store.delete_connector("gmail").unwrap();
        store.restore_connector(&before).unwrap();
        assert_eq!(store.connector("gmail").unwrap(), Some(before));
    }

    #[test]
    fn connector_updates_need_a_row() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.set_connector_connected("gmail", "a", "b", 1), Err("unknown connector gmail".into()));
        assert_eq!(store.set_connector_status("gmail", ConnectorStatus::Reconnect), Err("unknown connector gmail".into()));
        assert_eq!(store.clear_connector_connection("gmail"), Err("unknown connector gmail".into()));
    }
}
