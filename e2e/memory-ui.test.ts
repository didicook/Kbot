// Memory you can see and edit (TASK-006): Edit › Memory, `/remember`,
// `/memory`, Undo, and Clear History keeping (or forgetting) memory. The
// summarizer is fake-claude's memory branch, driven by the FAKE_CLAUDE_MEMORY
// file ({mode, delayMs, holdFile, ops}); every CLI call is logged to
// FAKE_CLAUDE_PROMPTS. Automatic updates are off (KBOT_MEMORY_AUTO=0) except
// in the switch case.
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Selectors
const dialog = '//*[@role="dialog"]';
const panel = '//*[@role="tabpanel"][@aria-label="Memory"]';
const memoryTab = `${dialog}//button[@role="tab"][contains(., "Memory")]`;
const row = (text: string) => `${panel}//li[@aria-label=${JSON.stringify(text)}]`;
const inGroup = (group: string, text: string) => `${panel}//ul[@aria-label="${group}"]/li[@aria-label=${JSON.stringify(text)}]`;
const panelButton = (label: string) => `${panel}//button[normalize-space()="${label}"]`;
const alert = '//*[@role="alertdialog"]';
const alertButton = (label: string) => `${alert}//button[normalize-space()="${label}"]`;
const log = '//*[@role="log"][@aria-label="Messages"]';

/** One app with a bot that skipped setup (memory on), and helpers around it. */
async function start(name: string, env: Record<string, string> = {}) {
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const memoryFile = join(dataDir, "fake-memory.json");
  const session = await launch(dataDir, { FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_MEMORY: memoryFile, ...env });
  const { browser } = session;
  await createBot(browser, name);
  await waitForText(browser, `Hi, I'm ${name}!`);
  await browser.$(button("Skip setup")).click();
  const botId = String(query("SELECT id FROM bots")[0].id);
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
    async clearHistory(opts: { forget?: boolean } = {}) {
      await contextMenu(browser, name, "Clear History");
      await waitForText(browser, `Delete all messages with ${name}?`);
      if (opts.forget) await browser.$(`${alert}//label[contains(., "Also forget what ${name} remembers")]//input`).click();
      await browser.$(alertButton("Clear History")).click();
    },
    async waitForMemory(ok: (m: Memory) => boolean, what: string) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const m = await invoke<Memory>(browser, "bot_memory", { botId });
        if (ok(m)) return m;
        if (Date.now() > deadline) throw new Error(`memory never got ${what}: ${JSON.stringify(m)}`);
        await sleep(200);
      }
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

/** `:disabled`, which also covers controls inside a disabled fieldset. */
const isDisabled = async (browser: Browser, selector: string) =>
  (await browser.execute((el: Element) => el.matches(":disabled"), await browser.$(selector))) as boolean;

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

    // AC-4: errors keep the text and show on the error line.
    // Picked from the menu (Enter on "/remember"): the command is typed for the
    // user to finish and the hint shows at once (TC-006-03 row 1).
    const hint = `//*[contains(text(), "Type what to remember after /remember")]`;
    assert.equal(await browser.$(hint).isExisting(), false, "no hint before the pick");
    await browser.$(app.composer).setValue("/remember");
    await browser.$('[role="listbox"][aria-label="Commands"]').waitForDisplayed();
    await browser.keys("Enter");
    await browser.$(hint).waitForDisplayed({ timeout: 10_000 });
    assert.equal(await browser.$(app.composer).getValue(), "/remember ");
    assert.equal((await app.memory()).items.length, 1, "nothing added by the pick");
    const long = "x".repeat(301);
    await app.type(`/remember ${long}`);
    await waitForText(browser, "A memory can be 1–300 characters.");
    assert.equal(await browser.$(hint).isExisting(), false, "the length error replaced the hint");
    assert.equal(await browser.$(app.composer).getValue(), `/remember ${long}`, "the text is kept");
    // Typed out and sent with nothing after it: the same hint.
    await app.type("/remember   ");
    await waitForText(browser, "Type what to remember after /remember");
    assert.equal(await browser.$(app.composer).getValue(), "/remember ");
    assert.equal((await app.memory()).items.length, 1, "nothing added");
    assert.ok(!/Remembered: x/.test(await app.chatText()));
  } finally {
    await app.session.close();
  }
});

