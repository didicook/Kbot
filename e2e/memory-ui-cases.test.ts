// Memory you can see and edit (TASK-006): the P1 cases of `e2e-cases.md`
// that `memory-ui.test.ts` (the developer's tests) does not prove in full,
// run on the desktop build with fake-claude. They follow the cases' desktop
// paths: PRE-BOT-D (a bot onboarded through "Chat with me"), SEED-D (the
// desktop twin of the mock's `?seed=memory`), FAKE-MEM(ok | slow | fail) and
// the cases' own replies (REPLY-1, REPLY-SEED).
//
// Every case (and every Examples row that changes memory) launches its own
// app in a new data folder. The summarizer is fake-claude's memory branch,
// set through the FAKE_CLAUDE_MEMORY file ({mode, delayMs, ops}); every
// `-p` run is logged to FAKE_CLAUDE_PROMPTS. Automatic updates are off
// (KBOT_MEMORY_AUTO=0) except in TC-006-24.
//
// TC-006-44 (code review M1) uses a real compaction: a summarizer reply that
// removes or rewrites the fact being edited, run through `flush_memory`.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

// ---------- exact texts (e2e-cases.md) ----------
const MARKER = "You keep the long-term memory of a bot in Kbot.";
const S0 = "User is preparing the Q1 delivery plan for project X. Last session: agreed on 3 milestones, waiting on budget figures.";
const SUBTITLE = "What Memo remembers between conversations. Memory changes save right away.";
const SWITCH_LABEL = "Remember things between conversations";
const SWITCH_HINT =
  "Memo keeps a short summary and facts from your chats and uses them in new conversations. Changing this starts a new conversation.";
const OFF_NOTE = "Memo won't use or update this memory while the switch is off.";
const CHANGED = "Memory changed while you were editing. Your edit was not saved.";
const NO_UNDO = "Nothing to undo.";
const UNDID = "Undid the last change.";
const EMPTY_LIST = "Nothing remembered yet.";
const REM_HINT = "Type what to remember after /remember";
const CLEAR_MSG = "Delete all messages with Memo? Its settings are kept. This can't be undone.";
const CLEAR_BOX = "Also forget what Memo remembers";
const FORGET_MSG = (n: number) =>
  `Delete everything Memo remembers: the summary and all ${n} memories? This can't be undone, and Undo won't bring it back.`;
const PAUSED_TAIL = "Automatic updates are paused until Kbot restarts. Update now tries again.";
const CLEARED = "The user cleared what you remember. Don't rely on the earlier # Memory section any more.";
const EMPTY_METER = "~0 of 2,000 tokens · 0 of 60 memories";
const QUESTION = "What should I work on today?";
const FLUSH_BODY_41 = "User: hello\n\nBot: Fake reply to: hello";

const REPLY1 = {
  summary: "User is testing Kbot memory.",
  add: [{ kind: "fact", text: "The user is testing Kbot.", importance: 2 }],
  update: [],
  remove: [],
};
const REPLY_SEED = {
  summary: "Seed summary.",
  add: [
    { kind: "fact", text: "Team lead is An.", importance: 2 },
    { kind: "decision", text: "Use Postgres for the reporting DB.", importance: 2 },
    { kind: "task", text: "Send the Q1 budget figures by Friday.", importance: 3 },
  ],
  update: [],
  remove: [],
};
const OK = { mode: "ok", ops: REPLY1 };
const SLOW = { mode: "ok", delayMs: 3000, ops: REPLY1 };
const FAIL = { mode: "fail" };

/** SEED's facts as "group|text|tag|pinned" (F1 … F5). */
const SEED_ROWS = [
  "Profile|Works on project X with a team of 5.|you|",
  "Preferences|Answer in Vietnamese, keep it short.|you|pinned",
  "Facts|Team lead is An.|auto|",
  "Decisions|Use Postgres for the reporting DB.|auto|",
  "Tasks|Send the Q1 budget figures by Friday.|auto|",
];
const SEED_ITEMS = [
  "profile|Works on project X with a team of 5.|user|false",
  "preference|Answer in Vietnamese, keep it short.|user|true",
  "fact|Team lead is An.|auto|false",
  "decision|Use Postgres for the reporting DB.|auto|false",
  "task|Send the Q1 budget figures by Friday.|auto|false",
];

// ---------- types ----------
interface Run {
  args: string[];
  prompt: string;
}
interface Item {
  id: string;
  kind: string;
  text: string;
  source: string;
  pinned: boolean;
}
interface Memory {
  summary: string;
  version: number;
  items: Item[];
  error: string | null;
  canUndo: boolean;
}
interface Message {
  id: string;
  type: string;
  text?: string;
}
interface Ctl {
  disabled: boolean;
  title: string;
}
/** What the Memory tab shows, read in one go. */
interface Snap {
  title: string;
  subtitle: string;
  switchOn: boolean;
  switchText: string;
  dot: boolean;
  errLine: string;
  conflict: string;
  status: string;
  offNote: boolean;
  meter: string;
  bar: number;
  last: string;
  summary: string;
  sumCounter: string;
  rows: string[];
  editing: { value: string; kind: string; text: string } | null;
  empty: boolean;
  add: string;
  addCounter: string;
  kind: string;
  focus: string;
  ctl: Record<string, Ctl | null>;
}

// ---------- helpers ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sysPrompt = (r: Run) => at(r.args, "--system-prompt") ?? "";
const isSummarizer = (r: Run) => sysPrompt(r).startsWith(MARKER);
const short = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…(+${s.length - n})` : s);
/** METER(n): "~{T} of 2,000 tokens · {n} of 60 memories" with T from 0 to 2,000. */
const meterN = (meter: string, n: number) => new RegExp(`^~\\d{1,3}(,\\d{3})? of 2,000 tokens · ${n} of 60 memories$`).test(meter) && T(meter) <= 2000;
const T = (meter: string) => Number(meter.match(/^~([\d,]+)/)?.[1].replace(/,/g, "") ?? NaN);
const items = (m: Memory) => m.items.map((i) => `${i.kind}|${i.text}|${i.source}|${i.pinned}`).sort();
const memBlock = (p: string) => (p.includes("<memory_update>") ? p.slice(p.indexOf("<memory_update>"), p.indexOf("</memory_update>") + 16) : "");

const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/**
 * Calls a Tauri command from the window; rejects with its exact error text.
 * The error comes back as `failed`, not `error`: WebDriver retries a result
 * with an `error` key. It doesn't move focus, so it is also the desktop form of
 * DEVTOOLS-LATER (a background change while a field keeps focus).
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

// ---------- selectors ----------
const dialog = '//*[@role="dialog"]';
const panel = '//*[@role="tabpanel"][@aria-label="Memory"]';
const memoryTab = `${dialog}//button[@role="tab"][contains(., "Memory")]`;
const row = (text: string) => `${panel}//li[@aria-label=${JSON.stringify(text)}]`;
const rowButton = (verb: string, text: string) => `${panel}//button[@aria-label=${JSON.stringify(`${verb} ${text}`)}]`;
const panelButton = (label: string) => `${panel}//button[normalize-space()="${label}"]`;
const editInput = `${panel}//input[@aria-label="Memory text"]`;
const editKind = `${panel}//li[starts-with(@aria-label, "Editing ")]//select`;
const addKind = `${panel}//select[@aria-label="Kind of the new memory"]`;
const memorySwitch = `${panel}//button[@role="switch"]`;
const alert = '//*[@role="alertdialog"]';
const alertButton = (label: string) => `${alert}//button[normalize-space()="${label}"]`;
const log = '//*[@role="log"][@aria-label="Messages"]';
const commands = '[role="listbox"][aria-label="Commands"]';

/** Reads the open Memory tab (see Snap). */
async function snap(browser: Browser): Promise<Snap> {
  const s = (await browser.execute(() => {
    const p = document.querySelector('[role="dialog"] [role="tabpanel"][aria-label="Memory"]') as HTMLElement | null;
    if (!p) return null;
    const txt = (el: Element | null | undefined) => ((el as HTMLElement | null)?.innerText ?? "").trim();
    const ctl = (label: string) => {
      const b = [...p.querySelectorAll("button")].filter((x) => x.innerText.trim() === label).pop();
      return b ? { disabled: b.matches(":disabled"), title: b.title } : null;
    };
    const usage = p.querySelector('[aria-label="Memory usage"]');
    const ps = usage ? usage.querySelectorAll("p") : [];
    const bar = usage?.querySelector("[style*=width]") as HTMLElement | null;
    const rows: string[] = [];
    let editing: { value: string; kind: string; text: string } | null = null;
    for (const u of p.querySelectorAll("ul[aria-label]")) {
      for (const li of u.children) {
        if ((li.getAttribute("aria-label") ?? "").startsWith("Editing ")) {
          editing = {
            value: (li.querySelector("input") as HTMLInputElement | null)?.value ?? "",
            kind: (li.querySelector("select") as HTMLSelectElement | null)?.value ?? "",
            text: txt(li).replace(/\n+/g, " / "),
          };
          continue;
        }
        const pin = li.querySelector("button[aria-pressed]");
        rows.push(
          `${u.getAttribute("aria-label")}|${txt(li.querySelector("p"))}|${txt(li.querySelector("span[title]"))}|${pin?.getAttribute("aria-pressed") === "true" ? "pinned" : ""}`,
        );
      }
    }
    const sw = p.querySelector('[role="switch"]');
    const sum = document.getElementById("memory-summary") as HTMLTextAreaElement | null;
    const add = document.getElementById("memory-add") as HTMLInputElement | null;
    const counter = (id: string) => txt(p.querySelector(`label[for=${id}]`)?.parentElement?.querySelector("span"));
    const tab = [...document.querySelectorAll('[role="dialog"] [role="tab"]')].find((t) => (t as HTMLElement).innerText.trim() === "Memory");
    const a = document.activeElement as HTMLElement | null;
    return {
      title: txt(p.querySelector("p")),
      subtitle: txt(p.children[1]),
      switchOn: sw?.getAttribute("aria-checked") === "true",
      switchText: txt(sw?.closest("label")).replace(/\n+/g, " / "),
      dot: !!tab?.querySelector('span[title="Unsaved changes"]'),
      errLine: [...p.querySelectorAll(":scope > p[role=alert]")].map(txt).join(" | "),
      conflict: txt(p.querySelector("div[role=alert]")).replace(/\n+/g, " / "),
      status: txt(p.querySelector("p[role=status]")),
      offNote: [...p.querySelectorAll("p")].some((x) => txt(x).includes("won't use or update this memory")),
      meter: txt(ps[0]),
      bar: bar ? parseFloat(bar.style.width) : -1,
      last: txt(ps[1]),
      summary: sum?.value ?? "",
      sumCounter: counter("memory-summary"),
      rows,
      editing,
      empty: [...p.querySelectorAll("p")].some((x) => txt(x) === "Nothing remembered yet."),
      add: add?.value ?? "",
      addCounter: counter("memory-add"),
      kind: (p.querySelector('select[aria-label="Kind of the new memory"]') as HTMLSelectElement | null)?.value ?? "",
      focus: a ? a.id || a.getAttribute("aria-label") || a.tagName : "",
      ctl: {
        update: ctl("Update now") ?? ctl("Updating…"),
        undo: ctl("Undo last update"),
        forget: ctl("Forget everything"),
        addButton: ctl("Add"),
      },
    };
  })) as Snap | null;
  assert.ok(s, "the Memory tab is open");
  return s;
}

