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
import { type Browser, button, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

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
    assert.equal(Number(query("SELECT MAX(version) AS v FROM schema_migrations")[0].v), 11); // 0011: bot_memory.context_provider (TASK-007)

    const bot = await invoke<{ id: string; config: { memory: boolean } }>(browser, "create_bot", { name: "Scout", image: "bot01" });
    assert.equal(bot.config.memory, true);
    const empty = await invoke<Memory>(browser, "bot_memory", { botId: bot.id });
    assert.deepEqual(empty, { summary: "", version: 0, watermarkAt: null, updatedAt: null, items: [], blockChars: 0, error: null, canUndo: false });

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
    // update_memory_item returns the whole memory after the change (TASK-011).
    const afterPin = await invoke<Memory>(browser, "update_memory_item", { botId: bot.id, itemId: key.id, patch: { pinned: true } });
    assert.equal(afterPin.version, 4);
    assert.equal(afterPin.items.find((i) => i.id === key.id)?.pinned, true);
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
    // Forget is for good (owner decision, TASK-005): no snapshot is left to restore.
    assert.equal(rows("bot_memory_revisions", bot.id), 0);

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

// TC-003-30 (desktop, fake CLI): turning the memory switch off or on starts a
// new CLI session on the next message; saving the same config resumes it.
test("changing only the memory switch starts a new CLI session; saving the same config keeps it", async () => {
  const name = "Switch Bot";
  const log = join(dataDir, "claude-calls.jsonl");
  const session = await launch(dataDir, { FAKE_CLAUDE_LOG: log });
  const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const readBot = () => {
    const [row] = query("SELECT id, config FROM bots");
    return { id: String(row.id), config: JSON.parse(String(row.config)) as Record<string, unknown> };
  };
  let before: Record<string, unknown>;
  let botId: string;
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    ({ id: botId, config: before } = readBot());
    assert.equal(before.memory, true);

    const turn = async (text: string) => {
      await send(browser, name, text);
      await waitForText(browser, `Fake reply to: ${text}`);
      await waitForRunEnd(browser);
    };
    const save = (config: Record<string, unknown>) => invoke(browser, "update_bot_config", { botId, config });

    await turn("first");
    await save({ ...before, memory: false }); // true → false
    await turn("second");
    await save({ ...before, memory: false }); // no change
    await turn("third");
    await save({ ...before, memory: true }); // false → true
    await turn("fourth");

    // Only the switch changed, and the chat is all still there.
    assert.deepEqual(readBot().config, before);
    const texts = query(
      "SELECT json_extract(body, '$.text') AS t FROM messages WHERE bot_id = ? AND json_extract(body, '$.type') IN ('user', 'agent') ORDER BY created_at",
      botId,
    ).map((r) => String(r.t));
    for (const text of ["first", "second", "third", "fourth"]) {
      assert.ok(texts.includes(text), `user message ${text}`);
      assert.ok(texts.some((t) => t.includes(`Fake reply to: ${text}`)), `reply to ${text}`);
    }
  } finally {
    await session.close();
  }

  const runs = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[])
    .filter((a) => a[0] === "-p" && !a.includes("--json-schema"));
  assert.equal(runs.length, 4);
  const resumed = runs.map((a) => at(a, "--resume"));
  const started = runs.map((a) => at(a, "--session-id"));
  // first: new; second (after true → false): new; third (same config): resumes second's; fourth (false → true): new.
  assert.deepEqual(
    resumed.map((r) => r !== undefined),
    [false, false, true, false],
  );
  assert.ok(started[0] && started[1] && started[3]);
  assert.notEqual(started[1], started[0]);
  assert.equal(resumed[2], started[1]);
  assert.notEqual(started[3], started[1]);
});