test("Edit › Memory: add, edit, pin, delete, summary, Undo step by step, Forget everything", async () => {
  const name = "Tab Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    // An `auto` fact and a summary from the summarizer, through Update now.
    await app.turn("hello");
    app.fake({ mode: "ok", ops: { summary: "Seed summary", add: [{ kind: "fact", text: "Team lead is An.", importance: 2 }], update: [], remove: [] } });
    await app.openMemory();
    assert.ok((await panelText(browser)).includes("Nothing remembered yet."));
    assert.ok((await panelText(browser)).includes("~0 of 2,000 tokens · 0 of 60 memories"));
    assert.ok((await panelText(browser)).includes("Not updated yet"));
    await browser.$(panelButton("Update now")).click();
    await browser.$(`${panel}//*[@role="status"][normalize-space()="Memory updated."]`).waitForDisplayed();
    await browser.$(inGroup("Facts", "Team lead is An.")).waitForDisplayed();
    assert.ok(await browser.$(`${row("Team lead is An.")}//span[normalize-space()="auto"]`).isDisplayed());
    assert.equal(await browser.$("#memory-summary").getValue(), "Seed summary");
    assert.ok((await panelText(browser)).includes("1 of 60 memories"));
    assert.ok((await panelText(browser)).includes("Last updated just now"));

    // Add (kind Decision).
    await fill(browser, "#memory-add", "Use Postgres for the reporting DB.");
    await pick(browser, `${panel}//select[@aria-label="Kind of the new memory"]`, "decision");
    await browser.$(panelButton("Add")).click();
    await browser.$(inGroup("Decisions", "Use Postgres for the reporting DB.")).waitForDisplayed();
    assert.equal(await browser.$("#memory-add").getValue(), "", "the field clears");
    // Empty / too long: refused, text kept.
    await fill(browser, "#memory-add", "y".repeat(301));
    await browser.keys("Enter");
    await browser.$(`${panel}//*[normalize-space()="A memory can be 1–300 characters."]`).waitForDisplayed();
    assert.equal(await browser.$(dialog).isExisting(), true, "Enter didn't submit the dialog");
    await fill(browser, "#memory-add", "");

    // Edit the auto fact's text: it becomes a `you` fact.
    await browser.$(`${panel}//button[@aria-label="Edit Team lead is An."]`).click();
    const editInput = `${panel}//input[@aria-label="Memory text"]`;
    await fill(browser, editInput, "");
    await browser.keys("Enter");
    await browser.$(`${panel}//li//*[normalize-space()="A memory can be 1–300 characters."]`).waitForDisplayed();
    assert.ok(await browser.$(editInput).isExisting(), "still editing");
    await fill(browser, editInput, "Team lead is Binh.");
    await browser.keys("Enter");
    await browser.$(row("Team lead is Binh.")).waitForDisplayed();
    assert.ok(await browser.$(`${row("Team lead is Binh.")}//span[normalize-space()="you"]`).isDisplayed(), "now `you`");

    // Pin.
    await browser.$(`${panel}//button[@aria-label="Pin Team lead is Binh."]`).click();
    await browser.$(`${panel}//button[@aria-label="Unpin Team lead is Binh."][@aria-pressed="true"]`).waitForDisplayed();

    // Delete.
    await fill(browser, "#memory-add", "Temp fact");
    await browser.keys("Enter");
    await browser.$(row("Temp fact")).waitForDisplayed();
    await browser.$(`${panel}//button[@aria-label="Delete Temp fact"]`).click();
    await browser.$(row("Temp fact")).waitForExist({ reverse: true });

    // Summary: saved when it loses focus.
    await fill(browser, "#memory-summary", "Edited summary");
    await browser.execute((el: HTMLElement) => el.blur(), await browser.$("#memory-summary"));
    await app.waitForMemory((m) => m.summary === "Edited summary", "the edited summary");

    // Cancel keeps everything (memory changes save right away).
    await app.closeDialog();
    let m = await app.memory();
    assert.deepEqual(
      m.items.map((i) => [i.kind, i.text, i.source, i.pinned]),
      [
        ["fact", "Team lead is Binh.", "user", true],
        ["decision", "Use Postgres for the reporting DB.", "user", false],
      ],
    );
    assert.equal(m.summary, "Edited summary");

    // AC-10: Undo goes back one step per press.
    await app.openMemory();
    assert.equal(await browser.$("#memory-summary").getValue(), "Edited summary");
    await browser.$(panelButton("Undo last update")).click();
    await browser.$(`${panel}//*[@role="status"][normalize-space()="Undid the last change."]`).waitForDisplayed();
    await app.waitForMemory((m) => m.summary === "Seed summary", "the summary undone");
    assert.equal(await browser.$("#memory-summary").getValue(), "Seed summary");
    await browser.$(panelButton("Undo last update")).click();
    await browser.$(row("Temp fact")).waitForDisplayed();
    m = await app.memory();
    assert.ok(m.items.some((i) => i.text === "Temp fact"), "the deleted fact is back");
    assert.ok(m.canUndo);

    // AC-2: Forget everything empties memory; Undo can't bring it back.
    await browser.$(panelButton("Forget everything")).click();
    const confirmText = await browser.$(alert).getText();
    assert.ok(confirmText.includes(`Delete everything ${name} remembers: the summary and all 3 memories?`), confirmText);
    assert.ok(confirmText.includes("This can't be undone, and Undo won't bring it back."), confirmText);
    await browser.$(alertButton("Forget everything")).click();
    await browser.$(alert).waitForExist({ reverse: true });
    await browser.$(`${panel}//*[normalize-space()="Nothing remembered yet."]`).waitForDisplayed();
    assert.ok((await panelText(browser)).includes("~0 of 2,000 tokens · 0 of 60 memories"));
    assert.equal(await browser.$("#memory-summary").getValue(), "");
    assert.equal(await isDisabled(browser, panelButton("Undo last update")), true, "nothing to undo");
    assert.equal(await browser.$(panelButton("Undo last update")).getAttribute("title"), "Nothing to undo.");
    assert.equal(await browser.$(dialog).isExisting(), true, "the Edit dialog stays open");
    assert.equal(query("SELECT COUNT(*) AS n FROM bot_memory_items WHERE bot_id = ?", app.botId)[0].n, 0);
    assert.equal(query("SELECT COUNT(*) AS n FROM bot_memory_revisions WHERE bot_id = ?", app.botId)[0].n, 0);
    await app.closeDialog();
  } finally {
    await app.session.close();
  }
});

