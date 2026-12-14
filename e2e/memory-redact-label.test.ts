// Redact the whole labeled secret (TASK-014): a `password` / `pwd` /
// `passwd` / `api key` / `mật khẩu` label hides its value to the end of the
// line, on the Rust path.
//
// The P1 cases of e2e-cases.md are automated here, on the desktop app:
// - TC-014-01, 03, 08, 15 are browser-mock cases; their desktop twins type
//   `/remember` into the real composer, so the Rust path, the chat note and
//   Edit › Memory are checked together.
// - TC-014-02, 04, 07, 10, 11 add facts (or set the summary) through the Tauri
//   commands, one fresh bot per Examples row, and also read the raw rows in
//   kbot.db. TC-014-06 and 09 (P2) ride along, as they cost one row each.
// - TC-014-17 is the existing e2e/memory*.test.ts suites, with TC-003-18 rows
//   5, 8, 10 and 10b updated in memory-cases.test.ts.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, waitForText } from "./app.ts";

const MSG_LENGTH = "A memory can be 1–300 characters.";
const NAME = "Redact Bot";
const composer = `textarea[placeholder="Message ${NAME}"]`;
const log = '//*[@role="log"][@aria-label="Messages"]';
const dialog = '//*[@role="dialog"]';
const panel = '//*[@role="tabpanel"][@aria-label="Memory"]';
const memoryTab = `${dialog}//button[@role="tab"][contains(., "Memory")]`;

interface Memory {
  summary: string;
  items: { text: string }[];
}

let dataDir: string;
let session: Awaited<ReturnType<typeof launch>>;
let browser: Browser;
let uiBot: string;

const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/**
 * Calls a Tauri command from the window; rejects with its exact error text.
 * The error comes back as `failed`, not `error`: WebDriver retries a result
 * with an `error` key.
 */
