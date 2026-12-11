// Memory storage (TASK-003): a bot's summary and facts are kept in their own
// tables, within limits, never exported, and deleted with the bot. There is
// no UI yet (TASK-006), so the test calls the commands and checks kbot.db.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, launch } from "./app.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const query = (sql: string, ...params: string[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number>[];
  } finally {
    db.close();
  }
};

/** The command's own error text, without WebDriver's wrapper. */
const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/** Calls a Tauri command from the window; rejects with its exact error text. */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((value) => ({ value }))
        .catch((e) => ({ error: String(e) })),
    cmd,
    args,
  ).catch((e) => {
    throw unwrap(e);
  })) as { value?: T; error?: string };
  if (out.error !== undefined) throw new Error(out.error);
  return out.value as T;
}

interface Item {
  id: string;
  kind: string;
  text: string;
  source: string;
  pinned: boolean;
  importance: number;
}
interface Memory {
  summary: string;
  version: number;
  watermarkAt: number | null;
  updatedAt: number | null;
  items: Item[];
  blockChars: number;
}

const TABLES = ["bot_memory", "bot_memory_items", "bot_memory_revisions"];
const rows = (table: string, botId: string) => Number(query(`SELECT COUNT(*) AS n FROM ${table} WHERE bot_id = ?`, botId)[0].n);

test("a new bot has memory on and empty; facts and the summary round-trip within the limits", async () => {
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    for (const table of TABLES) assert.equal(query("SELECT name FROM sqlite_master WHERE name = ?", table).length, 1, table);
    assert.equal(Number(query("SELECT MAX(version) AS v FROM schema_migrations")[0].v), 8);

    const bot = await invoke<{ id: string; config: { memory: boolean } }>(browser, "create_bot", { name: "Scout", image: "bot01" });
    assert.equal(bot.config.memory, true);
    const empty = await invoke<Memory>(browser, "bot_memory", { botId: bot.id });
    assert.deepEqual(empty, { summary: "", version: 0, watermarkAt: null, updatedAt: null, items: [], blockChars: 0 });

    const fact = await invoke<Item>(browser, "add_memory_item", { botId: bot.id, kind: "preference", text: "Answer in Vietnamese", pinned: null });
    assert.equal(fact.source, "user");
    assert.equal(fact.importance, 2);
    assert.equal(fact.pinned, false);
    await assert.rejects(
      invoke(browser, "add_memory_item", { botId: bot.id, kind: "fact", text: "x".repeat(301) }),
      { message: "A memory can be 1–300 characters." },
    );
    await assert.rejects(invoke(browser, "add_memory_item", { botId: bot.id, kind: "secret", text: "x" }), /secret/);
    await assert.rejects(
      invoke(browser, "set_memory_summary", { botId: bot.id, summary: "s".repeat(2401) }),
      { message: "The summary can be up to 2,400 characters." },
    );
    const withSummary = await invoke<Memory>(browser, "set_memory_summary", { botId: bot.id, summary: "User plans Q1.", expectedVersion: 1 });
    assert.equal(withSummary.version, 2);
    await assert.rejects(
      invoke(browser, "set_memory_summary", { botId: bot.id, summary: "Stale", expectedVersion: 1 }),
      { message: "Memory changed while you were editing. Your edit was not saved." },
    );

    const key = await invoke<Item>(browser, "add_memory_item", { botId: bot.id, kind: "fact", text: "Key is sk-abcdefghijklmnopqrstuvwx" });
    assert.equal(key.text, "Key is [redacted]");
    const pinned = await invoke<Item>(browser, "update_memory_item", { botId: bot.id, itemId: key.id, patch: { pinned: true } });
    assert.equal(pinned.pinned, true);
    let memory = await invoke<Memory>(browser, "bot_memory", { botId: bot.id });
    assert.deepEqual(memory.items.map((i) => i.id), [key.id, fact.id]);
    assert.equal(memory.version, 4);
    assert.ok(memory.blockChars > 0);

    await invoke(browser, "delete_memory_item", { botId: bot.id, itemId: fact.id });
    memory = await invoke<Memory>(browser, "bot_memory", { botId: bot.id });
    assert.deepEqual(memory.items.map((i) => i.id), [key.id]);
    await assert.rejects(invoke(browser, "delete_memory_item", { botId: bot.id, itemId: fact.id }), { message: `unknown memory ${fact.id}` });

    // In the database: the deleted fact is archived, the key is redacted.
    const stored = query("SELECT id, text, archived FROM bot_memory_items WHERE bot_id = ? ORDER BY created_at", bot.id);
    assert.deepEqual(stored.map((r) => [r.text, Number(r.archived)]), [["Answer in Vietnamese", 1], ["Key is [redacted]", 0]]);
    assert.equal(JSON.stringify(query("SELECT * FROM bot_memory_items")).includes("sk-abc"), false);

    await invoke(browser, "forget_memory", { botId: bot.id });
    memory = await invoke<Memory>(browser, "bot_memory", { botId: bot.id });
    assert.deepEqual([memory.summary, memory.items.length, memory.version, memory.blockChars], ["", 0, 6, 0]);
    assert.equal(rows("bot_memory_items", bot.id), 0);
    assert.equal(query("SELECT reason FROM bot_memory_revisions WHERE bot_id = ? ORDER BY id DESC LIMIT 1", bot.id)[0].reason, "clear");

    await assert.rejects(invoke(browser, "bot_memory", { botId: "nope" }), { message: "unknown bot nope" });
  } finally {
    await session.close();
  }
});

test("deleting a bot deletes its memory; an exported file has none and an imported bot starts empty", async () => {
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    const bot = await invoke<{ id: string }>(browser, "create_bot", { name: "Keeper", image: "bot02" });
    await invoke(browser, "skip_setup", { botId: bot.id });
    const gone = await invoke<Item>(browser, "add_memory_item", { botId: bot.id, kind: "fact", text: "ZEBRA-ARCHIVED" });
    await invoke(browser, "delete_memory_item", { botId: bot.id, itemId: gone.id });
    await invoke(browser, "add_memory_item", { botId: bot.id, kind: "decision", text: "ZEBRA-FACT", pinned: true });
    await invoke(browser, "set_memory_summary", { botId: bot.id, summary: "ZEBRA-SUMMARY" });
    for (const table of TABLES) assert.ok(rows(table, bot.id) > 0, table);

    const path = join(dataDir, "Keeper.kbot-agent.json");
    await invoke(browser, "export_bot", { botId: bot.id, path });
    const text = readFileSync(path, "utf8");
    assert.equal(text.includes("ZEBRA"), false);
    const file = JSON.parse(text);
    assert.equal(file.agent.config.memory, true);
    assert.equal("summary" in file.agent, false);
    assert.equal("items" in file.agent, false);

    const preview = await invoke<{ file: unknown }>(browser, "read_import", { path });
    const imported = await invoke<{ id: string }>(browser, "import_kbot", { file: preview.file });
    const fresh = await invoke<Memory>(browser, "bot_memory", { botId: imported.id });
    assert.deepEqual([fresh.version, fresh.items.length, fresh.summary], [0, 0, ""]);
    const [row] = query("SELECT config FROM bots WHERE id = ?", imported.id);
    assert.equal(JSON.parse(String(row.config)).memory, true);

    await invoke(browser, "delete_bot", { botId: bot.id });
    for (const table of TABLES) assert.equal(rows(table, bot.id), 0, table);
    await assert.rejects(invoke(browser, "bot_memory", { botId: bot.id }), { message: `unknown bot ${bot.id}` });
  } finally {
    await session.close();
  }
});