/** Launches the app in a new data folder, runs `body`, then closes it and removes the folder. */
async function withApp(body: (c: Case) => Promise<void>, env: Record<string, string> = {}) {
  const c = await open(env);
  try {
    await body(c);
  } finally {
    await c.close();
  }
}

type Case = Awaited<ReturnType<typeof open>>;

async function open(env: Record<string, string>) {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const memoryFile = join(dataDir, "fake-memory.json");
  writeFileSync(memoryFile, JSON.stringify(OK));
  let session: Awaited<ReturnType<typeof launch>>;
  try {
    session = await launch(dataDir, { FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_MEMORY: memoryFile, ...env });
  } catch (e) {
    rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
  const { browser } = session;
  const runs = () =>
    existsSync(prompts)
      ? readFileSync(prompts, "utf8")
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as Run)
      : [];
  const query = (sql: string, ...params: (string | number)[]) => {
    const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
    try {
      return db.prepare(sql).all(...params).map((r) => ({ ...r })) as Record<string, string | number | null>[];
    } finally {
      db.close();
    }
  };
  let name = "Memo";
  let botId = "";
  let base = 0;

  const c = {
    browser,
    dataDir,
    query,
    get botId() {
      return botId;
    },
    async close() {
      try {
        await session.close();
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
    /** FAKE-MEM: what the next summarizer runs do. */
    fake: (conf: object) => writeFileSync(memoryFile, JSON.stringify(conf)),
    /** SUMCOUNT: summarizer runs since the end of the Given. */
    sumCount: () => runs().filter(isSummarizer).length - base,
    sums: () => runs().filter(isSummarizer).slice(base),
    chatRuns: () => runs().filter((r) => !r.args.includes("--json-schema") && !isSummarizer(r)),
    endGiven: () => {
      base = runs().filter(isSummarizer).length;
    },
    memory: (id = botId) => invoke<Memory>(browser, "bot_memory", { botId: id }),
    messages: (id = botId) => invoke<Message[]>(browser, "get_messages", { botId: id }),
    addItem: (kind: string, text: string, pinned = false) => invoke(browser, "add_memory_item", { botId, kind, text, pinned }),
    setSummary: (summary: string) => invoke(browser, "set_memory_summary", { botId, summary, expectedVersion: null }),
    revisions: () => Number(query("SELECT COUNT(*) AS n FROM bot_memory_revisions WHERE bot_id = ?", botId)[0].n),
    chatText: async () => (await browser.execute(() => (document.querySelector('[role="log"][aria-label="Messages"]') as HTMLElement | null)?.innerText ?? "")) as string,
    bodyText: async () => (await browser.execute(() => document.body.innerText)) as string,
    composer: (bot = name) => `textarea[placeholder="Message ${bot}"]`,
    snap: () => snap(browser),
    isDisabled: async (sel: string) => (await browser.execute((el: Element) => el.matches(":disabled"), await browser.$(sel))) as boolean,
    async poll(cond: () => Promise<boolean> | boolean, what: string, ms = 10_000, every = 100) {
      const end = Date.now() + ms;
      for (;;) {
        if (await cond()) return;
        if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
        await sleep(every);
      }
    },
    /** WAITMEM(cond): poll bot_memory until cond holds; fail after 10 s. */
    async waitMem(cond: (m: Memory) => boolean, what: string, ms = 10_000) {
      const end = Date.now() + ms;
      for (;;) {
        const m = await c.memory();
        if (cond(m)) return m;
        if (Date.now() > end) throw new Error(`memory never got ${what}: ${JSON.stringify(m)}`);
        await sleep(250);
      }
    },

    /** PRE-BOT-D: New bot, onboarding through "Chat with me" until "Setup complete"; memory on, empty; FAKE-MEM(ok). */
    async preBotD(botName = "Memo") {
      name = botName;
      c.fake(OK);
      await createBot(browser, name);
      await waitForText(browser, `Hi, I'm ${name}!`);
      await browser.$(button("Chat with me")).click();
      await waitForText(browser, "Describe what I should do.");
      await send(browser, name, "Help me plan my week");
      await waitForText(browser, "Any folders I should look into?");
      await browser.$(button("Skip")).click();
      await waitForText(browser, "Which topics matter most to you?");
      await send(browser, name, "Work and gym");
      await waitForText(browser, "Here's my setup. Look good?");
      await browser.$(button("Looks good")).click();
      await waitForText(browser, "Setup complete");
      botId = String(query("SELECT id FROM bots WHERE name = ?", name)[0].id);
      const m = await c.memory();
      assert.deepEqual([m.summary, m.items.length], ["", 0], "Given PRE-BOT-D: memory is empty");
    },

    /** SEED-D: S0 and F1 … F5 as in SEED, plus a pending "What should I work on today?" exchange. */
    async seedD() {
      await c.preBotD("Memo");
      c.fake({ mode: "ok", ops: REPLY_SEED });
      await c.SEND("Seed start");
      await invoke(browser, "flush_memory", { botId });
      await c.waitMem((m) => m.items.filter((i) => i.source === "auto").length === 3, "the 3 auto facts F3–F5");
      await c.addItem("profile", "Works on project X with a team of 5.");
      await c.addItem("preference", "Answer in Vietnamese, keep it short.", true);
      await c.setSummary(S0);
      c.fake(OK);
      await c.SEND(QUESTION);
      const m = await c.memory();
      assert.deepEqual([m.summary, items(m)], [S0, [...SEED_ITEMS].sort()], "Given SEED-D: S0 and F1 … F5");
    },

    /** SEND(x): send and wait until the reply has finished. */
    async SEND(text: string) {
      await send(browser, name, text);
      await waitForText(browser, `Fake reply to: ${text}`, 20_000);
      await waitForRunEnd(browser, 20_000);
    },
    /** Types a line into the composer and presses Enter once. */
    async enter(text: string, bot = name) {
      await browser.$(c.composer(bot)).setValue(text);
      await browser.keys("Enter");
    },
    /** OPEN-MEM: the bot's menu › Edit › Memory, loaded. */
    async openMem(bot = name) {
      await contextMenu(browser, bot, "Edit");
      await browser.$(memoryTab).click();
      await browser.$(panel).waitForDisplayed();
      await browser.$(`${panel}//*[contains(text(), "of 2,000 tokens")]`).waitForDisplayed();
    },
    async cancelDialog() {
      await browser.$(`${dialog}//button[normalize-space()="Cancel"]`).click();
      await browser.$(dialog).waitForExist({ reverse: true });
    },
    async saveDialog() {
      await browser.$(`${dialog}//button[normalize-space()="Save"]`).click();
      await browser.$(dialog).waitForExist({ reverse: true });
    },
    /** Cancel, then OPEN-MEM again. */
    async reopen() {
      await c.cancelDialog();
      await c.openMem();
    },
    /** Sidebar › the bot's menu › Clear History, the confirm dialog shown. */
    async openClear() {
      await contextMenu(browser, name, "Clear History");
      await waitForText(browser, `Delete all messages with ${name}?`);
    },
    clearBox: () => browser.$(`${alert}//label[contains(., ${JSON.stringify(CLEAR_BOX)})]//input`),
    /** Focuses a field and sets its text the way typing does, without WebDriver's clear (which blurs and saves). */
    async fill(selector: string, value: string) {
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
    },
    /** Sets a select's value the way a user's pick does (React listens to `change`). */
    async pick(selector: string, value: string) {
      await browser.execute(
        (el: HTMLSelectElement, value: string) => {
          el.value = value;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        },
        await browser.$(selector),
        value,
      );
    },
    /**
     * "Click outside": presses the tab's title and moves focus off the field, as a
     * click on plain text does. A WebDriver click on text doesn't move focus in
     * the test webview, so the focused field is blurred here (as in memory-ui.test.ts).
     */
    async clickOutside() {
      await browser.execute((title: HTMLElement) => {
        title.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        (document.activeElement as HTMLElement | null)?.blur();
        title.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
        title.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }, await browser.$(`(${panel}//p)[1]`));
    },
    /** Waits for the line under the buttons to read `text`. */
    async status(text: string) {
      await c.poll(async () => (await c.snap()).status === text, `the line "${text}"`);
    },
  };
  return c;
}

// =====================================================================
// /remember and /memory
// =====================================================================

for (const [n, input] of [
  [1, "/remember"],
  [2, "/remember   "],
] as const) {
  test(`TC-006-03 row ${n}: ${JSON.stringify(input)} + one Enter is not run; the composer keeps "/remember " and shows the hint`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      const before = (await c.messages()).length;
      await browser.$(c.composer()).setValue(input);
      if (n === 1) {
        // The "/" menu is open with /remember highlighted, so this Enter picks it.
        await browser.$(commands).waitForDisplayed();
        assert.ok(((await browser.$(commands).getText()) as string).includes("/remember"));
      }
      assert.equal((await c.bodyText()).includes(REM_HINT), false, "no hint before Enter");
      await browser.keys("Enter");
      await waitForText(browser, REM_HINT);
      assert.equal(await browser.$(c.composer()).getValue(), "/remember ", "the composer keeps /remember ");
      await sleep(500);
      assert.equal((await c.messages()).length, before, "no message added");
      assert.equal((await c.chatText()).includes("Remembered:"), false, "no note");
      await c.openMem();
      assert.ok(meterN((await c.snap()).meter, 5), "METER(5)");
      await c.cancelDialog();
    }));
}

