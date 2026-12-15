// Databases from older app versions, for migration e2e tests (TASK-017).
//
// FX-FRESH is just an empty data dir. FX-0011 is a `kbot.db` built the way an
// app at migration 0011 left it: migrations 0001…0011 from
// src-tauri/migrations, one `schema_migrations` row each, then two bots with
// `bots.memory_from` set and NULL. The connection is closed before the app is
// launched, so nothing holds the file.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS_DIR = join(import.meta.dirname, "../src-tauri/migrations");

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** The migration files up to `max`, in version order (as `build.rs` embeds them). */
export function migrationsUpTo(max: number): Migration[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .map((f) => {
      const [, v, name] = /^(\d{4})_(.+)\.sql$/.exec(f) as RegExpExecArray;
      return { version: Number(v), name, sql: readFileSync(join(MIGRATIONS_DIR, f), "utf8") };
    })
    .filter((m) => m.version <= max)
    .sort((a, b) => a.version - b.version);
}

/** Fixed values seeded by `seed0011`. */
export const FX = {
  /** `bots.memory_from` of QA Alpha (ms). */
  memoryFrom: 1733000000000,
  alpha: {
    id: "qa-alpha",
    name: "QA Alpha",
    question: "QA Alpha seeded question: what is on today?",
    answer: "QA Alpha seeded answer: the weekly report.",
  },
  beta: { id: "qa-beta", name: "QA Beta" },
  tag: { id: "qa-tag-id", name: "qa-tag" },
} as const;

/**
 * Builds `<dataDir>/kbot.db` at version 11 with QA Alpha (memory_from set,
 * pinned, tag qa-tag, Memory and MCP servers & tools on, 2 messages, the first
 * an onboarding one) and QA Beta (memory_from NULL, not pinned, no tag, both
 * switches off, no messages). Both finished setup. QA Alpha is the older bot,
 * so only `pinned` puts it first in the sidebar.
 */
export function seed0011(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, "kbot.db"));
  try {
    db.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL);`);
    for (const m of migrationsUpTo(11)) {
      db.exec("BEGIN");
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, 1732000000000 + m.version);
      db.exec("COMMIT");
    }
    const { alpha, beta, tag, memoryFrom } = FX;
    db.prepare("INSERT INTO tags (id, name, color, created_at) VALUES (?, ?, '#3b82f6', 1732800000000)").run(tag.id, tag.name);
    const bot = db.prepare(
      `INSERT INTO bots (id, name, kind, icon, shape, color, pinned, created_at, updated_at, preview,
                         setup_state, setup_step, config, claude_session_id, last_run_at, unread, memory_from)
       VALUES (?, ?, 'icon', ?, NULL, ?, ?, ?, ?, ?, 'done', NULL, ?, NULL, ?, 0, ?)`,
    );
    bot.run(
      alpha.id,
      alpha.name,
      "bot01",
      "",
      1,
      1732900000000,
      1733000100000,
      alpha.answer,
      JSON.stringify({ description: "Alpha", instructions: "Be brief.", webAccess: false, extendedTools: true, memory: true }),
      1733000050000,
      memoryFrom,
    );
    bot.run(
      beta.id,
      beta.name,
      "happy",
      "#0ea5e9",
      0,
      1732950000000,
      1732950000000,
      "",
      JSON.stringify({ description: "Beta", instructions: "Be kind.", webAccess: false, extendedTools: false, memory: false }),
      null,
      null,
    );
    db.prepare("INSERT INTO bot_tags (bot_id, tag_id, added_at) VALUES (?, ?, 1732900000001)").run(alpha.id, tag.id);
    const message = db.prepare("INSERT INTO messages (id, bot_id, created_at, body, onboarding) VALUES (?, ?, ?, ?, ?)");
    // Asked during onboarding (at or before memory_from), answered after it.
    message.run("qa-alpha-m1", alpha.id, memoryFrom - 10_000, JSON.stringify({ type: "user", text: alpha.question }), 1);
    message.run("qa-alpha-m2", alpha.id, memoryFrom + 100_000, JSON.stringify({ type: "agent", text: alpha.answer }), 0);
  } finally {
    db.close();
  }
}

/** Runs `fn` on a read-only connection to `<dataDir>/kbot.db`. */
export function withDb<T>(dataDir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Column names of `table`. */
export const columns = (db: DatabaseSync, table: string) =>
  db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map((r) => String(r.name));

/** `schema_migrations` as `[version, name]`, in order. */
export const appliedMigrations = (db: DatabaseSync) =>
  db
    .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
    .all()
    .map((r) => [Number(r.version), String(r.name)] as const);

/**
 * What must survive the upgrade: every bots column but `memory_from`, the
 * tags, and every message with its onboarding flag.
 */
export function dataSnapshot(db: DatabaseSync) {
  const bots = db
    .prepare("SELECT * FROM bots ORDER BY id")
    .all()
    .map(({ memory_from: _, ...rest }) => rest);
  const tags = db.prepare("SELECT bt.bot_id, t.id, t.name, t.color, t.created_at, bt.added_at FROM bot_tags bt JOIN tags t ON t.id = bt.tag_id ORDER BY bt.bot_id, t.id").all();
  const messages = db.prepare("SELECT * FROM messages ORDER BY id").all();
  return JSON.parse(JSON.stringify({ bots, tags, messages }));
}
