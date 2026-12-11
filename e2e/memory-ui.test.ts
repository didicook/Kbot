// Memory you can see and edit (TASK-006): Edit › Memory, `/remember`,
// `/memory`, Undo, and Clear History keeping (or forgetting) memory. The
// summarizer is fake-claude's memory branch, driven by the FAKE_CLAUDE_MEMORY
// file ({mode, delayMs, holdFile, ops}); every CLI call is logged to
// FAKE_CLAUDE_PROMPTS. Automatic updates are off (KBOT_MEMORY_AUTO=0).
//
// The P1 cases in e2e-cases.md are automated in memory-ui-cases.test.ts; this
// file keeps only what those don't prove (review r1 m8).
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

const MARKER = "You keep the long-term memory of a bot in Kbot.";
const FORM1 = "The user changed what you remember. Where this differs from what you were told before, this is right.";
const MEMORY_CHANGED = "Memory changed while you were editing. Your edit was not saved.";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const query = (sql: string, ...params: (string | number)[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number | null>[];
  } finally {
    db.close();
  }
};

const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/**
 * Calls a Tauri command from the window; rejects with its exact error text.
 * The error comes back as `failed`, not `error`: WebDriver retries a result
 * with an `error` key.
 */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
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

interface Run {
  args: string[];
  prompt: string;
}

interface MemoryItem {
  id: string;
  kind: string;
  text: string;
  source: "auto" | "user";
  pinned: boolean;
}

interface Memory {
  summary: string;
  version: number;
  items: MemoryItem[];
  error: string | null;
  canUndo: boolean;
}

const lines = <T>(file: string): T[] => {
  try {
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as T);
  } catch {
    return [];
  }
};
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const isSummarizer = (r: Run) => (at(r.args, "--system-prompt") ?? "").startsWith(MARKER);

// Selectors
const dialog = '//*[@role="dialog"]';
const panel = '//*[@role="tabpanel"][@aria-label="Memory"]';
const memoryTab = `${dialog}//button[@role="tab"][contains(., "Memory")]`;
const row = (text: string) => `${panel}//li[@aria-label=${JSON.stringify(text)}]`;
const inGroup = (group: string, text: string) => `${panel}//ul[@aria-label="${group}"]/li[@aria-label=${JSON.stringify(text)}]`;
const panelButton = (label: string) => `${panel}//button[normalize-space()="${label}"]`;
const log = '//*[@role="log"][@aria-label="Messages"]';

/** One app with a bot that skipped setup (memory on), and helpers around it. */
async function start(name: string, env: Record<string, string> = {}) {
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const memoryFile = join(dataDir, "fake-memory.json");
  const session = await launch(dataDir, { FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_MEMORY: memoryFile, ...env });
  const { browser } = session;
  let botId: string;
  try {
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    botId = String(query("SELECT id FROM bots")[0].id);
  } catch (e) {
    // The caller's finally never runs: close here, or the next launch()
    // attaches to this app on port 4455 (review r1 m5).
    await session.close();
    throw e;
  }
  const composer = `textarea[placeholder="Message ${name}"]`;
  const app = {
    session,
    browser,
    botId,
    composer,
    summarizer: () => lines<Run>(prompts).filter(isSummarizer),
    chats: () => lines<Run>(prompts).filter((r) => !r.args.includes("--json-schema")),
    fake: (conf: object) => writeFileSync(memoryFile, JSON.stringify(conf)),
    memory: () => invoke<Memory>(browser, "bot_memory", { botId }),
    chatText: async () => (await browser.$(log).getText()) as string,
    async turn(text: string) {
      await send(browser, name, text);
      await waitForText(browser, `Fake reply to: ${text}`);
      await waitForRunEnd(browser);
    },
    /** Types into the composer and presses Send (the button, so "/" menu picks don't apply). */
    async type(text: string) {
      await browser.$(composer).setValue(text);
      await browser.keys("Escape"); // hides the "/" menu if it opened
      await browser.$('button[aria-label="Send"]').click();
    },
    /** Bot menu › Edit › Memory. */
    async openMemory() {
      await contextMenu(browser, name, "Edit");
      await browser.$(memoryTab).click();
      await browser.$(panel).waitForDisplayed();
      // The memory is loaded once the meter shows.
      await browser.$(`${panel}//*[contains(text(), "of 2,000 tokens")]`).waitForDisplayed();
    },
    async closeDialog() {
      await browser.$(`${dialog}//button[normalize-space()="Cancel"]`).click();
      await browser.$(dialog).waitForExist({ reverse: true });
    },
  };
  return app;
}