const NAV = ["Agent Info", "AI Provider", "Memory", "Tags"];
for (const [n, how] of [
  [1, "type /memory and press Enter"],
  [2, "type / and pick /memory from the menu"],
  [3, "type /memory and press Enter in a bot still in setup"],
] as const) {
  test(`TC-006-09 row ${n}: /memory opens Edit on the Memory tab and clears the composer (${how})`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      let bot = "Memo";
      let id = c.botId;
      if (n === 3) {
        bot = "Setup Bot";
        await createBot(browser, bot);
        await waitForText(browser, `Hi, I'm ${bot}!`);
        id = String(c.query("SELECT id FROM bots WHERE name = ?", bot)[0].id);
      }
      const before = (await c.messages(id)).length;
      if (n === 2) {
        await browser.$(c.composer(bot)).setValue("/");
        await browser.$(commands).waitForDisplayed();
        await browser.$('//*[@role="listbox"][@aria-label="Commands"]//*[@role="option"][starts-with(normalize-space(.), "/memory")]').click();
      } else {
        await c.enter("/memory", bot);
      }
      await browser.$(`${memoryTab}[@aria-selected="true"]`).waitForDisplayed();
      await browser.$(panel).waitForDisplayed();
      assert.equal((await c.snap()).title, "Memory");
      const nav = (await browser.$$(`${dialog}//button[@role="tab"]`).map((t) => t.getText())) as string[];
      assert.deepEqual(nav.map((t) => t.trim()), NAV);
      assert.equal(await browser.$(c.composer(bot)).getValue(), "", "the composer is empty");
      assert.equal((await c.messages(id)).length, before, "no message added");
      await c.cancelDialog();
    }));
}

// =====================================================================
// Memory tab: display and edits that save at once
// =====================================================================

test("TC-006-12: the Memory tab shows SEED-D: header, switch, meter, summary and facts grouped by kind", () =>
  withApp(async (c) => {
    await c.seedD();
    await c.openMem();
    const s = await c.snap();
    assert.equal(s.title, "Memory");
    assert.equal(s.subtitle, SUBTITLE);
    assert.equal(s.switchOn, true, "the switch is on");
    assert.ok(s.switchText.includes(SWITCH_LABEL) && s.switchText.includes(SWITCH_HINT), s.switchText);
    assert.equal(s.dot, false, "no unsaved dot");
    assert.equal((await c.bodyText()).includes("Automatic updates are paused"), false, "no error line");
    assert.ok(meterN(s.meter, 5) && T(s.meter) >= 1, `METER(5), T 1..2,000: ${s.meter}`);
    assert.ok(s.bar > 0 && s.bar < 100, `the bar is partly filled: ${s.bar}%`);
    assert.equal(s.last, "Last updated just now");
    assert.equal(s.summary, S0);
    assert.equal(s.sumCounter, "118/2,400");
    assert.deepEqual(s.rows, SEED_ROWS, "groups in order, F1 … F5");
    assert.deepEqual([s.add, s.kind, s.addCounter], ["", "fact", "0/300"]);
    assert.equal(s.ctl.update?.disabled, false, "Update now enabled");
    assert.equal(s.ctl.forget?.disabled, false, "Forget everything enabled");
    assert.equal(s.ctl.undo?.disabled, false, "Undo enabled (SEED-D leaves undo steps)");
    await c.cancelDialog();
  }));

for (const [n, text, kind, submit, group] of [
  [1, "Office is in Hall B", "fact", "Enter", "Facts"],
  [2, "Budget review is on Monday", "decision", "Add button", "Decisions"],
] as const) {
  test(`TC-006-15 row ${n}: "Add a memory" adds a you fact under ${group} at once (${submit}); it survives Cancel`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const t0 = T((await c.snap()).meter);
      await c.fill("#memory-add", text);
      if (kind !== "fact") await c.pick(addKind, kind);
      if (submit === "Enter") await browser.keys("Enter");
      else await browser.$(panelButton("Add")).click();
      await browser.$(row(text)).waitForDisplayed();
      const s = await c.snap();
      assert.ok(s.rows.includes(`${group}|${text}|you|`), JSON.stringify(s.rows));
      assert.deepEqual([s.add, s.addCounter], ["", "0/300"], "the field is empty");
      assert.ok(meterN(s.meter, 6) && T(s.meter) > t0, `METER(6), T rises: ${s.meter} (T0 ${t0})`);
      assert.equal(s.last, "Last updated just now");
      assert.equal(s.ctl.undo?.disabled, false, "Undo enabled");
      await c.reopen();
      const r = await c.snap();
      assert.ok(r.rows.includes(`${group}|${text}|you|`) && meterN(r.meter, 6), "kept after Cancel");
      await c.cancelDialog();
    }));
}

for (const [n, change, finish] of [
  [1, { text: "Team lead is Binh.", kind: "profile" }, "Enter"],
  [2, { text: "Team lead is Binh." }, "click outside the row"],
  [3, { kind: "decision" }, "click outside the row"],
  [4, { text: "Team lead is Binh.", kind: "profile" }, "Escape"],
] as const) {
  test(`TC-006-16 row ${n}: editing "Team lead is An." (${JSON.stringify(change)}, ${finish})`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const v0 = (await c.memory()).version;
      await browser.$(rowButton("Edit", "Team lead is An.")).click();
      await browser.$(editInput).waitForDisplayed();
      const e = (await c.snap()).editing;
      assert.ok(e && e.value === "Team lead is An." && e.text.includes("16/300") && e.kind === "fact", JSON.stringify(e));
      // Kind first, then text, so the last focus is the text input.
      if ("kind" in change) await c.pick(editKind, change.kind);
      if ("text" in change) await c.fill(editInput, change.text);
      if (finish === "Enter") await browser.keys("Enter");
      else if (finish === "Escape") await browser.keys("Escape");
      else await c.clickOutside();
      await browser.$(editInput).waitForExist({ reverse: true });
      const expect = {
        1: (rows: string[]) => rows.includes("Profile|Team lead is Binh.|you|") && !rows.some((r) => r.startsWith("Facts|")),
        2: (rows: string[]) => rows.includes("Facts|Team lead is Binh.|you|"),
        3: (rows: string[]) => rows.includes("Decisions|Team lead is An.|auto|") && !rows.some((r) => r.startsWith("Facts|")),
        4: (rows: string[]) => rows.includes("Facts|Team lead is An.|auto|"),
      }[n];
      await c.poll(async () => expect((await c.snap()).rows), `the row ${n} result`, 5_000).catch(async (err) => {
        throw new Error(`${err.message}: ${JSON.stringify((await c.snap()).rows)}`);
      });
      if (n === 1) assert.equal((await c.snap()).ctl.undo?.disabled, false, "Undo enabled");
      if (n === 4) {
        await sleep(500);
        assert.equal((await c.memory()).version, v0, "nothing saved: version unchanged");
      } else {
        await c.reopen();
        assert.ok(expect((await c.snap()).rows), "still shown after Cancel + OPEN-MEM");
      }
      await c.cancelDialog();
    }));
}

for (const [n, fact, state] of [
  [1, "Team lead is An.", "pinned"],
  [2, "Answer in Vietnamese, keep it short.", "unpinned"],
] as const) {
  test(`TC-006-17 row ${n}: pin toggle on "${fact}" saves ${state} at once and survives Cancel`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const v0 = (await c.memory()).version;
      await browser.$(rowButton(state === "pinned" ? "Pin" : "Unpin", fact)).click();
      const want = state === "pinned" ? "true" : "false";
      await browser.$(`${rowButton(state === "pinned" ? "Unpin" : "Pin", fact)}[@aria-pressed="${want}"]`).waitForDisplayed();
      assert.equal((await c.snap()).ctl.undo?.disabled, false, "Undo enabled");
      assert.ok((await c.memory()).version > v0, "saved at once");
      await c.reopen();
      assert.equal(await browser.$(`${row(fact)}//button[@aria-pressed]`).getAttribute("aria-pressed"), want, "kept after Cancel");
      await c.cancelDialog();
    }));
}

test('TC-006-18: delete removes "Team lead is An." at once without a confirm, and survives Cancel', () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.seedD();
    await c.openMem();
    const t0 = T((await c.snap()).meter);
    await browser.$(rowButton("Delete", "Team lead is An.")).click();
    await browser.$(row("Team lead is An.")).waitForExist({ reverse: true });
    assert.equal(await browser.$(alert).isExisting(), false, "no confirm dialog");
    const s = await c.snap();
    assert.ok(!s.rows.some((r) => r.startsWith("Facts|")), "the Facts group is hidden");
    assert.ok(meterN(s.meter, 4) && T(s.meter) < t0, `METER(4), T falls: ${s.meter}`);
    assert.equal(s.ctl.undo?.disabled, false, "Undo enabled");
    await c.reopen();
    const r = await c.snap();
    assert.ok(!r.rows.some((x) => x.includes("Team lead is An.")) && meterN(r.meter, 4), "still gone after Cancel");
    await c.cancelDialog();
  }));