async function invoke<T>(cmd: string, args: object = {}): Promise<T> {
  const out = (await browser
    .execute(
      (cmd: string, args: object) =>
        (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__
          .invoke(cmd, args)
          .then((value) => ({ value }))
          .catch((e) => ({ failed: String(e) })),
      cmd,
      args,
    )
    .catch((e) => {
      throw unwrap(e);
    })) as { value?: T; failed?: string };
  if (out.failed !== undefined) throw new Error(out.failed);
  return out.value as T;
}

const query = (sql: string, ...params: string[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number | null>[];
  } finally {
    db.close();
  }
};
const memory = (botId: string) => invoke<Memory>("bot_memory", { botId });
const texts = async (botId: string) => (await memory(botId)).items.map((i) => i.text);
const dbTexts = (botId: string) => query("SELECT text FROM bot_memory_items WHERE bot_id = ?", botId).map((r) => String(r.text));
const notes = (botId: string) =>
  query("SELECT body FROM messages WHERE bot_id = ? ORDER BY created_at", botId)
    .map((r) => JSON.parse(String(r.body)) as { type: string; text?: string })
    .filter((m) => m.type === "system")
    .map((m) => m.text);
const redactions = (text: string) => (text.match(/\[redacted\]/g) ?? []).length;

let bots = 0;
async function freshBot() {
  const made = await invoke<{ id: string }>("create_bot", { name: `Scout ${++bots}`, image: "bot01" });
  await invoke("skip_setup", { botId: made.id });
  return made.id;
}

/** Sets the composer's text the way typing does (React's `input` event). */
async function fill(value: string) {
  await browser.execute(
    (el: HTMLTextAreaElement, value: string) => {
      el.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    await browser.$(composer),
    value,
  );
}

/** Presses Send (the button, so a "/" menu pick doesn't apply). */
async function pressSend() {
  await browser.keys("Escape"); // hides the "/" menu if it opened
  await browser.$('button[aria-label="Send"]').click();
}

/** The fact rows Edit › Memory lists for the UI bot. */
async function memoryTabRows() {
  await contextMenu(browser, NAME, "Edit");
  await browser.$(memoryTab).click();
  await browser.$(panel).waitForDisplayed();
  await browser.$(`${panel}//*[contains(text(), "of 2,000 tokens")]`).waitForDisplayed();
  const rows = (await browser.execute(
    (xpath: string) => {
      const out: string[] = [];
      const it = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < it.snapshotLength; i++) out.push((it.snapshotItem(i) as HTMLElement).getAttribute("aria-label") ?? "");
      return out;
    },
    `${panel}//li[@aria-label]`,
  )) as string[];
  await browser.$(`${dialog}//button[normalize-space()="Cancel"]`).click();
  await browser.$(dialog).waitForExist({ reverse: true });
  return rows;
}

/** The UI bot starts each `/remember` case with an empty memory and no notes to confuse. */
async function emptyUiMemory() {
  await invoke("forget_memory", { botId: uiBot });
  assert.deepEqual(await texts(uiBot), [], "memory is empty before the case");
  await browser.$(composer).waitForEnabled();
}

/** `/remember` typed in the composer must give note `Remembered: stored` and exactly [stored]. */
async function rememberCase(stored: string, gone: string[]) {
  const note = `Remembered: ${stored}`;
  await browser.$(`${log}//*[normalize-space(text())=${JSON.stringify(note)}]`).waitForDisplayed();
  assert.equal(notes(uiBot).at(-1), note, "the stored chat note");
  assert.equal(await browser.$(composer).getValue(), "", "the composer clears");
  assert.deepEqual(await texts(uiBot), [stored]);
  assert.deepEqual(dbTexts(uiBot), [stored], "kbot.db row");
  assert.deepEqual(await memoryTabRows(), [stored], "Edit › Memory lists exactly the fact");
  // Texts only: ids are UUIDs, whose hex can hold "abc" or "def".
  const m = await memory(uiBot);
  const all = JSON.stringify([m.summary, m.items.map((i) => i.text), dbTexts(uiBot), notes(uiBot)]);
  for (const g of gone) assert.equal(all.includes(g), false, `"${g}" is not in memory, kbot.db or the notes`);
}

/** Adds `input` on a fresh bot; the stored list is exactly [stored], and holds none of `gone`. */
async function factRow(input: string, stored: string, gone: string[] = [], count?: number) {
  const bot = await freshBot();
  assert.deepEqual(await texts(bot), []);
  const item = await invoke<{ text: string }>("add_memory_item", { botId: bot, kind: "fact", text: input, pinned: false });
  assert.equal(item.text, stored, "the returned item");
  const m = await memory(bot);
  assert.deepEqual(
    m.items.map((i) => i.text),
    [stored],
  );
  assert.deepEqual(dbTexts(bot), [stored], "kbot.db row");
  const all = JSON.stringify([m.summary, m.items.map((i) => i.text), dbTexts(bot)]); // not ids: UUID hex can hold "abc"
  for (const g of gone) assert.equal(all.includes(g), false, `"${g}" is not in memory or kbot.db`);
  if (count !== undefined) assert.equal(redactions(stored), count, "number of [redacted]");
}

type Row = [input: string, stored: string, gone?: string[], count?: number];
const rows = (title: string, list: Row[]) =>
  test(title, async (t) => {
    for (const [i, [input, stored, gone, count]] of list.entries())
      await t.test(`row ${i + 1}: ${JSON.stringify(input)} → ${JSON.stringify(stored)}`, () => factRow(input, stored, gone, count));
  });

describe("redact the whole labeled secret (TASK-014 P1, desktop)", () => {
  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
    session = await launch(dataDir);
    browser = session.browser;
    try {
      await createBot(browser, NAME);
      await waitForText(browser, `Hi, I'm ${NAME}!`);
      await browser.$(button("Skip setup")).click();
      uiBot = String(query("SELECT id FROM bots")[0].id);
    } catch (e) {
      // `after` closes it too, but a failed launch must not leave the app on port 4455.
      await session.close();
      throw e;
    }
  });
  after(async () => {
    await session?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // `/remember` through the composer (desktop twins of the browser-mock P1s)

  test("TC-014-01: /remember keeps none of a multi-word password", async () => {
    await emptyUiMemory();
    await browser.$(composer).setValue("/remember wifi password: correct horse battery");
    await pressSend();
    await rememberCase("wifi password: [redacted]", ["correct", "horse", "battery"]);
  });

  test("TC-014-03: /remember keeps a pwd path", async () => {
    await emptyUiMemory();
    await browser.$(composer).setValue("/remember pwd: /home/x");
    await pressSend();
    await rememberCase("pwd: /home/x", []);
  });

  test("TC-014-08: a two-line /remember redacts the labeled line and keeps the next one", async () => {
    await emptyUiMemory();
    await browser.$(composer).setValue("/remember wifi password: abc def");
    await browser.keys("Escape");
    await browser.keys(["Shift", "Enter"]); // a line break, not a send
    await browser.$(composer).addValue("router in the hall");
    assert.equal(await browser.$(composer).getValue(), "/remember wifi password: abc def\nrouter in the hall", "one message of two lines");
    await pressSend();
    await rememberCase("wifi password: [redacted] router in the hall", ["abc", "def"]);
  });

  test("TC-014-15: /remember of a fact still over 300 after redaction is refused", async () => {
    await emptyUiMemory();
    const typed = `${"s".repeat(280)} password: abc`;
    assert.equal(typed.length, 294);
    assert.equal(`${"s".repeat(280)} password: [redacted]`.length, 301);
    const before = notes(uiBot).length;
    await fill(`/remember ${typed}`);
    await pressSend();
    await waitForText(browser, MSG_LENGTH);
    assert.equal(await browser.$(composer).getValue(), `/remember ${typed}`, "the text is kept");
    assert.equal(notes(uiBot).length, before, "no new chat note");
    assert.ok(!((await browser.$(log).getText()) as string).includes("Remembered: s"), "no Remembered: note on screen");
    assert.deepEqual(await texts(uiBot), []);
    assert.deepEqual(dbTexts(uiBot), []);
    assert.deepEqual(await memoryTabRows(), [], "Edit › Memory stays empty");
  });

  // Facts and the summary through the Tauri commands, one fresh bot per row

  rows("TC-014-02: a multi-word password is stored redacted", [
    ["password: correct horse battery", "password: [redacted]", ["correct", "horse", "battery"]],
    ["wifi password: correct horse battery", "wifi password: [redacted]", ["correct", "horse", "battery"]],
  ]);

  rows("TC-014-04: pwd is a label only when its value is not a path", [
    ["pwd = ~/code", "pwd = ~/code"],
    ["PWD=/Users/a/proj", "PWD=/Users/a/proj"],
    ["pwd: s3cret phrase", "pwd: [redacted]", ["s3cret", "phrase"]],
    ["pwd: /home/x password: hunter2 x", "pwd: /home/x password: [redacted]", ["hunter2"]],
  ]);

  rows("TC-014-06 (P2): mật khẩu in upper case, and only at a word start", [
    ["MẬT KHẨU=abc def", "MẬT KHẨU=[redacted]", ["abc", "def"]],
    ["xmật khẩu: abc", "xmật khẩu: abc"],
  ]);

  rows("TC-014-07: passwd and api key values are redacted to end of line, once per line", [
    ["PASSWD=abc def", "PASSWD=[redacted]", ["abc", "def"], 1],
    ["api key: k1 k2", "api key: [redacted]", ["k1", "k2"], 1],
    ["API_KEY=abc123 then run", "API_KEY=[redacted]", ["abc123", "then run"], 1],
    ["api key: k1 api_key=k2", "api key: [redacted]", ["k1", "k2"], 1],
  ]);

  test("TC-014-09 (P2): a value on the next line is still redacted", () =>
    factRow("my password:\nhunter2", "my password: [redacted]", ["hunter2"]));

  test("TC-014-10: a summary redacts only the labeled line and keeps line breaks", async () => {
    const bot = await freshBot();
    await invoke("set_memory_summary", { botId: bot, summary: "Plan:\npassword: a b c\nShip Friday", expectedVersion: null });
    const { summary } = await memory(bot);
    assert.deepEqual(summary.split("\n"), ["Plan:", "password: [redacted]", "Ship Friday"]);
    assert.equal(summary, "Plan:\npassword: [redacted]\nShip Friday");
  });

  rows("TC-014-11: ordinary text and key formats are unchanged", [
    ["the password reset flow", "the password reset flow", [], 0],
    ["Use sk-learn for the model", "Use sk-learn for the model", [], 0],
    ["password:", "password:", [], 0],
    ["mypassword: x", "mypassword: x", [], 0],
    ["token sk-abcdefghijklmnop1234 then password: a b", "token [redacted] then password: [redacted]", ["sk-abcdefghijklmnop1234"], 2],
    ["password: x sk-abcdefghijklmnop1234", "password: [redacted]", ["sk-abcdefghijklmnop1234"], 1],
  ]);
});