test("Update now: Memory updated / Nothing new; failures show, then the error line; a success clears it", async () => {
  const name = "Update Bot";
  const app = await start(name);
  const { browser } = app;
  /** Presses Update now and waits until it is done; `calls` summarizer calls are expected. */
  const press = async (calls: number) => {
    const before = app.summarizer().length;
    await browser.$(panelButton("Update now")).click();
    if (calls === 0) {
      await browser.$(`${panel}//*[@role="status"][normalize-space()="Nothing new to remember."]`).waitForDisplayed();
    } else {
      await browser.waitUntil(() => app.summarizer().length >= before + calls, { timeout: 10_000, timeoutMsg: "no summarizer call" });
    }
    await browser.waitUntil(
      async () => (await browser.$(panelButton("Update now")).isExisting()) && !(await isDisabled(browser, panelButton("Update now"))),
      { timeout: 15_000, timeoutMsg: "Update now never finished" },
    );
    assert.equal(app.summarizer().length - before, calls);
  };
  try {
    await app.turn("plan the week");
    await app.openMemory();
    await press(1);
    await browser.$(`${panel}//*[@role="status"][normalize-space()="Memory updated."]`).waitForDisplayed();
    await browser.$(row("Talked about: plan the week")).waitForDisplayed();
    await press(0); // nothing pending: no call

    // Three failures in a row.
    await app.closeDialog();
    await app.turn("more");
    await app.openMemory();
    app.fake({ mode: "fail" });
    for (let n = 1; n <= 3; n++) {
      await press(1);
      await browser.$(`${panel}//*[@role="alert"][normalize-space()="Couldn't update memory: Fake summarizer failed"]`).waitForDisplayed();
    }
    const paused = `${panel}//*[@role="alert"][contains(., "Automatic updates are paused until Kbot restarts. Update now tries again.")]`;
    await browser.$(paused).waitForDisplayed();
    assert.ok((await browser.$(paused).getText()).startsWith("Couldn't update memory: Fake summarizer failed"));

    app.fake({ mode: "ok" });
    await press(1);
    await browser.$(`${panel}//*[@role="status"][normalize-space()="Memory updated."]`).waitForDisplayed();
    await browser.$(paused).waitForExist({ reverse: true });
    assert.equal((await app.memory()).error, null);
    await app.closeDialog();
  } finally {
    await app.session.close();
  }
});