for (const [n, value, finish] of [
  [1, "Summary B", "click outside"],
  [2, "Summary B", "Meta+Enter"],
  [3, "Summary B", "Escape"],
  [4, "", "click outside"],
] as const) {
  test(`TC-006-19 row ${n}: summary ${JSON.stringify(value)} finished with ${finish}`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const v0 = (await c.memory()).version;
      await c.fill("#memory-summary", value);
      if (finish === "click outside") await c.clickOutside();
      else if (finish === "Escape") await browser.keys("Escape");
      else await browser.keys(["Meta", "Enter"]);
      if (n === 3) {
        await c.poll(async () => (await c.snap()).summary === S0, "the textarea to show S0 again", 5_000);
        await sleep(500);
        assert.equal((await c.snap()).sumCounter, "118/2,400");
        assert.equal((await c.memory()).version, v0, "nothing saved: version unchanged");
      } else {
        await c.waitMem((m) => m.summary === value, `the summary ${JSON.stringify(value)}`);
        const s = await c.snap();
        assert.equal(s.sumCounter, n === 4 ? "0/2,400" : "9/2,400");
        if (n !== 4) assert.equal(s.last, "Last updated just now");
        assert.equal(s.ctl.undo?.disabled, false, "Undo enabled");
      }
      assert.equal(await browser.$(dialog).isExisting(), true, "the Edit dialog stays open");
      await c.reopen();
      assert.equal((await c.snap()).summary, n === 3 ? S0 : value, "after Cancel + OPEN-MEM");
      await c.cancelDialog();
    }));
}

// =====================================================================
// Memory switch
// =====================================================================

test("TC-006-23: switch off makes the memory read-only, but Forget everything stays available", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.seedD();
    await c.openMem();
    await c.fill("#memory-add", "Alpha fact");
    await browser.keys("Enter");
    await browser.$(row("Alpha fact")).waitForDisplayed();
    let s = await c.snap();
    assert.ok(meterN(s.meter, 6), "METER(6)");
    assert.deepEqual([s.ctl.update?.disabled, s.ctl.undo?.disabled], [false, false], "Update now and Undo enabled");

    /** Every edit control of the tab is disabled; Forget stays enabled. */
    const readOnly = async (when: string) => {
      const ctl = (await browser.execute(() => {
        const p = document.querySelector('[role="dialog"] [role="tabpanel"][aria-label="Memory"]')!;
        const dis = (el: Element | null) => !!el && el.matches(":disabled");
        const rowButtons = [...p.querySelectorAll("ul[aria-label] li button")];
        return {
          summary: dis(document.getElementById("memory-summary")),
          add: dis(document.getElementById("memory-add")),
          kind: dis(p.querySelector('select[aria-label="Kind of the new memory"]')),
          rowButtons: rowButtons.length,
          rowEnabled: rowButtons.filter((b) => !dis(b)).map((b) => b.getAttribute("aria-label")),
        };
      })) as { summary: boolean; add: boolean; kind: boolean; rowButtons: number; rowEnabled: string[] };
      const s = await c.snap();
      assert.ok(s.offNote, `${when}: OFF-NOTE shown`);
      assert.ok((await c.bodyText()).includes(OFF_NOTE), `${when}: OFF-NOTE text`);
      assert.deepEqual([ctl.summary, ctl.add, ctl.kind, s.ctl.addButton?.disabled], [true, true, true, true], `${when}: summary, add, kind, Add disabled`);
      assert.ok(ctl.rowButtons >= 18 && ctl.rowEnabled.length === 0, `${when}: every row control disabled: ${JSON.stringify(ctl)}`);
      assert.deepEqual([s.ctl.update?.disabled, s.ctl.undo?.disabled, s.ctl.forget?.disabled], [true, true, false], `${when}: Update now, Undo disabled; Forget enabled`);
      return s;
    };

    await browser.$(memorySwitch).click();
    await readOnly("unsaved off");
    await c.saveDialog();
    await c.openMem();
    s = await readOnly("saved off");
    assert.equal(s.switchOn, false, "the switch is still off");
    assert.equal(s.dot, false, "no unsaved dot");
    assert.ok(s.rows.includes("Facts|Alpha fact|you|") && meterN(s.meter, 6), "Alpha fact listed, METER(6)");

    await browser.$(panelButton("Forget everything")).click();
    await browser.$(alertButton("Forget everything")).click();
    await browser.$(alert).waitForExist({ reverse: true });
    await c.poll(async () => (await c.snap()).empty, "EMPTY-LIST");
    s = await c.snap();
    assert.deepEqual([s.summary, s.meter, s.switchOn], ["", EMPTY_METER, false]);
    await c.cancelDialog();
  }));

test("TC-006-24: saving the switch off → on learns what was said while it was off", () =>
  withApp(
    async (c) => {
      const { browser } = c;
      await c.preBotD();
      await c.openMem();
      await browser.$(memorySwitch).click();
      await c.saveDialog();
      c.endGiven();
      await c.SEND("I moved to team Blue");
      await c.SEND("Second message while off");
      // Review m4: 2 exchanges stay below the after-turn threshold (10 pending messages,
      // memory.rs AFTER_TURN_MESSAGES), so no call would run with memory on either.
      // Three more exchanges make 10 messages while off: an update is due, and only
      // the switch stops it.
      for (let i = 1; i <= 3; i++) await c.SEND(`Off filler ${i}`);
      await sleep(3000);
      assert.equal(c.sumCount(), 0, "SUMCOUNT 0 after 3 s, with an after-turn update due");
      await c.openMem();
      await browser.$(memorySwitch).click();
      await c.saveDialog();
      await c.poll(() => c.sumCount() >= 1, "a summarizer run", 10_000);
      await sleep(1000);
      assert.equal(c.sumCount(), 1, "SUMCOUNT 1");
      const p = c.sums()[0].prompt;
      assert.ok(p.includes("User: I moved to team Blue") && p.includes("User: Second message while off"), short(p, 1500));
      await c.waitMem((m) => m.summary === REPLY1.summary, "REPLY-1's summary");
      await c.openMem();
      assert.ok((await c.snap()).rows.includes("Facts|The user is testing Kbot.|auto|"), "the auto fact listed");
      await c.cancelDialog();
    },
    { KBOT_MEMORY_AUTO: "1" },
  ));

// =====================================================================
// Update now
// =====================================================================

/** Presses Update now and waits until it reads "Update now" again, enabled; returns the summarizer runs it made. */
async function pressUpdate(c: Case) {
  const before = c.sumCount();
  await c.browser.$(panelButton("Update now")).click();
  await c.poll(
    async () => (await c.browser.$(panelButton("Update now")).isExisting()) && !(await c.isDisabled(panelButton("Update now"))),
    "Update now to finish",
    15_000,
  );
  return c.sumCount() - before;
}

test('TC-006-26: Update now: "Updating…", then "Memory updated." with the summarizer\'s result, then "Nothing new to remember."', () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.preBotD();
    await c.SEND("hello");
    c.fake(SLOW);
    c.endGiven();
    await c.openMem();
    await browser.$(panelButton("Update now")).click();
    await c.poll(async () => (await browser.$(panelButton("Updating…")).isExisting()) && (await c.isDisabled(panelButton("Updating…"))), '"Updating…" disabled', 1_000, 50);
    await c.poll(
      async () => (await browser.$(panelButton("Update now")).isExisting()) && !(await c.isDisabled(panelButton("Update now"))) && (await c.snap()).status === "Memory updated.",
      '"Update now" enabled and "Memory updated."',
      10_000,
    );
    const s = await c.snap();
    assert.equal(s.summary, REPLY1.summary);
    assert.ok(s.rows.includes("Facts|The user is testing Kbot.|auto|"), JSON.stringify(s.rows));
    assert.equal(c.sumCount(), 1, "SUMCOUNT 1");
    assert.equal(await pressUpdate(c), 0, "no summarizer run");
    assert.equal((await c.snap()).status, "Nothing new to remember.");
    assert.equal(c.sumCount(), 1, "SUMCOUNT still 1");
    await c.cancelDialog();
  }));

test("TC-006-27 (desktop path): three failures show the backend text, then the error line; a success clears it", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.preBotD();
    await c.SEND("hello");
    c.fake(FAIL);
    c.endGiven();
    await c.openMem();
    for (let n = 1; n <= 3; n++) {
      assert.equal(await pressUpdate(c), 1, `press ${n}: one summarizer run`);
      const alerts = (await browser.$$(`${panel}//*[@role="alert"]`).map((e) => e.getText())) as string[];
      assert.ok(alerts.some((t) => t.startsWith("Couldn't update memory: ") && !t.includes(PAUSED_TAIL)), `press ${n}: ${JSON.stringify(alerts)}`);
      if (n < 3) assert.equal((await c.snap()).errLine, "", `press ${n}: no error line yet`);
    }
    await c.poll(async () => (await c.snap()).errLine.endsWith(PAUSED_TAIL), "the error line");
    const m = await c.memory();
    assert.deepEqual([m.summary, m.items], ["", []], "memory unchanged");
    c.fake(OK);
    assert.equal(await pressUpdate(c), 1);
    assert.equal((await c.snap()).status, "Memory updated.");
    await c.poll(async () => (await c.snap()).errLine === "", "the error line to go", 3_000);
    await c.cancelDialog();
  }));

// =====================================================================
// Undo and Forget
// =====================================================================

