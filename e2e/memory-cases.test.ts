// Memory storage (TASK-003): the P1 cases of `e2e-cases.md` that the browser
// mock proved, run again in the desktop build through the Tauri commands.
// There is no memory UI yet (TASK-006), so each case calls the commands with
// `invoke` and listens for `kbot://memory` in the app window.
//
// One app launch for the whole file; every case (and every Examples row) runs
// on its own new bot, which stands in for "a fresh PRE-BOT".
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { type Browser, launch } from "./app.ts";

interface Item {
  id: string;
  kind: string;
  text: string;
  source: string;
  pinned: boolean;
  importance: number;
  createdAt: number;
  updatedAt: number;
}
interface Memory {
  summary: string;
  version: number;
  watermarkAt: number | null;
  updatedAt: number | null;
  items: Item[];
  blockChars: number;
}
interface Bot {
  id: string;
  name: string;
  config: { memory?: boolean };
}

const MSG_LENGTH = "A memory can be 1–300 characters.";
const MSG_PINS = "You can pin up to 20 memories.";
const MSG_SUMMARY = "The summary can be up to 2,400 characters.";
const MSG_CHANGED = "Memory changed while you were editing. Your edit was not saved.";

let dataDir: string;
let session: Awaited<ReturnType<typeof launch>>;
let browser: Browser;

/** The command's own error text, without WebDriver's wrapper. */
const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/** Calls a Tauri command from the window; rejects with its exact error text. */
async function invoke<T>(cmd: string, args: object = {}): Promise<T> {
  const out = (await browser
    .execute(
      (cmd: string, args: object) =>
        (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__
          .invoke(cmd, args)
          .then((value) => ({ value }))
          .catch((e) => ({ error: String(e) })),
      cmd,
      args,
    )
    .catch((e) => {
      throw unwrap(e);
    })) as { value?: T; error?: string };
  if (out.error !== undefined) throw new Error(out.error);
  return out.value as T;
}

// `kbot://memory` in the window, the way `backend.onMemory` listens. Events
// arrive apart from command results, so `takeEvents` first emits a barrier
// event of its own and waits for it: every event the earlier commands sent
// has been delivered by then.
type Hooks = {
  __TAURI_INTERNALS__: {
    invoke: (cmd: string, args: object) => Promise<unknown>;
    transformCallback: (cb: (e: { payload: unknown }) => void) => number;
  };
  __e2eMemory: { events: unknown[]; barrier: number; seq: number };
};

async function listenForMemoryEvents() {
  await browser.execute(async () => {
    const w = window as unknown as Hooks;
    const tauri = w.__TAURI_INTERNALS__;
    w.__e2eMemory = { events: [], barrier: 0, seq: 0 };
    await tauri.invoke("plugin:event|listen", {
      event: "kbot://memory",
      target: { kind: "Any" },
      handler: tauri.transformCallback((e) => w.__e2eMemory.events.push(e.payload)),
    });
    await tauri.invoke("plugin:event|listen", {
      event: "e2e://barrier",
      target: { kind: "Any" },
      handler: tauri.transformCallback((e) => {
        w.__e2eMemory.barrier = e.payload as number;
      }),
    });
  });
}

/** The `kbot://memory` payloads since the last call, oldest first. */
async function takeEvents(): Promise<unknown[]> {
  return (await browser.execute(async () => {
    const w = window as unknown as Hooks;
    const seq = ++w.__e2eMemory.seq;
    await w.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "e2e://barrier", payload: seq });
    const deadline = Date.now() + 5_000;
    while (w.__e2eMemory.barrier !== seq) {
      if (Date.now() > deadline) throw new Error("e2e barrier event never arrived");
      await new Promise((r) => setTimeout(r, 5));
    }
    return w.__e2eMemory.events.splice(0);
  })) as unknown[];
}

const s = (n: number, ch = "a") => ch.repeat(n);
/** The rejection's message, or "RESOLVED". */
const err = (p: Promise<unknown>) =>
  p.then(
    () => "RESOLVED",
    (e: Error) => e.message,
  );
/** So `updatedAt` strictly increases. */
const tick = () => new Promise((r) => setTimeout(r, 5));

const memory = (botId: string) => invoke<Memory>("bot_memory", { botId });
const ids = (m: Memory) => m.items.map((i) => i.id);
const add = (botId: string, kind: string, text: string, pinned = false) =>
  invoke<Item>("add_memory_item", { botId, kind, text, pinned });