test("Clear History keeps memory by default: it saves the chat into memory first, then the new session knows", async () => {
  const name = "Keep Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await app.type("/remember My manager is Lan");
    await browser.$(`${log}//*[contains(text(), "Remembered: My manager is Lan")]`).waitForDisplayed();
    await app.turn("first");
    await app.turn("second");
    assert.equal(app.summarizer().length, 0);

    await app.clearHistory();
    await browser.$(alert).waitForExist({ reverse: true, timeout: 15_000 });
    const calls = app.summarizer();
    assert.equal(calls.length, 1, "one flush");
    const body = calls[0].prompt.split("New messages since the last update (oldest first):\n\n")[1];
    assert.equal(body, "User: first\n\nBot: Fake reply to: first\n\nUser: second\n\nBot: Fake reply to: second");
    await browser.$(`${log}//*[contains(text(), "Fake reply to: second")]`).waitForExist({ reverse: true });
    assert.equal(query("SELECT COUNT(*) AS n FROM messages WHERE bot_id = ?", app.botId)[0].n, 0, "chat empty");
    const m = await app.memory();
    assert.equal(m.summary, "Fake summary of 4 messages. Last: second");
    assert.deepEqual(m.items.map((i) => i.text).sort(), ["My manager is Lan", "Talked about: second"]);

    await app.turn("hello again");
    const run = app.chats().at(-1)!;
    assert.ok(at(run.args, "--session-id") && !run.args.includes("--resume"), "a new session");
    const sp = at(run.args, "--system-prompt")!;
    assert.ok(sp.includes("## Summary\nFake summary of 4 messages. Last: second\n"), sp);
    assert.ok(sp.includes("- (fact) My manager is Lan\n"), sp);
  } finally {
    await app.session.close();
  }
});

test("Clear History: a failed save offers Clear anyway; Cancel keeps the chat", async () => {
  const name = "Fail Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await invoke(browser, "add_memory_item", { botId: app.botId, kind: "fact", text: "Kept fact", pinned: false });
    await app.turn("keep me");
    const before = await app.memory();
    app.fake({ mode: "fail" });

    await app.clearHistory();
    await browser.$(`${alert}//*[normalize-space()="Couldn't save memory: Fake summarizer failed"]`).waitForDisplayed({ timeout: 15_000 });
    assert.ok(await browser.$(alertButton("Clear anyway")).isDisplayed());
    await browser.$(alertButton("Cancel")).click();
    await browser.$(alert).waitForExist({ reverse: true });
    assert.ok((await app.chatText()).includes("Fake reply to: keep me"), "nothing cleared");

    await app.clearHistory();
    await browser.$(alertButton("Clear anyway")).waitForDisplayed({ timeout: 15_000 });
    await browser.$(alertButton("Clear anyway")).click();
    await browser.$(alert).waitForExist({ reverse: true });
    await browser.$(`${log}//*[contains(text(), "Fake reply to: keep me")]`).waitForExist({ reverse: true });
    assert.equal(app.summarizer().length, 2, "one failed flush per try, none for Clear anyway");
    const after = await app.memory();
    assert.deepEqual([after.summary, after.version, after.items.map((i) => i.text)], [before.summary, before.version, ["Kept fact"]]);
  } finally {
    await app.session.close();
  }
});

test("Clear History with 'Also forget' clears, forgets everything and calls no summarizer", async () => {
  const name = "Forget Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await app.type("/remember Something to forget");
    await browser.$(`${log}//*[contains(text(), "Remembered: Something to forget")]`).waitForDisplayed();
    await invoke(browser, "set_memory_summary", { botId: app.botId, summary: "A summary", expectedVersion: null });
    await app.turn("pending one");

    await app.clearHistory({ forget: true });
    await browser.$(alert).waitForExist({ reverse: true, timeout: 15_000 });
    assert.equal(app.summarizer().length, 0, "no flush");
    assert.equal(query("SELECT COUNT(*) AS n FROM messages WHERE bot_id = ?", app.botId)[0].n, 0);
    const m = await app.memory();
    assert.deepEqual([m.summary, m.items, m.canUndo], ["", [], false]);
    assert.equal(query("SELECT COUNT(*) AS n FROM bot_memory_items WHERE bot_id = ?", app.botId)[0].n, 0);
    assert.equal(query("SELECT COUNT(*) AS n FROM bot_memory_revisions WHERE bot_id = ?", app.botId)[0].n, 0);
  } finally {
    await app.session.close();
  }
});