test("TC-006-28: Undo goes back one change per press", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.seedD();
    await c.openMem();
    assert.equal((await c.snap()).ctl.undo?.disabled, false, "Undo enabled (SEED-D steps)");
    for (const f of ["Alpha fact", "Beta fact"]) {
      await c.fill("#memory-add", f);
      await browser.keys("Enter");
      await browser.$(row(f)).waitForDisplayed();
    }
    let s = await c.snap();
    assert.ok(meterN(s.meter, 7) && s.ctl.undo?.disabled === false, "METER(7), Undo enabled");

    await browser.$(panelButton("Undo last update")).click();
    await c.status(UNDID);
    await browser.$(row("Beta fact")).waitForExist({ reverse: true });
    s = await c.snap();
    assert.ok(s.rows.includes("Facts|Alpha fact|you|") && meterN(s.meter, 6) && s.ctl.undo?.disabled === false, "Alpha left, METER(6), Undo enabled");

    await browser.$(panelButton("Undo last update")).click();
    await browser.$(row("Alpha fact")).waitForExist({ reverse: true });
    s = await c.snap();
    assert.equal(s.status, UNDID);
    assert.ok(meterN(s.meter, 5), "METER(5)");
    assert.deepEqual([s.summary, s.rows], [S0, SEED_ROWS], "the tab equals SEED");
    const m = await c.memory();
    assert.deepEqual([m.summary, items(m)], [S0, [...SEED_ITEMS].sort()], "memory equals SEED");
    assert.equal(s.ctl.undo?.disabled, false, "Undo still enabled (only SEED-D steps left)");
    await c.cancelDialog();
  }));

for (const [n, action] of [
  [1, "Cancel"],
  [2, "Forget everything"],
] as const) {
  test(`TC-006-31 row ${n}: Forget everything, then ${action} in the confirm`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      await c.fill("#memory-add", "Alpha fact");
      await browser.keys("Enter");
      await browser.$(row("Alpha fact")).waitForDisplayed();
      await browser.$(panelButton("Forget everything")).click();
      await browser.$(alert).waitForDisplayed();
      const confirm = (await browser.execute(() => {
        const a = document.querySelector('[role="alertdialog"]') as HTMLElement;
        return {
          title: (document.getElementById("confirm-title") as HTMLElement | null)?.innerText.trim(),
          text: a.innerText,
          buttons: [...a.querySelectorAll("button")].map((b) => b.innerText.trim() + (/danger/.test(b.className) ? " (danger)" : "")),
        };
      })) as { title: string; text: string; buttons: string[] };
      assert.equal(confirm.title, "Forget everything");
      assert.ok(confirm.text.includes(FORGET_MSG(6)), confirm.text);
      assert.ok(confirm.buttons.includes("Forget everything (danger)") && confirm.buttons.includes("Cancel"), JSON.stringify(confirm.buttons));
      await browser.$(alertButton(action)).click();
      await browser.$(alert).waitForExist({ reverse: true });
      if (n === 1) {
        const s = await c.snap();
        assert.ok(s.summary === S0 && meterN(s.meter, 6) && s.rows.includes("Facts|Alpha fact|you|") && s.ctl.undo?.disabled === false, JSON.stringify(s));
      } else {
        await c.poll(async () => (await c.snap()).empty, "EMPTY-LIST");
        const s = await c.snap();
        assert.deepEqual([s.summary, s.sumCounter, s.meter], ["", "0/2,400", EMPTY_METER]);
        assert.deepEqual(s.ctl.undo, { disabled: true, title: NO_UNDO });
        await c.reopen();
        const r = await c.snap();
        assert.ok(r.empty && r.summary === "" && r.meter === EMPTY_METER, "still empty after Cancel + OPEN-MEM");
      }
      await c.cancelDialog();
    }));
}

// =====================================================================
// Live refresh and conflicts (the background call goes through invoke, so focus stays in the field)
// =====================================================================

for (const [n, edit] of [
  [1, "none"],
  [2, "summary"],
  [3, "fact edit"],
  [4, "add field"],
] as const) {
  test(`TC-006-33 row ${n}: a background change refreshes the open tab and keeps the edit in progress (${edit})`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      let field = "";
      if (n === 2) {
        field = "memory-summary";
        await c.fill("#memory-summary", "Draft summary");
      } else if (n === 3) {
        await browser.$(rowButton("Edit", "Team lead is An.")).click();
        await c.fill(editInput, "Team lead is Draft.");
        field = "Memory text";
      } else if (n === 4) {
        field = "memory-add";
        await c.fill("#memory-add", "Draft add");
      }
      await c.addItem("fact", "Added in background");
      await c.poll(async () => (await c.snap()).rows.includes("Facts|Added in background|you|"), "the background fact");
      const s = await c.snap();
      assert.ok(meterN(s.meter, 6), `METER(6): ${s.meter}`);
      assert.equal(s.conflict, "", "no CHANGED");
      assert.equal((await c.bodyText()).includes(CHANGED), false, "no CHANGED text");
      if (n === 2) assert.equal(s.summary, "Draft summary");
      if (n === 3) assert.equal(s.editing?.value, "Team lead is Draft.");
      if (n === 4) assert.equal(s.add, "Draft add");
      if (n > 1) assert.equal(s.focus, field, "focus is still in the field");
      await c.cancelDialog();
    }));
}

for (const [n, edit] of [
  [1, "summary, then click outside"],
  [2, "fact edit, then Enter"],
  [3, "add field, then Add"],
  [4, "pin"],
] as const) {
  test(`TC-006-34 row ${n}: saving after a background change (${edit})`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const conflict = `${panel}//*[@role="alert"][contains(., ${JSON.stringify(CHANGED)})]`;
      if (n === 1) {
        await c.fill("#memory-summary", "My summary");
        const v = (await c.memory()).version;
        await c.setSummary("Background summary");
        await c.waitMem((m) => m.version > v, "the background summary");
        await c.clickOutside();
        await browser.$(conflict).waitForDisplayed();
        await browser.$(panelButton("Reload")).click();
        await browser.$(conflict).waitForExist({ reverse: true });
        assert.equal((await c.snap()).summary, "Background summary");
      } else if (n === 2) {
        await browser.$(rowButton("Edit", "Team lead is An.")).click();
        await c.fill(editInput, "Team lead is Binh.");
        await c.addItem("fact", "Bg fact");
        await browser.$(row("Bg fact")).waitForDisplayed();
        const vBg = (await c.memory()).version;
        await browser.keys("Enter");
        await browser.$(conflict).waitForDisplayed();
        // Checks moved here from TC-011-07 (TASK-011 AC-2, review r1).
        assert.equal((await c.snap()).editing?.value, "Team lead is Binh.", "the input keeps the typed text");
        const mRefused = await c.memory();
        assert.equal(mRefused.version, vBg, "the refused save writes nothing: version unchanged");
        assert.ok(!mRefused.items.some((i) => i.text === "Team lead is Binh."), "the typed text is not stored");
        await browser.$(panelButton("Reload")).click();
        await browser.$(conflict).waitForExist({ reverse: true });
        const s = await c.snap();
        assert.equal(s.editing, null, "the row leaves edit mode");
        assert.ok(s.rows.includes("Facts|Team lead is An.|auto|") && s.rows.some((r) => r.includes("|Bg fact|")), JSON.stringify(s.rows));
        assert.ok(!s.rows.some((r) => r.includes("Team lead is Binh.")), "no Binh");
      } else {
        if (n === 3) await c.fill("#memory-add", "Typed fact");
        await c.addItem("fact", "Bg fact");
        await browser.$(row("Bg fact")).waitForDisplayed();
        if (n === 3) {
          await browser.$(panelButton("Add")).click();
          await browser.$(row("Typed fact")).waitForDisplayed();
        } else {
          await browser.$(rowButton("Pin", "Team lead is An.")).click();
          await browser.$(`${rowButton("Unpin", "Team lead is An.")}[@aria-pressed="true"]`).waitForDisplayed();
        }
        await sleep(500);
        const s = await c.snap();
        assert.equal(s.conflict, "", "no CHANGED");
        if (n === 3) assert.ok(s.rows.some((r) => r.includes("|Typed fact|")) && s.rows.some((r) => r.includes("|Bg fact|")) && meterN(s.meter, 7), JSON.stringify(s));
        else assert.ok(s.rows.includes("Facts|Team lead is An.|auto|pinned"), JSON.stringify(s.rows));
      }
      await c.cancelDialog();
    }));
}

for (const [n, change] of [
  [1, "removed"],
  [2, "merged / changed"],
] as const) {
  test(`TC-006-44 row ${n}: an auto fact being edited is ${change} by a background compaction; saving shows CHANGED and writes nothing`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const f3 = (await c.memory()).items.find((i) => i.text === "Team lead is An.")!.id;
      await browser.$(rowButton("Edit", "Team lead is An.")).click();
      await c.fill(editInput, "Team lead is Binh.");
      // The real compaction (code review M1): SEED-D's pending exchange makes flush_memory run
      // the summarizer, whose reply removes F3 or rewrites it. invoke leaves focus in the row.
      const MERGED = "Team lead is An; deputy is Binh.";
      c.fake({
        mode: "ok",
        ops: n === 1 ? { summary: S0, add: [], update: [], remove: [f3] } : { summary: S0, add: [], update: [{ id: f3, text: MERGED }], remove: [] },
      });
      c.endGiven();
      await invoke(browser, "flush_memory", { botId: c.botId });
      const m1 = await c.waitMem(
        (m) => (n === 1 ? !m.items.some((i) => i.id === f3) : m.items.some((i) => i.id === f3 && i.text === MERGED)),
        "the compaction's change",
      );
      assert.equal(c.sumCount(), 1, "one summarizer run");
      // The rest of the tab refreshes within 2 s (row 1: the meter drops to 4); the row stays in edit mode.
      if (n === 1) await c.poll(async () => meterN((await c.snap()).meter, 4), "the tab to refresh (METER(4))", 2_000);
      else await sleep(1000);
      let s = await c.snap();
      assert.deepEqual([s.editing?.value, s.editing?.kind], ["Team lead is Binh.", "fact"], "still editing with the typed text and kind Fact");
      assert.equal(s.focus, "Memory text", "focus is still in the input");
      assert.equal(s.conflict, "", "CHANGED not yet shown");

      await browser.keys("Enter");
      const conflict = `${panel}//*[@role="alert"][contains(., ${JSON.stringify(CHANGED)})]`;
      await browser.$(conflict).waitForDisplayed();
      assert.ok(await browser.$(panelButton("Reload")).isDisplayed(), "a Reload button");
      assert.equal((await c.snap()).editing?.value, "Team lead is Binh.", "the edit is not silently dropped");
      const m2 = await c.memory();
      assert.equal(m2.version, m1.version, "nothing written: version unchanged");
      assert.ok(!m2.items.some((i) => i.text === "Team lead is Binh."), "no Binh item");

      await browser.$(panelButton("Reload")).click();
      await browser.$(conflict).waitForExist({ reverse: true });
      s = await c.snap();
      assert.equal(s.editing, null, "the row leaves edit mode");
      assert.ok(!s.rows.some((r) => r.includes("Team lead is Binh.")), "no Binh listed");
      if (n === 1) {
        assert.ok(!s.rows.some((r) => r.includes("Team lead is An.")) && !s.rows.some((r) => r.startsWith("Facts|")), JSON.stringify(s.rows));
        assert.ok(meterN(s.meter, 4), `METER(4): ${s.meter}`);
      } else {
        assert.ok(s.rows.includes(`Facts|${MERGED}|auto|`) && !s.rows.some((r) => r.startsWith("Facts|Team lead is An.|")), JSON.stringify(s.rows));
        assert.ok(meterN(s.meter, 5), `METER(5): ${s.meter}`);
      }
      await c.cancelDialog();
    }));
}