/** Returns the whole memory after the change (TASK-011). */
const update = (botId: string, itemId: string, patch: object, expectedVersion: number | null = null) =>
  invoke<Memory>("update_memory_item", { botId, itemId, patch, expectedVersion });
/** Returns the whole memory after the delete (TASK-011). */
const remove = (botId: string, itemId: string) => invoke<Memory>("delete_memory_item", { botId, itemId });
const setSummary = (botId: string, summary: string, expectedVersion: number | null = null) =>
  invoke<Memory>("set_memory_summary", { botId, summary, expectedVersion });
const forget = (botId: string) => invoke<null>("forget_memory", { botId });

let bots = 0;
/** PRE-BOT: a new chat bot with its setup done and its memory untouched. */
async function freshBot(): Promise<Bot> {
  const made = await invoke<Bot>("create_bot", { name: `Scout ${++bots}`, image: "bot01" });
  await invoke("skip_setup", { botId: made.id });
  const bot = (await invoke<Bot[]>("list_bots")).find((b) => b.id === made.id);
  assert.ok(bot);
  return bot;
}

/** Setup end: clears the events and returns the memory to compare against. */
async function setupEnd(botId: string) {
  await takeEvents();
  return memory(botId);
}

const one = (botId: string) => [{ botId }];

const query = (sql: string, ...params: string[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number>[];
  } finally {
    db.close();
  }
};

/** Every object key anywhere in `value`. */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keysOf(v, out);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  return out;
}