test("the switch is saved only with Save; off makes the tab read-only; on again learns the off period", async () => {
  const name = "Switch Bot";
  const app = await start(name, { KBOT_MEMORY_AUTO: "1" });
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

    // Off + Save: read-only.
    await app.openMemory();
    assert.equal(await browser.$(memorySwitch).getAttribute("aria-checked"), "true");
    await browser.$(memorySwitch).click();
    await saveDialog();
    assert.equal(JSON.parse(String(query("SELECT config FROM bots")[0].config)).memory, false);
    await app.openMemory();
    await waitForText(browser, `${name} won't use or update this memory while the switch is off.`);
    assert.equal(await isDisabled(browser, "#memory-add"), true);
    assert.equal(await isDisabled(browser, "#memory-summary"), true);
    assert.equal(await isDisabled(browser, `${panel}//button[@aria-label="Delete Kept while off"]`), true);
    assert.equal(await isDisabled(browser, `${panel}//button[@aria-label="Pin Kept while off"]`), true);
    assert.equal(await isDisabled(browser, panelButton("Update now")), true);
    assert.equal(await isDisabled(browser, panelButton("Undo last update")), true);
    assert.equal(await isDisabled(browser, panelButton("Forget everything")), false, "Forget stays available");
    await app.closeDialog();

    // /remember refuses while memory is off.
    await app.type("/remember Not now");
    await waitForText(browser, `${name} has memory turned off. Turn it on in Edit › Memory.`);
    await browser.$(app.composer).clearValue();

    // Two exchanges while off: no summarizer call.
    await app.turn("off one");
    await app.turn("off two");
    await sleep(1000);
    assert.equal(app.summarizer().length, 0);

    // On + Save: one background call learns the off period.
    await app.openMemory();
    await browser.$(memorySwitch).click();
    await saveDialog();
    const deadline = Date.now() + 10_000;
    while (app.summarizer().length === 0 && Date.now() < deadline) await sleep(100);
    await sleep(1000);
    const calls = app.summarizer();
    assert.equal(calls.length, 1, "exactly one call");
    assert.ok(calls[0].prompt.includes("User: off one") && calls[0].prompt.includes("User: off two"), calls[0].prompt);
  } finally {
    await app.session.close();
  }
});

test("a background change refreshes the open tab, keeps the edit in progress, then refuses it with Reload", async () => {
  const name = "Conflict Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await invoke(browser, "add_memory_item", { botId: app.botId, kind: "fact", text: "Original fact", pinned: false });
    await app.openMemory();
    await browser.$(`${panel}//button[@aria-label="Edit Original fact"]`).click();
    const editInput = `${panel}//input[@aria-label="Memory text"]`;
    await fill(browser, editInput, "My edit");

    await invoke(browser, "set_memory_summary", { botId: app.botId, summary: "Changed in the background", expectedVersion: null });
    await browser.waitUntil(async () => (await browser.$("#memory-summary").getValue()) === "Changed in the background", {
      timeoutMsg: "the tab didn't refresh",
    });
    assert.equal(await browser.$(editInput).getValue(), "My edit", "the edit in progress is kept");

    await browser.execute((el: HTMLElement) => el.focus(), await browser.$(editInput));
    await browser.keys("Enter");
    await browser.$(`${panel}//*[@role="alert"][contains(., ${JSON.stringify(MEMORY_CHANGED)})]`).waitForDisplayed();
    assert.deepEqual((await app.memory()).items.map((i) => i.text), ["Original fact"], "not saved");
    await browser.$(panelButton("Reload")).click();
    await browser.$(`${panel}//*[@role="alert"][contains(., ${JSON.stringify(MEMORY_CHANGED)})]`).waitForExist({ reverse: true });
    await browser.$(row("Original fact")).waitForDisplayed();
    assert.equal(await browser.$(editInput).isExisting(), false, "the edit is closed");
    await app.closeDialog();
  } finally {
    await app.session.close();
  }
});

test("/memory opens Edit on the Memory tab", async () => {
  const name = "Open Bot";
  const app = await start(name);
  const { browser } = app;
  try {
    await app.type("/memory");
    await browser.$(`${memoryTab}[@aria-selected="true"]`).waitForDisplayed();
    await browser.$(panel).waitForDisplayed();
    assert.equal(await browser.$(app.composer).getValue(), "", "the composer clears");
    await app.closeDialog();
  } finally {
    await app.session.close();
  }
});