// =====================================================================
// Clear History
// =====================================================================

test('TC-006-35: Clear History with the box unchecked saves memory first ("Saving memory…"), then clears; memory is kept', () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.seedD();
    c.fake(SLOW);
    c.endGiven();
    await c.openClear();
    assert.ok(((await browser.$(alert).getText()) as string).includes(CLEAR_MSG));
    assert.equal(await c.clearBox().isSelected(), false, "CLEAR-BOX unchecked");
    await browser.$(alertButton("Clear History")).click();
    await c.poll(
      async () =>
        (await browser.$(alertButton("Saving memory…")).isExisting()) &&
        (await c.isDisabled(alertButton("Saving memory…"))) &&
        !(await c.isDisabled(alertButton("Cancel"))),
      '"Saving memory…" disabled with Cancel enabled',
      1_000,
      50,
    );
    await browser.$(alert).waitForExist({ reverse: true, timeout: 10_000 });
    await c.poll(async () => !(await c.chatText()).includes(QUESTION), "the chat to be cleared", 5_000);
    assert.equal((await c.messages()).length, 0, "the chat is cleared (no stored messages)");
    await c.openMem();
    const s = await c.snap();
    for (const r of SEED_ROWS) assert.ok(s.rows.includes(r), `kept: ${r} in ${JSON.stringify(s.rows)}`);
    assert.equal(c.sumCount(), 1, "SUMCOUNT 1");
    assert.equal(s.summary, REPLY1.summary);
    assert.ok(s.rows.includes("Facts|The user is testing Kbot.|auto|") && meterN(s.meter, 6), "the flush's fact, METER(6)");
    await c.cancelDialog();
  }));

test("TC-006-36 (desktop path): Clear History with the box checked clears without saving and forgets", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.preBotD();
    await c.enter("/remember My manager is Lan");
    await browser.$(`${log}//*[contains(text(), "Remembered: My manager is Lan")]`).waitForDisplayed();
    await c.SEND("hello");
    c.endGiven();
    await c.openClear();
    await c.clearBox().click();
    await browser.$(alertButton("Clear History")).click();
    await browser.$(alert).waitForExist({ reverse: true, timeout: 5_000 });
    await sleep(3000);
    assert.equal(c.sumCount(), 0, "SUMCOUNT 0 after 3 s");
    const m = await c.memory();
    assert.deepEqual([m.summary, m.items], ["", []]);
    assert.equal(c.revisions(), 0, "no revisions");
    const runs = c.chatRuns().length;
    await c.SEND("new start");
    const run = c.chatRuns().slice(runs).at(-1)!;
    assert.ok(!run.args.includes("--resume"), "a NEWSESSION run");
    assert.ok(!sysPrompt(run).includes("My manager is Lan"), short(sysPrompt(run)));
  }));

for (const [n, mode, action] of [
  [1, "fail", "Clear anyway"],
  [2, "fail", "Cancel"],
  [3, "slow", "Cancel while saving"],
] as const) {
  test(`TC-006-38 row ${n}: FAKE-MEM(${mode}), ${action}`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      c.fake(mode === "fail" ? FAIL : SLOW);
      const count = (await c.messages()).length;
      await c.openClear();
      assert.equal(await c.clearBox().isSelected(), false, "CLEAR-BOX unchecked");
      await browser.$(alertButton("Clear History")).click();
      if (mode === "fail") {
        await c.poll(async () => ((await browser.$(alert).getText()) as string).includes("Couldn't save memory: "), '"Couldn\'t save memory: …"', 15_000);
        // TC-006-37 row 3 too: the danger "Clear anyway" and Cancel, the chat kept.
        const buttons = (await browser.execute(() =>
          [...document.querySelectorAll('[role="alertdialog"] button')].map((b) => (b as HTMLElement).innerText.trim() + (/danger/.test(b.className) ? " (danger)" : "")),
        )) as string[];
        assert.ok(buttons.includes("Clear anyway (danger)") && buttons.includes("Cancel"), JSON.stringify(buttons));
        assert.ok(((await browser.$(alert).getText()) as string).includes("Couldn't save memory: Fake summarizer failed"), "the exact error text");
        assert.equal(((await browser.$(alert).getText()) as string).includes("Couldn't update memory"), false);
        assert.ok((await c.chatText()).includes(QUESTION), "the chat is kept while the dialog shows");
        await browser.$(alertButton(action)).click();
        await browser.$(alert).waitForExist({ reverse: true });
        if (n === 1) {
          await c.poll(async () => !(await c.chatText()).includes(QUESTION), "the chat to be cleared", 5_000);
          assert.equal((await c.messages()).length, 0, "the chat is cleared (no stored messages)");
        } else {
          await sleep(500);
          assert.ok((await c.chatText()).includes(QUESTION) && (await c.messages()).length === count, "nothing cleared");
        }
        await c.openMem();
        const s = await c.snap();
        assert.ok(s.summary === S0 && meterN(s.meter, 5), `summary S0, METER(5): ${s.meter}`);
      } else {
        await browser.$(alertButton("Saving memory…")).waitForExist({ timeout: 1_000 });
        await browser.$(alertButton("Cancel")).click();
        await browser.$(alert).waitForExist({ reverse: true, timeout: 1_000 });
        await sleep(5000);
        assert.ok((await c.chatText()).includes(QUESTION) && (await c.messages()).length === count, "5 s later nothing cleared");
        // A.6: the flush that already started finishes in the background.
        await c.waitMem((m) => m.summary === REPLY1.summary, "the background flush");
        await c.openMem();
        const s = await c.snap();
        assert.ok(s.rows.includes("Facts|The user is testing Kbot.|auto|") && meterN(s.meter, 6), JSON.stringify(s));
      }
      await c.cancelDialog();
    }));
}

// =====================================================================
// Memory reaching the model
// =====================================================================

test("TC-006-41: after a keep-memory Clear History, the next new conversation's # Memory has the facts", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.preBotD();
    await c.enter("/remember My manager is Lan, report every Friday");
    await browser.$(`${log}//*[contains(text(), "Remembered: My manager is Lan, report every Friday")]`).waitForDisplayed();
    await c.SEND("hello");
    c.endGiven();
    await c.openClear();
    assert.equal(await c.clearBox().isSelected(), false, "CLEAR-BOX unchecked");
    await browser.$(alertButton("Clear History")).click();
    await browser.$(alert).waitForExist({ reverse: true, timeout: 15_000 });
    assert.equal(c.sumCount(), 1, "the flush ran before the clear");
    // The flush got exactly the pending chat (moved here from memory-ui.test.ts, review m8).
    const body = c.sums()[0].prompt.split("New messages since the last update (oldest first):\n\n")[1];
    assert.equal(body, FLUSH_BODY_41, "the flush's new messages");
    // The empty chat's placeholder reads "Say hello to Memo": look for the message, not the word.
    await c.poll(async () => !(await c.chatText()).includes("Fake reply to: hello") && !(await c.messages()).some((m) => m.text === "hello"), "the chat to be cleared", 5_000);
    const runs = c.chatRuns().length;
    await c.SEND("Who is my manager?");
    const run = c.chatRuns().slice(runs).at(-1)!;
    assert.ok(!run.args.includes("--resume"), "a NEWSESSION run");
    const sp = sysPrompt(run);
    assert.ok(sp.includes("# Memory") && sp.includes("My manager is Lan, report every Friday") && sp.includes("The user is testing Kbot."), short(sp, 1500));
  }));