/** Sets a select's value the way a user's pick does (React listens to `change`). */
async function pick(browser: Browser, selector: string, value: string) {
  await browser.execute(
    (el: HTMLSelectElement, value: string) => {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    await browser.$(selector),
    value,
  );
}

const panelText = async (browser: Browser) => (await browser.$(panel).getText()) as string;

/**
 * Focuses a field and sets its text the way typing does (React's `input`
 * event), without WebDriver's clear, which blurs the field and would save
 * an empty value first.
 */
async function fill(browser: Browser, selector: string, value: string) {
  await browser.execute(
    (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    await browser.$(selector),
    value,
  );
}

test("/remember adds a `you` fact with a note, the live session hears about it, and errors keep the text", async () => {
  const name = "Remember Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await app.turn("hi");
    const s = at(app.chats().at(-1)!.args, "--session-id");

    // AC-1
    const fact = "My manager is Lan, report every Friday";
    await app.type(`/remember ${fact}`);
    await browser.$(`${log}//*[contains(text(), "Remembered: ${fact}")]`).waitForDisplayed();
    assert.equal(await browser.$(app.composer).getValue(), "", "the composer clears");
    assert.deepEqual(
      query("SELECT kind, source, pinned, text FROM bot_memory_items WHERE bot_id = ?", app.botId),
      [{ kind: "fact", source: "user", pinned: 0, text: fact }],
    );
    const note = query("SELECT body FROM messages WHERE bot_id = ? ORDER BY created_at", app.botId)
      .map((r) => JSON.parse(String(r.body)))
      .at(-1);
    assert.deepEqual(note, { type: "system", text: `Remembered: ${fact}` });

    await app.openMemory();
    await browser.$(inGroup("Facts", fact)).waitForDisplayed();
    assert.equal(await browser.$(`${row(fact)}//span[normalize-space()="you"]`).isDisplayed(), true, "tag you");
    await app.closeDialog();

    // AC-13: the next reply in the open chat gets it (TASK-004 Form 1), once.
    await app.turn("next");
    const next = app.chats().at(-1)!;
    assert.equal(at(next.args, "--resume"), s, "the same session");
    assert.ok(next.prompt.startsWith(`<memory_update>\n${FORM1}\nAdded:\n- (fact) ${fact}\n</memory_update>\n\n`), next.prompt);
    await app.turn("again");
    assert.ok(!app.chats().at(-1)!.prompt.includes("<memory_update>"), "sent once");

    // AC-4: an error keeps the text and shows on the error line. (The empty
    // `/remember` hint is TC-006-03 in memory-ui-cases.test.ts.)
    const long = "x".repeat(301);
    await app.type(`/remember ${long}`);
    await waitForText(browser, "A memory can be 1–300 characters.");
    assert.equal(await browser.$(app.composer).getValue(), `/remember ${long}`, "the text is kept");
    assert.equal((await app.memory()).items.length, 1, "nothing added");
    assert.ok(!/Remembered: x/.test(await app.chatText()));
  } finally {
    await app.session.close();
  }
});

test("Edit › Memory smoke: a fact added in the tab is saved at once, and a too-long one is refused without closing the dialog", async () => {
  // The tab's edits, Undo and Forget are TC-006-15…19, 28 and 31 in
  // memory-ui-cases.test.ts.
  const name = "Tab Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await app.openMemory();
    assert.ok((await panelText(browser)).includes("Nothing remembered yet."));
    await fill(browser, "#memory-add", "Use Postgres for the reporting DB.");
    await pick(browser, `${panel}//select[@aria-label="Kind of the new memory"]`, "decision");
    await browser.$(panelButton("Add")).click();
    await browser.$(inGroup("Decisions", "Use Postgres for the reporting DB.")).waitForDisplayed();
    assert.equal(await browser.$("#memory-add").getValue(), "", "the field clears");
    // Too long: refused, text kept, and Enter doesn't submit the Edit dialog.
    await fill(browser, "#memory-add", "y".repeat(301));
    await browser.keys("Enter");
    await browser.$(`${panel}//*[normalize-space()="A memory can be 1–300 characters."]`).waitForDisplayed();
    assert.equal(await browser.$(dialog).isExisting(), true, "Enter didn't submit the dialog");
    assert.equal(await browser.$("#memory-add").getValue(), "y".repeat(301), "the text is kept");
    await app.closeDialog();
    assert.deepEqual(
      (await app.memory()).items.map((i) => [i.kind, i.text, i.source]),
      [["decision", "Use Postgres for the reporting DB.", "user"]],
      "saved at once; Cancel doesn't undo it",
    );
  } finally {
    await app.session.close();
  }
});