describe("memory cases (TASK-003 P1, desktop)", () => {
  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
    session = await launch(dataDir);
    browser = session.browser;
    await listenForMemoryEvents();
  });

  after(async () => {
    await session?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("TC-003-01: a new bot has memory on and an empty memory; reading it emits nothing", async () => {
    const bot = await freshBot();
    await takeEvents();
    assert.equal(bot.config.memory, true);
    assert.deepEqual(await memory(bot.id), { summary: "", version: 0, watermarkAt: null, updatedAt: null, items: [], blockChars: 0, error: null, canUndo: false });
    assert.deepEqual(await takeEvents(), []);
  });

  test("TC-003-05: adding a fact stores a cleaned user fact, bumps version once, emits one event", async () => {
    const bot = await freshBot();
    assert.equal((await setupEnd(bot.id)).version, 0);
    const a = await add(bot.id, "preference", "  Answer   in\nVietnamese  ");
    assert.equal(a.text, "Answer in Vietnamese");
    assert.equal(a.kind, "preference");
    assert.equal(a.source, "user");
    assert.equal(a.pinned, false);
    assert.equal(a.importance, 2);
    assert.ok(typeof a.id === "string" && a.id.length > 0);
    assert.equal(typeof a.createdAt, "number");
    assert.equal(typeof a.updatedAt, "number");
    let m = await memory(bot.id);
    assert.deepEqual(m.items, [a]);
    assert.equal(m.version, 1);
    assert.equal(typeof m.updatedAt, "number");
    assert.ok(m.blockChars > 0);
    assert.deepEqual(await takeEvents(), one(bot.id));

    await tick();
    const b = await add(bot.id, "fact", "Team lead is An");
    assert.ok(b.updatedAt > a.updatedAt, `${b.updatedAt} > ${a.updatedAt}`);
    m = await memory(bot.id);
    assert.deepEqual(ids(m), [b.id, a.id]);
    assert.equal(m.version, 2);
    assert.deepEqual(await takeEvents(), one(bot.id));
  });

  test("TC-003-06: editing a fact's text, kind or pin bumps version once; a pinned fact stays ahead of newer unpinned ones", async (t) => {
    const rows: [object, object, boolean][] = [
      [{ text: "Answer in English" }, { text: "Answer in English", kind: "preference", pinned: false, source: "user" }, false],
      [{ kind: "decision" }, { text: "Answer in Vietnamese", kind: "decision", pinned: false, source: "user" }, false],
      [{ pinned: true }, { text: "Answer in Vietnamese", kind: "preference", pinned: true, source: "user" }, true],
      [
        { text: "Answer in English", kind: "fact", pinned: true },
        { text: "Answer in English", kind: "fact", pinned: true, source: "user" },
        true,
      ],
    ];
    for (const [i, [patch, expected, pinnedRow]] of rows.entries()) {
      await t.test(`row ${i + 1}: ${JSON.stringify(patch)}`, async () => {
        const bot = await freshBot();
        const a = await add(bot.id, "preference", "Answer in Vietnamese");
        await tick();
        const b = await add(bot.id, "fact", "Team lead is An");
        await tick();
        const start = await setupEnd(bot.id);
        assert.deepEqual([start.version, ids(start)], [2, [b.id, a.id]]);

        const r = await update(bot.id, a.id, patch);
        assert.equal(r.version, 3);
        const e = r.items.find((i) => i.id === a.id)!;
        assert.deepEqual({ text: e.text, kind: e.kind, pinned: e.pinned, source: e.source }, expected);
        assert.equal(e.id, a.id);
        assert.equal(e.importance, 2);
        assert.ok(e.updatedAt > b.updatedAt, `${e.updatedAt} > ${b.updatedAt}`);
        let m = await memory(bot.id);
        assert.deepEqual(ids(m), [a.id, b.id]);
        assert.deepEqual(m.items[0], e);
        assert.equal(m.version, 3);
        assert.deepEqual(r, m, "update_memory_item returns the same memory bot_memory reads");
        assert.deepEqual(await takeEvents(), one(bot.id));

        if (pinnedRow) {
          await tick();
          const c = await add(bot.id, "fact", "Newest unpinned");
          assert.ok(c.updatedAt > e.updatedAt, `${c.updatedAt} > ${e.updatedAt}`);
          m = await memory(bot.id);
          assert.deepEqual(ids(m), [a.id, c.id, b.id]);
          assert.equal(m.version, 4);
          assert.deepEqual(await takeEvents(), one(bot.id));
        }
      });
    }
  });

  test("TC-003-07: deleting a fact removes it from memory; deleting it again is refused", async () => {
    const bot = await freshBot();
    const a = await add(bot.id, "fact", "Fact A");
    const b = await add(bot.id, "fact", "Fact B");
    assert.equal((await setupEnd(bot.id)).version, 2);

    const r = await remove(bot.id, a.id); // the whole memory after the delete (TASK-011)
    assert.notEqual(r, null);
    assert.equal(r.version, 3);
    assert.deepEqual(r.items, [b]);
    let m = await memory(bot.id);
    assert.deepEqual(m.items, [b]);
    assert.equal(m.version, 3);
    assert.deepEqual(r, m, "delete_memory_item returns the same memory bot_memory reads");
    assert.deepEqual(await takeEvents(), one(bot.id));

    const mid = await memory(bot.id);
    assert.equal(await err(remove(bot.id, a.id)), `unknown memory ${a.id}`);
    assert.equal(await err(update(bot.id, a.id, { text: "x" })), `unknown memory ${a.id}`);
    m = await memory(bot.id);
    assert.deepEqual(m, mid);
    assert.deepEqual(await takeEvents(), []);
  });

  test('TC-003-08: setting the summary keeps line breaks and trims; "" clears it', async () => {
    const bot = await freshBot();
    const start = await setupEnd(bot.id);
    assert.deepEqual([start.version, start.items.length], [0, 0]);

    const m = await setSummary(bot.id, "  Q1 plan for project X.\nWaiting on budget.  ");
    assert.equal(m.summary, "Q1 plan for project X.\nWaiting on budget.");
    assert.equal(m.version, 1);
    assert.ok(m.blockChars > 0);
    assert.deepEqual(m, await memory(bot.id));
    assert.deepEqual(await takeEvents(), one(bot.id));

    const c = await setSummary(bot.id, "");
    assert.deepEqual([c.summary, c.version, c.blockChars], ["", 2, 0]);
    assert.deepEqual(await takeEvents(), one(bot.id));
  });

  test("TC-003-09: forget empties summary and all facts, moves watermarkAt, and still counts on empty memory", async () => {
    // PRE-BOT-MSG: "hello" answered by the fake Claude CLI.
    const bot = await freshBot();
    const t0 = Date.now();
    await invoke("send_message", { botId: bot.id, text: "hello" });
    const deadline = Date.now() + 15_000;
    for (;;) {
      const messages = await invoke<{ type: string; text?: string }[]>("get_messages", { botId: bot.id });
      const replied = messages.some((msg) => msg.type === "agent" && msg.text?.includes("Fake reply to: hello"));
      const running = await invoke<string[]>("running_bots");
      if (replied && !running.includes(bot.id)) break;
      assert.ok(Date.now() < deadline, "the fake CLI never answered hello");
      await new Promise((r) => setTimeout(r, 100));
    }

    await add(bot.id, "fact", "Fact A", true);
    const b = await add(bot.id, "fact", "Fact B");
    await remove(bot.id, b.id);
    await setSummary(bot.id, "Some summary");
    assert.equal((await setupEnd(bot.id)).version, 4);

    assert.equal(await forget(bot.id), null); // `undefined` in the JS API
    const m = await memory(bot.id);
    const now = Date.now();
    assert.deepEqual([m.summary, m.items, m.blockChars, m.version], ["", [], 0, 5]);
    assert.ok(typeof m.watermarkAt === "number" && t0 <= m.watermarkAt && m.watermarkAt <= now, JSON.stringify({ t0, watermarkAt: m.watermarkAt, now }));
    assert.deepEqual(await takeEvents(), one(bot.id));

    await forget(bot.id);
    const m2 = await memory(bot.id);
    assert.deepEqual([m2.version, m2.summary, m2.items], [6, "", []]);
    assert.deepEqual(await takeEvents(), one(bot.id));

    const results: string[] = [];
    for (let i = 1; i <= 60; i++) results.push(await err(add(bot.id, "fact", `New ${i}`)));
    assert.deepEqual(results.filter((r) => r !== "RESOLVED"), []);
    assert.equal((await memory(bot.id)).items.length, 60);
  });

  test("TC-003-11: a fact's text must be 1–300 characters after clean-up (add and edit)", async (t) => {
    type Row = [string, (botId: string, seedId: string) => Promise<unknown>, string, ((text: string) => boolean)?];
    const rows: Row[] = [
      ["add ''", (id) => add(id, "fact", ""), MSG_LENGTH],
      ["add whitespace only", (id) => add(id, "fact", "   \n  "), MSG_LENGTH],
      ["add 'a'", (id) => add(id, "fact", "a"), "RESOLVED", (text) => text === "a"],
      ["add 300 chars", (id) => add(id, "fact", s(300)), "RESOLVED", (text) => text.length === 300],
      ["add 301 chars", (id) => add(id, "fact", s(301)), MSG_LENGTH],
      ["add 300 chars padded with spaces", (id) => add(id, "fact", `  ${s(300)}  `), "RESOLVED", (text) => text === s(300)],
      ["add 300 emoji", (id) => add(id, "fact", s(300, "😀")), "RESOLVED", (text) => [...text].length === 300 && text === s(300, "😀")],
      ["edit to 301 chars", (id, seed) => update(id, seed, { text: s(301) }), MSG_LENGTH],
      ["edit to whitespace only", (id, seed) => update(id, seed, { text: "  " }), MSG_LENGTH],
    ];
    for (const [i, [label, call, expected, textOk]] of rows.entries()) {
      await t.test(`row ${i + 1}: ${label}`, async () => {
        const bot = await freshBot();
        const seed = await add(bot.id, "fact", "Seed");
        const start = await setupEnd(bot.id);
        assert.equal(start.version, 1);

        assert.equal(await err(call(bot.id, seed.id)), expected);
        const m = await memory(bot.id);
        if (textOk) {
          const added = m.items.find((item) => item.id !== seed.id);
          assert.ok(added && textOk(added.text), `stored text: ${added?.text.slice(0, 20)}… (${added?.text.length})`);
          assert.deepEqual([m.items.length, m.version], [2, 2]);
          assert.deepEqual(await takeEvents(), one(bot.id));
        } else {
          assert.deepEqual(m, start);
          assert.equal(m.items[0].text, "Seed");
          assert.deepEqual(await takeEvents(), []);
        }
      });
    }
  });

  test("TC-003-12: a bot keeps at most 60 active facts; deleted facts don't count", async () => {
    const bot = await freshBot();
    const factIds: string[] = [];
    for (let i = 1; i <= 59; i++) factIds.push((await add(bot.id, "fact", `Fact ${i}`)).id);
    const start = await setupEnd(bot.id);
    assert.deepEqual([start.items.length, start.version], [59, 59]);

    assert.equal(await err(add(bot.id, "fact", "Fact 60")), "RESOLVED");
    const full = await memory(bot.id);
    assert.deepEqual([full.items.length, full.version], [60, 60]);
    assert.deepEqual(await takeEvents(), one(bot.id));

    assert.equal(await err(add(bot.id, "fact", "Fact 61")), `${bot.name} remembers 60 things at most. Remove or merge some first.`);
    assert.deepEqual(await memory(bot.id), full);
    assert.deepEqual(await takeEvents(), []);

    assert.equal(await err(remove(bot.id, factIds[0])), "RESOLVED");
    assert.equal(await err(add(bot.id, "fact", "Fact 61")), "RESOLVED");
    const texts = (await memory(bot.id)).items.map((item) => item.text);
    assert.deepEqual([texts.length, texts.includes("Fact 61"), texts.includes("Fact 1")], [60, true, false]);
  });

  test("TC-003-13: at most 20 pinned facts, via add and via edit; unpinning frees a slot", async () => {
    const bot = await freshBot();
    const pins: string[] = [];
    for (let i = 1; i <= 19; i++) pins.push((await add(bot.id, "fact", `Pin ${i}`, true)).id);
    const free = await add(bot.id, "fact", "Free");
    const start = await setupEnd(bot.id);
    assert.deepEqual([start.items.filter((item) => item.pinned).length, start.items.length], [19, 20]);

    const pin20 = await add(bot.id, "fact", "Pin 20", true);
    assert.equal(pin20.pinned, true);
    const full = await memory(bot.id);
    assert.equal(full.items.filter((item) => item.pinned).length, 20);
    assert.deepEqual(await takeEvents(), one(bot.id));

    assert.equal(await err(add(bot.id, "fact", "Pin 21", true)), MSG_PINS);
    assert.equal(await err(update(bot.id, free.id, { pinned: true })), MSG_PINS);
    const after = await memory(bot.id);
    assert.deepEqual(after, full);
    assert.equal(after.items.some((item) => item.text === "Pin 21"), false);
    assert.equal(after.items.find((item) => item.id === free.id)?.pinned, false);
    assert.deepEqual(await takeEvents(), []);

    assert.equal(await err(update(bot.id, pins[0], { pinned: false })), "RESOLVED");
    assert.equal(await err(update(bot.id, free.id, { pinned: true })), "RESOLVED");
    const m = await memory(bot.id);
    assert.equal(m.items.filter((item) => item.pinned).length, 20);
    assert.equal(m.items.find((item) => item.id === free.id)?.pinned, true);
  });

  test("TC-003-14: the summary can be 0–2,400 characters", async (t) => {
    const rows: [string, string, string, ((m: Memory) => boolean)?][] = [
      ["2,400 chars", s(2400), "RESOLVED", (m) => m.summary.length === 2400],
      ["2,401 chars", s(2401), MSG_SUMMARY],
      ["1,200 + line break + 1,200", `${s(1200)}\n${s(1200)}`, MSG_SUMMARY],
      ['""', "", "RESOLVED", (m) => m.summary === ""],
    ];
    for (const [i, [label, summary, expected, summaryOk]] of rows.entries()) {
      await t.test(`row ${i + 1}: ${label}`, async () => {
        const bot = await freshBot();
        await setSummary(bot.id, "Old summary");
        const start = await setupEnd(bot.id);
        assert.equal(start.version, 1);

        assert.equal(await err(setSummary(bot.id, summary)), expected);
        const m = await memory(bot.id);
        if (summaryOk) {
          assert.ok(summaryOk(m), `summary length ${m.summary.length}`);
          assert.equal(m.version, 2);
          assert.deepEqual(await takeEvents(), one(bot.id));
        } else {
          assert.deepEqual(m, start);
          assert.equal(m.summary, "Old summary");
          assert.deepEqual(await takeEvents(), []);
        }
      });
    }
  });

  test("TC-003-17: a stale expectedVersion is refused with MEMORY_CHANGED and nothing is written", async (t) => {
    type Row = [string, (botId: string, itemId: string, v: number) => Promise<unknown>, string, (m: Memory) => boolean];
    const rows: Row[] = [
      ["summary, stale v", (id, _a, v) => setSummary(id, "x", v), MSG_CHANGED, (m) => m.summary === "Changed elsewhere"],
      ["fact text, stale v", (id, a, v) => update(id, a, { text: "Edited" }, v), MSG_CHANGED, (m) => m.items[0].text === "Fact A"],
      ["summary, version 2", (id) => setSummary(id, "x", 2), "RESOLVED", (m) => m.summary === "x"],
      ["fact text, version 2", (id, a) => update(id, a, { text: "Edited" }, 2), "RESOLVED", (m) => m.items[0].text === "Edited"],
    ];
    for (const [i, [label, call, expected, contentOk]] of rows.entries()) {
      await t.test(`row ${i + 1}: ${label}`, async () => {
        const bot = await freshBot();
        const a = await add(bot.id, "fact", "Fact A");
        const v = (await memory(bot.id)).version;
        assert.equal(v, 1);
        await setSummary(bot.id, "Changed elsewhere");
        const start = await setupEnd(bot.id);
        assert.equal(start.version, 2);

        assert.equal(await err(call(bot.id, a.id, v)), expected);
        const m = await memory(bot.id);
        assert.ok(contentOk(m), JSON.stringify({ summary: m.summary, text: m.items[0].text }));
        if (expected === "RESOLVED") {
          assert.equal(m.version, 3);
          assert.deepEqual(await takeEvents(), one(bot.id));
        } else {
          assert.deepEqual(m, start);
          assert.deepEqual(await takeEvents(), []);
        }
      });
    }
  });

  test("TC-003-18: secrets are stored as [redacted]; ordinary text is untouched", async (t) => {
    const key = "Key:\n-----BEGIN PRIVATE KEY-----\nMIIEabc\n-----END PRIVATE KEY-----\nThanks";
    const fact = (text: string) => (id: string) => add(id, "fact", text);
    type Row = [string, (botId: string, seedId: string) => Promise<unknown>, string, string[]];
    const rows: Row[] = [
      ["sk- key", fact("My key is sk-abcdefghijklmnop1234"), "My key is [redacted]", ["sk-abcdefghijklmnop1234"]],
      ["AWS id", fact("AWS id AKIAABCDEFGHIJKLMNOP here"), "AWS id [redacted] here", ["AKIAABCDEFGHIJKLMNOP"]],
      ["GitHub token", fact("token ghp_abcdefghijklmnopqrstuvwxyz0123 ok"), "token [redacted] ok", ["ghp_abcdefghijklmnopqrstuvwxyz0123"]],
      ["password:", fact("My password: hunter2!"), "My password: [redacted]", ["hunter2"]],
      ["API_KEY=", fact("Set API_KEY=abc123 then run"), "Set API_KEY=[redacted]", ["abc123", "then run"]],
      ["sk-learn", fact("Use sk-learn for the model"), "Use sk-learn for the model", []],
      ["password reset flow", fact("Fix the password reset flow"), "Fix the password reset flow", []],
      ["edit to pwd=", (id, seed) => update(id, seed, { text: "pwd=Secret123 is old" }), "pwd=[redacted]", ["Secret123", "is old"]],
      ["summary with a private key", (id) => setSummary(id, key), "SUMMARY", ["BEGIN", "MIIEabc", "END PRIVATE KEY"]],
      // TASK-014: the whole labeled value is redacted, so 300 typed shrinks and is accepted…
      ["300 typed, shorter after redaction", fact(`password: a ${s(288)}`), "password: [redacted]", ["aaaa"]],
      // …and the refused case is one that is still over 300 after redaction (294 typed, 301 after).
      ["294 typed, over 300 after redaction", fact(`${s(280)} password: abc`), "REFUSED", []],
    ];
    for (const [i, [label, call, expected, secrets]] of rows.entries()) {
      await t.test(`row ${i + 1}: ${label}`, async () => {
        const bot = await freshBot();
        const seed = i === 7 ? await add(bot.id, "fact", "Seed") : null;
        const start = await setupEnd(bot.id);

        const outcome = await err(call(bot.id, seed?.id ?? ""));
        const m = await memory(bot.id);
        if (expected === "REFUSED") {
          assert.equal(`${s(280)} password: abc`.length, 294);
          assert.equal(`${s(280)} password: [redacted]`.length, 301);
          assert.equal(outcome, MSG_LENGTH);
          assert.deepEqual(m, start);
          assert.deepEqual(await takeEvents(), []);
          return;
        }
        assert.equal(outcome, "RESOLVED");
        if (i === 9) assert.equal(`password: a ${s(288)}`.length, 300);
        if (expected === "SUMMARY") {
          assert.ok(m.summary.startsWith("Key:") && m.summary.endsWith("Thanks") && m.summary.includes("[redacted]"), m.summary);
        } else {
          assert.equal(m.items[0].text, expected);
        }
        assert.deepEqual(await takeEvents(), one(bot.id));
        const snapshot = JSON.stringify(m);
        for (const secret of secrets) assert.equal(snapshot.includes(secret), false, `"${secret}" in ${snapshot}`);
      });
    }
  });

  test("TC-003-19: blockChars never passes 6,000 even with a full memory", async () => {
    const bot = await freshBot();
    assert.equal((await setupEnd(bot.id)).blockChars, 0);
    const results = [await err(setSummary(bot.id, s(2400, "s")))];
    for (let i = 1; i <= 60; i++) results.push(await err(add(bot.id, "fact", String(i).padEnd(300, "x"), i <= 20)));
    assert.deepEqual(results.filter((r) => r !== "RESOLVED"), []);
    const m = await memory(bot.id);
    assert.deepEqual([m.summary.length, m.items.length, m.items.filter((item) => item.pinned).length], [2400, 60, 20]);
    assert.ok(m.blockChars > 2400 && m.blockChars <= 6000, `blockChars ${m.blockChars}`);
    await forget(bot.id);
    assert.equal((await memory(bot.id)).blockChars, 0);
  });

  test("TC-003-21: deleting a bot deletes its memory; another bot's memory is untouched", async () => {
    const bot = await freshBot();
    const bot2 = await freshBot();
    await add(bot.id, "fact", "Doomed fact");
    await setSummary(bot.id, "Doomed");
    await add(bot2.id, "fact", "Survivor fact");
    const id = bot.id;

    await invoke("delete_bot", { botId: id });
    assert.equal(await err(memory(id)), `unknown bot ${id}`);
    assert.deepEqual(
      (await memory(bot2.id)).items.map((item) => item.text),
      ["Survivor fact"],
    );
  });

  test("TC-003-22: exported agent and team files contain no memory; an imported bot starts empty", async (t) => {
    const MARK = "ZQXMARK7";
    const FORBIDDEN = ["summary", "items", "watermarkAt", "blockChars", "revisions"];
    const checkFile = (path: string) => {
      const text = readFileSync(path, "utf8");
      assert.equal(text.includes(MARK), false, `${MARK} in the file`);
      const keys = keysOf(JSON.parse(text));
      for (const key of FORBIDDEN) assert.equal(keys.has(key), false, `key "${key}" in the file`);
      return JSON.parse(text);
    };
    const checkImport = async (path: string, count: number) => {
      const preview = await invoke<{ file: unknown }>("read_import", { path });
      const result = await invoke<{ botIds: string[] }>("import_kbot", { file: preview.file });
      assert.equal(result.botIds.length, count);
      const all = await invoke<Bot[]>("list_bots");
      for (const botId of result.botIds) {
        const m = await memory(botId);
        assert.deepEqual({ summary: m.summary, items: m.items, version: m.version }, { summary: "", items: [], version: 0 });
        assert.equal(all.find((b) => b.id === botId)?.config.memory, true);
      }
    };

    await t.test("row 1: agent (bot)", async () => {
      const bot = await freshBot();
      await add(bot.id, "fact", `${MARK} fact`, true);
      await setSummary(bot.id, `${MARK} summary`);
      const path = join(dataDir, "tc22.kbot-agent.json");
      await invoke("export_bot", { botId: bot.id, path });
      const file = checkFile(path);
      assert.equal(file.agent.config.memory, true);
      await checkImport(path, 1);
    });

    await t.test("row 2: team", async () => {
      const team = await invoke<{ id: string; leadId: string }>("create_team", {
        team: {
          name: "Memory Team",
          purpose: "Checks exports",
          color: "#7C3AED",
          leadName: "QA Lead",
          leadImage: "bot01",
          instructions: "",
          mode: "auto",
          members: [{ key: "m", botId: null, name: "Triager", image: "bot02", role: "Triages" }],
        },
      });
      const [member] = query("SELECT id FROM bots WHERE team_id = ? AND id != ?", team.id, team.leadId);
      assert.ok(member);
      await add(team.leadId, "fact", `${MARK} fact`, true);
      await setSummary(team.leadId, `${MARK} summary`);
      await add(String(member.id), "fact", `${MARK} member`);
      const path = join(dataDir, "tc22.kbot-team.json");
      await invoke("export_team", { teamId: team.id, path });
      const file = checkFile(path);
      assert.equal(file.team.lead.config.memory, true);
      assert.equal(file.team.members.length, 1);
      for (const m of file.team.members) assert.equal(m.agent.config.memory, true);
      await checkImport(path, 2);
    });
  });
});