for (const [n, expect] of [
  [1, 'contains "Office moves to Hall B"'],
  [2, 'contains "Removed:" and "(fact) Old office is Hall A"'],
  [3, 'lists "Office moves to Hall B" under "Removed:"'],
  [4, "is TASK-004's cleared form, without the old fact"],
] as const) {
  test(`TC-006-42 row ${n}: the change reaches the live session's next turn as <memory_update> (${expect})`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.preBotD();
      await c.addItem("fact", "Old office is Hall A");
      await c.addItem("fact", "Desk is 4B");
      await c.SEND("hello");
      const hello = c.chatRuns().at(-1)!;
      const session = at(hello.args, "--session-id") ?? at(hello.args, "--resume");
      assert.ok(sysPrompt(hello).includes("Old office is Hall A") && sysPrompt(hello).includes("Desk is 4B"), "Given: the session starts with both facts");
      const remember = async () => {
        await c.enter("/remember Office moves to Hall B");
        await browser.$(`${log}//*[contains(text(), "Remembered: Office moves to Hall B")]`).waitForDisplayed();
      };
      const del = async (text: string) => {
        await browser.$(rowButton("Delete", text)).click();
        await browser.$(row(text)).waitForExist({ reverse: true });
      };
      if (n === 1) await remember();
      if (n === 2) {
        await c.openMem();
        await del("Old office is Hall A");
        assert.ok(await browser.$(row("Desk is 4B")).isExisting(), "Desk is 4B is kept");
        await c.cancelDialog();
      }
      if (n === 3) {
        await remember();
        await c.SEND("x");
        await c.openMem();
        await browser.$(panelButton("Undo last update")).click();
        await c.status(UNDID);
        await c.waitMem((m) => !m.items.some((i) => i.text === "Office moves to Hall B"), "the /remember fact undone");
        await c.cancelDialog();
      }
      if (n === 4) {
        await c.openMem();
        await del("Old office is Hall A");
        await del("Desk is 4B");
        const m = await c.memory();
        assert.deepEqual([m.summary, m.items], ["", []], "memory is now empty");
        await c.cancelDialog();
      }
      await c.SEND("next");
      const next = c.chatRuns().at(-1)!;
      assert.equal(at(next.args, "--resume"), session, "the same session");
      const blk = memBlock(next.prompt);
      const ok = {
        1: blk.includes("Office moves to Hall B"),
        2: blk.includes("Removed:") && blk.includes("(fact) Old office is Hall A"),
        // Review m7: an "Added:" block would also contain the text; the Undo must arrive as a removal.
        3: blk.includes("Removed:\n- (fact) Office moves to Hall B") && !blk.includes("Added:"),
        4: blk.includes(CLEARED) && !blk.includes("Old office is Hall A"),
      }[n];
      assert.ok(ok, `the block ${expect}: ${JSON.stringify(blk || short(next.prompt))}`);
      await c.SEND("after");
      assert.ok(!c.chatRuns().at(-1)!.prompt.includes("<memory_update>"), "no <memory_update> on the next turn");
    }));
}

// =====================================================================
// TASK-011: no false CHANGED after the user's own edit (AC-1, AC-3, AC-4).
// AC-2 (a real background change still conflicts) is TC-006-34 row 2 and
// TC-006-44. Desktop writes take ms, so the in-flight window is made real by
// holding SQLite's write lock (`heldBurst`) or by delaying the tab's memory
// IPC (`slowMemoryWrites`, the desktop form of the mock's ?memwrite=slow).
// A MutationObserver in the page records every CHANGED banner and red error
// line for the whole case, so a banner that shows and goes again still fails.
// =====================================================================

const A11 = "Team lead is An.";
const B11 = "Use Postgres for the reporting DB.";
const A11_NEW = "Team lead is Binh.";
const B11_NEW = "Use MySQL for the reporting DB.";
/** The open edit input of the row that was showing `text`. */
const editingInput = (text: string) => `${panel}//li[@aria-label=${JSON.stringify(`Editing ${text}`)}]//input[@aria-label="Memory text"]`;

/** Starts watching the Memory tab; the returned function stops and returns what was seen. */
async function watchConflicts(c: Case) {
  await c.browser.execute((changed: string) => {
    const seen = { banner: 0, danger: [] as string[] };
    const check = () => {
      const p = document.querySelector('[role="dialog"] [role="tabpanel"][aria-label="Memory"]');
      if (!p) return;
      if ([...p.querySelectorAll("[role=alert]")].some((a) => (a.textContent ?? "").includes(changed))) seen.banner++;
      for (const d of p.querySelectorAll("p.text-danger, :scope > p[role=alert]")) {
        const t = (d.textContent ?? "").trim();
        if (t && !seen.danger.includes(t)) seen.danger.push(t);
      }
    };
    const mo = new MutationObserver(check);
    mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    const iv = setInterval(check, 20);
    check();
    (window as unknown as { __kbotStopWatch: () => typeof seen }).__kbotStopWatch = () => {
      mo.disconnect();
      clearInterval(iv);
      check();
      return seen;
    };
  }, CHANGED);
  return async () =>
    (await c.browser.execute(() => (window as unknown as { __kbotStopWatch: () => unknown }).__kbotStopWatch())) as { banner: number; danger: string[] };
}

/** Clicks a fact's pencil and types `value` into that row's input (focus stays there). */
async function editFact(c: Case, text: string, value: string) {
  await c.browser.$(rowButton("Edit", text)).click();
  await c.fill(editingInput(text), value);
}

/** The tag ("you" / "auto") of the listed row with `text`, if any. */
const tagOf = (s: Snap, text: string) => s.rows.find((r) => r.split("|")[1] === text)?.split("|")[2];

/** Waits until both rows show their new texts with tag `you` and no row is in edit mode. */
async function waitSavedAsYou(c: Case, texts: string[]) {
  await c.poll(async () => {
    const s = await c.snap();
    return s.editing === null && texts.every((t) => tagOf(s, t) === "you");
  }, `${JSON.stringify(texts)} saved with tag you`, 5_000, 50).catch(async (err) => {
    throw new Error(`${err.message}: ${JSON.stringify((await c.snap()).rows)}`);
  });
}

test("TC-011-02 (TC-2): fact A saves on blur when B's pencil is clicked, then B + Enter: both save, no CHANGED", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.seedD();
    await c.openMem();
    const v = (await c.memory()).version;
    const stop = await watchConflicts(c);
    await editFact(c, A11, A11_NEW); // no Enter
    // A mouse click on B's pencil: mousedown moves focus off A's input (A saves on blur), then click.
    await browser.execute((el: HTMLElement) => {
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      (document.activeElement as HTMLElement | null)?.blur();
      el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      el.click();
    }, await browser.$(rowButton("Edit", B11)));
    await c.fill(editingInput(B11), B11_NEW);
    await browser.keys("Enter");
    await waitSavedAsYou(c, [A11_NEW, B11_NEW]);
    await sleep(500);
    const seen = await stop();
    assert.deepEqual(seen, { banner: 0, danger: [] }, "no CHANGED banner and no error line at any point");
    const m = await c.memory();
    assert.equal(m.version, v + 2, "both writes stored: version V + 2");
    assert.ok(m.items.some((i) => i.text === A11_NEW) && m.items.some((i) => i.text === B11_NEW), JSON.stringify(items(m)));
    await c.cancelDialog();
  }));

/**
 * Holds SQLite's write lock so the tab's fact edit waits (busy_timeout is 5 s).
 * The app's command then blocks its main thread, but the page keeps running, so
 * the second action happens while the first write is still in flight, as with
 * the mock's `?memwrite=slow`. `release` commits, which lets the held write run.
 */
function holdWrites(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, "kbot.db"));
  db.exec("BEGIN IMMEDIATE");
  return {
    release: () => db.exec("COMMIT"),
    close: () => db.close(),
  };
}

type Then = "edit" | "undo";

/**
 * With the database held: edits fact A + Enter, then at once `then` (edit fact
 * B + Enter, or click Undo), all in one page script with real clicks, input and
 * keydown events. Releases the lock after 1 s and returns when (in the page's
 * clock) each step ran, and when the lock went.
 */
async function heldBurst(c: Case, then: Then) {
  const hold = holdWrites(c.dataDir);
  try {
    const burst = c.browser.execute(
      async (then: Then, a: string, a2: string, b: string, b2: string) => {
        const panel = () => document.querySelector('[role="dialog"] [role="tabpanel"][aria-label="Memory"]') as HTMLElement;
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const byLabel = (label: string) => panel().querySelector(`button[aria-label="${CSS.escape(label)}"]`) as HTMLButtonElement;
        const byText = (text: string) => [...panel().querySelectorAll("button")].find((x) => (x.textContent ?? "").trim() === text) as HTMLButtonElement;
        // A mouse click: mousedown moves focus (an open input blurs), then click.
        const click = (el: HTMLElement) => {
          el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
          el.focus();
          el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
          el.click();
        };
        const type = async (el: HTMLInputElement, value: string) => {
          el.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          await sleep(30); // let React render the typed value before the key
        };
        const enter = (el: HTMLElement) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
        const editRow = async (text: string, value: string) => {
          click(byLabel(`Edit ${text}`));
          const sel = `li[aria-label="${CSS.escape(`Editing ${text}`)}"] input[aria-label="Memory text"]`;
          const end = performance.now() + 3_000;
          let input: HTMLInputElement | null = null;
          while (!(input = panel().querySelector(sel)) && performance.now() < end) await sleep(10);
          if (!input) throw new Error(`no edit input for ${text}`);
          await type(input, value);
          enter(input);
        };
        await editRow(a, a2);
        const firstAt = Date.now();
        let undoDisabled: boolean | null = null;
        if (then === "edit") await editRow(b, b2);
        else {
          const undo = byText("Undo last update");
          undoDisabled = undo.disabled;
          click(undo);
        }
        return { firstAt, thenAt: Date.now(), undoDisabled };
      },
      then,
      A11,
      A11_NEW,
      B11,
      B11_NEW,
    );
    // The page's answer only comes back once the app's main thread is free.
    await sleep(1_000);
    const releasedAt = Date.now();
    hold.release();
    const r = { ...(await burst), releasedAt };
    assert.ok(r.thenAt < releasedAt, `the second action ran while the first write was held: ${JSON.stringify(r)}`);
    return r;
  } finally {
    hold.close();
  }
}