test("the switch is saved only with Save (Cancel discards it, unsaved dot); /remember refuses while it is off", async () => {
  // Read-only while off and learning the off period are TC-006-23 and 24 in
  // memory-ui-cases.test.ts.
  const name = "Switch Bot";
  const app = await start(name);
  const { browser } = app;
  const memorySwitch = `${panel}//button[@role="switch"]`;
  const saveDialog = async () => {
    await browser.$(`${dialog}//button[normalize-space()="Save"]`).click();
    await browser.$(dialog).waitForExist({ reverse: true });
  };
  try {
    await invoke(browser, "add_memory_item", { botId: app.botId, kind: "fact", text: "Kept while off", pinned: false });

    // Off + Cancel: still on.
    await app.openMemory();
    await browser.$(memorySwitch).click();
    assert.equal(await browser.$(memorySwitch).getAttribute("aria-checked"), "false");
    await browser.$(`${dialog}//*[normalize-space()="Unsaved changes"]`).waitForDisplayed();
    assert.ok(await browser.$(`${memoryTab}//span[@title="Unsaved changes"]`).isExisting(), "unsaved dot on Memory");
    await app.closeDialog();
    assert.equal(JSON.parse(String(query("SELECT config FROM bots")[0].config)).memory, true);

    // Off + Save.
    await app.openMemory();
    assert.equal(await browser.$(memorySwitch).getAttribute("aria-checked"), "true");
    await browser.$(memorySwitch).click();
    await saveDialog();
    assert.equal(JSON.parse(String(query("SELECT config FROM bots")[0].config)).memory, false);
    // /remember refuses while memory is off.
    await app.type("/remember Not now");
    await waitForText(browser, `${name} has memory turned off. Turn it on in Edit › Memory.`);
    await browser.$(app.composer).clearValue();
    assert.equal((await app.memory()).items.length, 1, "nothing added");
  } finally {
    await app.session.close();
  }
});

test("a fact removed in the background while it is being edited keeps the edit, then refuses it with Reload (review r1 M1)", async () => {
  const name = "Conflict Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await invoke(browser, "add_memory_item", { botId: app.botId, kind: "fact", text: "Old office is Hall A", pinned: false });
    const gone = await invoke<MemoryItem>(browser, "add_memory_item", { botId: app.botId, kind: "fact", text: "Team lead is An.", pinned: false });
    await invoke(browser, "add_memory_item", { botId: app.botId, kind: "fact", text: "Desk is 4B", pinned: false });
    await app.openMemory();
    await browser.$(`${panel}//button[@aria-label="Edit Team lead is An."]`).click();
    const editInput = `${panel}//input[@aria-label="Memory text"]`;
    await fill(browser, editInput, "Team lead is Binh.");

    // An automatic update (or another window) removes the fact being edited.
    await invoke(browser, "delete_memory_item", { botId: app.botId, itemId: gone.id });
    await browser.waitUntil(async () => (await panelText(browser)).includes("2 of 60 memories"), { timeoutMsg: "the tab didn't refresh" });
    assert.equal(await browser.$(editInput).isExisting(), true, "the row stays in edit mode");
    assert.equal(await browser.$(editInput).getValue(), "Team lead is Binh.", "the edit in progress is kept");
    assert.equal(
      (await browser.execute((el: Element) => document.activeElement === el, await browser.$(editInput))) as boolean,
      true,
      "the field keeps focus",
    );
    await browser.$(`${panel}//li[@aria-label="Editing Team lead is An."]`).waitForDisplayed();
    assert.ok(await browser.$(row("Old office is Hall A")).isDisplayed());
    assert.ok(await browser.$(row("Desk is 4B")).isDisplayed());

    // Saving it can't work: the conflict banner, nothing written.
    await browser.keys("Enter");
    const banner = `${panel}//*[@role="alert"][contains(., ${JSON.stringify(MEMORY_CHANGED)})]`;
    await browser.$(banner).waitForDisplayed();
    assert.deepEqual((await app.memory()).items.map((i) => i.text).sort(), ["Desk is 4B", "Old office is Hall A"], "not saved");
    assert.equal(await browser.$(editInput).getValue(), "Team lead is Binh.", "still shown until Reload");

    // Reload shows the current memory and closes the edit.
    await browser.$(panelButton("Reload")).click();
    await browser.$(banner).waitForExist({ reverse: true });
    assert.equal(await browser.$(editInput).isExisting(), false, "the edit is closed");
    assert.equal(await browser.$(row("Team lead is An.")).isExisting(), false, "the removed fact is gone");
    await app.closeDialog();
  } finally {
    await app.session.close();
  }
});