for (const [id, tc, then, step] of [
  ["TC-011-01", "TC-1", "edit", "edit fact B + Enter"],
  ["TC-011-03", "TC-3", "undo", "click Undo"],
] as const) {
  test(`${id} held (${tc}): Enter on fact A, then while A's write is in flight ${step}: no CHANGED`, () =>
    withApp(async (c) => {
      await c.seedD();
      await c.openMem();
      const v = (await c.memory()).version;
      assert.equal((await c.snap()).ctl.undo?.disabled, false, "Undo enabled (SEED-D steps)");
      const stop = await watchConflicts(c);
      const r = await heldBurst(c, then);
      if (then === "edit") await waitSavedAsYou(c, [A11_NEW, B11_NEW]);
      else {
        assert.equal(r.undoDisabled, false, "Undo was enabled when clicked");
        await c.status(UNDID);
        await c.poll(async () => tagOf(await c.snap(), A11) !== undefined, `"${A11}" listed again`, 5_000, 50);
      }
      await sleep(500);
      const seen = await stop();
      assert.deepEqual(seen, { banner: 0, danger: [] }, `no CHANGED banner and no error line at any point: ${JSON.stringify(r)}`);
      const m = await c.memory();
      assert.equal(m.version, v + 2, "both writes stored: version V + 2");
      if (then === "edit") {
        assert.deepEqual(
          m.items.filter((i) => [A11_NEW, B11_NEW].includes(i.text)).map((i) => `${i.text}|${i.source}`).sort(),
          [`${B11_NEW}|user`, `${A11_NEW}|user`].sort(),
        );
      } else {
        const s = await c.snap();
        assert.equal(s.status, UNDID);
        assert.ok(!s.rows.some((x) => x.includes(A11_NEW)), JSON.stringify(s.rows));
        assert.ok(m.items.some((i) => i.text === A11) && !m.items.some((i) => i.text === A11_NEW), JSON.stringify(items(m)));
      }
      await c.cancelDialog();
    }));
}

// TC-4 on desktop uses plain WebDriver steps: the held lock above can't hold
// a pin or an add (their transaction reads before it writes, so a lock taken
// from outside fails them at once with "database is locked"; the app itself
// has one connection). So these rows are a UI smoke test of the new return
// path, not the AC-4 guard: the in-flight race is proven on Mock-slow.
for (const [n, action] of [
  [1, "pin fact A"],
  [2, "delete fact A"],
  [3, 'add "Deploy Friday"'],
] as const) {
  test(`TC-011-04 row ${n} (TC-4, desktop smoke; race proven on Mock-slow): ${action}, then at once edit fact B: both save, no CHANGED`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const v = (await c.memory()).version;
      const stop = await watchConflicts(c);
      if (n === 1) await browser.$(rowButton("Pin", A11)).click();
      else if (n === 2) await browser.$(rowButton("Delete", A11)).click();
      else {
        await c.fill("#memory-add", "Deploy Friday");
        await browser.$(panelButton("Add")).click();
      }
      await editFact(c, B11, B11_NEW); // no wait for the first write
      await browser.keys("Enter");
      await waitSavedAsYou(c, [B11_NEW]);
      if (n === 1) await browser.$(`${rowButton("Unpin", A11)}[@aria-pressed="true"]`).waitForDisplayed();
      else if (n === 2) await browser.$(row(A11)).waitForExist({ reverse: true });
      else await browser.$(row("Deploy Friday")).waitForDisplayed();
      await sleep(500);
      const seen = await stop();
      assert.deepEqual(seen, { banner: 0, danger: [] }, "no CHANGED banner and no error line at any point");
      const m = await c.memory();
      assert.equal(m.version, v + 2, "both writes stored: version V + 2");
      assert.equal(m.items.find((i) => i.text === B11_NEW)?.source, "user");
      if (n === 1) assert.equal(m.items.find((i) => i.text === A11)?.pinned, true);
      if (n === 2) assert.ok(!m.items.some((i) => i.text === A11));
      if (n === 3) assert.ok(m.items.some((i) => i.text === "Deploy Friday"));
      await c.cancelDialog();
    }));
}

/**
 * Delays every memory write the tab sends by `ms` before it reaches the app,
 * the desktop form of the mock's `?memwrite=slow`. invoke() is read-only on
 * __TAURI_INTERNALS__, but its IPC goes through fetch, so fetch is wrapped.
 * Each call is logged in `window.__memCalls` (command, start, end, error).
 */
async function slowMemoryWrites(c: Case, ms: number) {
  await c.browser.execute((ms: number) => {
    const w = window as unknown as { __memCalls: { cmd: string; start: number; end: number; error: boolean }[] };
    w.__memCalls = [];
    const fetch0 = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const cmd = /(add_memory_item|update_memory_item|delete_memory_item|set_memory_summary|undo_memory)/.exec(url)?.[1];
      if (!cmd) return fetch0(input, init);
      const call = { cmd, start: Date.now(), end: 0, error: false };
      w.__memCalls.push(call);
      return new Promise((r) => setTimeout(r, ms))
        .then(() => fetch0(input, init))
        .then((r) => {
          call.end = Date.now();
          // A command error comes back as a response marked "Tauri-Response: error".
          call.error = !r.ok || r.headers.get("Tauri-Response") === "error";
          return r;
        });
    };
  }, ms);
}

// Review r1 Major: B's save is queued behind A's; when A lands, `adopt` rebases
// the open edit B. A blur or a second Enter on B while B's own save is still in
// flight must not send a second save (it would carry the old start and be
// refused with a false CHANGED).
// The e2e page is hidden (see runFrames in app.ts), so WebKit throttles its
// timers to about once a second: a 100 ms sleep in the page can take 1 s. The
// writes are held 3 s (not 1 s) and the page waits on DOM changes, not sleeps,
// so "after A is saved and before B is" still holds with that throttling.
const SLOW_WRITE_MS = 3_000;
for (const [n, how] of [
  [1, "click outside B"],
  [2, "press Enter in B again"],
] as const) {
  test(`TC-011-01 slow IPC row ${n} (TC-1, review r1 Major): A + Enter, B + Enter (queued), then ${how} after A is saved and before B is: B saved, no CHANGED`, () =>
    withApp(async (c) => {
      const { browser } = c;
      await c.seedD();
      await c.openMem();
      const v = (await c.memory()).version;
      await slowMemoryWrites(c, SLOW_WRITE_MS);
      const stop = await watchConflicts(c);
      const r = (await browser.execute(
        async (how: number, a: string, a2: string, b: string, b2: string) => {
          const panel = () => document.querySelector('[role="dialog"] [role="tabpanel"][aria-label="Memory"]') as HTMLElement;
          const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
          const calls = () => (window as unknown as { __memCalls: { cmd: string; end: number }[] }).__memCalls;
          const click = (el: HTMLElement) => {
            el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
            el.focus();
            el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
            el.click();
          };
          const enter = (el: HTMLElement) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
          // Checked on every DOM change (timers are throttled in the hidden page).
          const until = (ok: () => unknown, what: string, ms = 10_000) =>
            new Promise<unknown>((resolve, reject) => {
              const first = ok();
              if (first) return resolve(first);
              const done = (v: unknown) => {
                obs.disconnect();
                clearTimeout(timer);
                resolve(v);
              };
              const obs = new MutationObserver(() => {
                const v = ok();
                if (v) done(v);
              });
              obs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
              const timer = setTimeout(() => {
                obs.disconnect();
                const v = ok();
                if (v) resolve(v);
                else reject(new Error(`timed out waiting for ${what}`));
              }, ms);
            });
          const inputOf = (text: string) =>
            panel().querySelector(`li[aria-label="${CSS.escape(`Editing ${text}`)}"] input[aria-label="Memory text"]`) as HTMLInputElement | null;
          const editRow = async (text: string, value: string) => {
            click(panel().querySelector(`button[aria-label="${CSS.escape(`Edit ${text}`)}"]`) as HTMLElement);
            const input = (await until(() => inputOf(text), `the edit input of ${text}`)) as HTMLInputElement;
            input.focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            await sleep(30); // let React render the typed value before the key
            enter(input);
            return input;
          };
          /** A listed (not editing) row showing `text` with tag `tag`. */
          const listed = (text: string, tag: string) =>
            [...panel().querySelectorAll("ul[aria-label] > li")].some(
              (li) =>
                !(li.getAttribute("aria-label") ?? "").startsWith("Editing ") &&
                ((li.querySelector("p") as HTMLElement | null)?.innerText ?? "").trim() === text &&
                ((li.querySelector("span[title]") as HTMLElement | null)?.innerText ?? "").trim() === tag,
            );
          const t0 = Date.now();
          await editRow(a, a2);
          const inputB = await editRow(b, b2); // queued behind A's write
          await until(() => listed(a2, "you"), "A saved with tag you");
          const aSavedAt = Date.now() - t0;
          await sleep(100);
          const bOpen = inputB.isConnected && inputB.value === b2;
          const bPending = calls().filter((x) => x.cmd === "update_memory_item").length === 2 && calls()[1].end === 0;
          if (how === 1) {
            const title = panel().querySelector("p") as HTMLElement;
            title.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
            (document.activeElement as HTMLElement | null)?.blur();
            title.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
            title.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          } else enter(inputB);
          const actedAt = Date.now() - t0;
          return { aSavedAt, actedAt, bOpen, bPending };
        },
        n,
        A11,
        A11_NEW,
        B11,
        B11_NEW,
      )) as { aSavedAt: number; actedAt: number; bOpen: boolean; bPending: boolean };
      assert.ok(r.bOpen && r.bPending, `acted on B after A was saved and while B's own save was in flight: ${JSON.stringify(r)}`);
      await waitSavedAsYou(c, [A11_NEW, B11_NEW]);
      await sleep(SLOW_WRITE_MS + 500); // a second save of B would come back within its delay
      const seen = await stop();
      const calls = (await browser.execute(() => (window as unknown as { __memCalls: unknown }).__memCalls)) as { cmd: string; error: boolean }[];
      assert.deepEqual(seen, { banner: 0, danger: [] }, `no CHANGED banner and no error line at any point: ${JSON.stringify({ r, calls })}`);
      assert.deepEqual(
        calls.map((x) => `${x.cmd}${x.error ? " (error)" : ""}`),
        ["update_memory_item", "update_memory_item"],
        "one save for A and one for B, no second (stale) save of B",
      );
      const m = await c.memory();
      assert.equal(m.version, v + 2, "both writes stored: version V + 2");
      assert.deepEqual(
        m.items.filter((i) => [A11_NEW, B11_NEW].includes(i.text)).map((i) => `${i.text}|${i.source}`).sort(),
        [`${B11_NEW}|user`, `${A11_NEW}|user`].sort(),
      );
      await c.cancelDialog();
    }));
}
