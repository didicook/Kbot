// Memory compaction (TASK-005): the P1 cases of `e2e-cases.md` (TC-005-01,
// 04, 06, 09, 10, 21, 25, 29), run on the desktop build with fake-claude.
// `memory-compact.test.ts` holds the developer's smoke tests; these follow
// the cases exactly: a bot onboarded through "Chat with me" (PRE-BOT-C), the
// case's own replies (REPLY-1, REPLY-2F, REPLY-AC3) and its counts.
//
// Every case launches its own app with KBOT_MEMORY_AUTO=1. The summarizer is
// fake-claude's memory branch, set through the FAKE_CLAUDE_MEMORY file
// ({mode, delayMs, holdFile, ops}); `hold: true` in a case's fake config
// holds the summarizer until the case calls release(), so no assert depends
// on a run ending inside a fixed delay. Every run is logged to
// FAKE_CLAUDE_PROMPTS. Memory
// has no UI yet (TASK-006), so the cases read it through the commands.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, NOOP_SUMMARIZER, send, waitForRunEnd, waitForText } from "./app.ts";

// ---------- exact texts (e2e-cases.md) ----------
const MARKER = "You keep the long-term memory of a bot in Kbot.";
const RO_HEAD = "Facts the user keeps (read-only)";
const ERR_RE = /^Couldn't update memory: .+$/;
const TIMEOUT = "Couldn't update memory: it took longer than 60 seconds.";
const BUSY = "Wait for the current reply to finish";
const INTRO =
  "What you remember from earlier conversations with this user. It can be out of date: if the user says otherwise, the user is right.";
const REPLY1 = {
  summary: "User is testing Kbot memory.",
  add: [{ kind: "fact", text: "The user is testing Kbot.", importance: 2 }],
  update: [],
  remove: [],
};
const REPLY2F = {
  summary: "User keeps two facts.",
  add: [
    { kind: "fact", text: "Project codename is Falcon.", importance: 2 },
    { kind: "decision", text: "Reports go out on Friday.", importance: 2 },
  ],
  update: [],
  remove: [],
};
const replyAC3 = (U: string, A: string, B: string) => ({
  summary: "User tried to change kept facts.",
  add: [{ kind: "decision", text: "Team lead is An.", importance: 2 }],
  update: [
    { id: U, text: "Always answer in English." },
    { id: A, text: "Project codename is Eagle." },
    { id: B, text: "Reports go out on Monday." },
  ],
  remove: [U, A],
});
const ONBOARDING = ["Help me plan my week", "Work and gym", "Describe what I should do", "A few quick questions"];
const A8000 = "a".repeat(8000);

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
  importance?: number;
  archivedAt?: number | null;
}
interface Memory {
  summary: string;
  version: number;
  watermarkAt: number | null;
  updatedAt: number | null;
  items: Item[];
  error: string | null;
}
interface Message {
  id: string;
  createdAt: number;
  type: string;
  text?: string;
  job?: boolean;
}
interface Exchange {
  m: Message;
  r: Message;
}

// ---------- prompt helpers ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sysPrompt = (r: Run) => at(r.args, "--system-prompt") ?? "";
const isSummarizer = (r: Run) => sysPrompt(r).startsWith(MARKER);
const countLines = (s: string, prefix: string) => s.split("\n").filter((l) => l.startsWith(prefix)).length;
/** MSGSEC: the pending messages part of a summarizer prompt (its first line "Bot: {name}. Today: …" is outside it). */
const NEW_MESSAGES = "New messages since the last update (oldest first):\n\n";
const msgsec = (p: string) => (p.includes(NEW_MESSAGES) ? p.slice(p.indexOf(NEW_MESSAGES) + NEW_MESSAGES.length) : "");
/** CUT(x): 1,500 chars, then "…". */
const cut = (t: string) => ([...t].length > 1500 ? [...t].slice(0, 1500).join("") + "…" : t);
const block = (m: Message) => `${m.type === "user" ? "User" : m.job ? "Bot (scheduled job)" : "Bot"}: ${cut(m.text ?? "")}`;
const RENDER = (ms: Message[]) => ms.map(block).join("\n\n");
const pairs = (ex: Exchange[]) => ex.flatMap((e) => [e.m, e.r]);
const memEmpty = (m: Memory) => m.summary === "" && m.items.length === 0 && m.version === 0 && m.watermarkAt === null;
const short = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…(+${s.length - n})` : s);

const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/**
 * Calls a Tauri command from the window; rejects with its exact error text.
 * The error comes back as `failed`, not `error`: WebDriver reads a result with
 * an `error` key as a failed command and retries it, which would run a
 * failing flush several times (dev-notes deviation 8).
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

/**
 * Launches the app in a new data folder, runs `body` with the case's helpers,
 * then closes the app and removes the folder.
 */
async function withApp(body: (c: Case) => Promise<void>, fake: object = { mode: "ok", ops: REPLY1 }) {
  const c = await open(fake);
  try {
    await body(c);
  } finally {
    await c.close();
  }
}

type Case = Awaited<ReturnType<typeof open>>;

async function open(fake: object) {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const memoryFile = join(dataDir, "fake-memory.json");
  const holdFile = join(dataDir, "summarizer-release");
  /** `{hold: true}` becomes fake-claude's `holdFile`: the summarizer answers once release() has run. */
  const writeFake = (fake: object) => {
    const { hold, ...conf } = fake as { hold?: boolean };
    writeFileSync(memoryFile, JSON.stringify(hold ? { ...conf, holdFile } : conf));
  };
  writeFake(fake);
  let session: Awaited<ReturnType<typeof launch>>;
  try {
    session = await launch(dataDir, { KBOT_MEMORY_AUTO: "1", FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_MEMORY: memoryFile });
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
      return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number | null>[];
    } finally {
      db.close();
    }
  };
  let name = "";
  let botId = "";
  let base = 0;

  const c = {
    browser,
    query,
    get name() {
      return name;
    },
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
    fake: (conf: object) => writeFake(conf),
    /** Lets a held summarizer (`hold: true`) answer. */
    release: () => writeFileSync(holdFile, ""),
    /** SUMCALLs since the end of the Given. */
    sums: () => runs().filter(isSummarizer).slice(base),
    chatRuns: () => runs().filter((r) => !r.args.includes("--json-schema")),
    memory: () => invoke<Memory>(browser, "bot_memory", { botId }),
    flush: () => invoke<null>(browser, "flush_memory", { botId }),
    messages: () => invoke<Message[]>(browser, "get_messages", { botId }),
    said: async () => (await c.messages()).filter((x) => x.type === "user" || x.type === "agent"),
    revisions: () => query("SELECT reason FROM bot_memory_revisions WHERE bot_id = ?", botId).map((r) => r.reason),
    config: () => JSON.parse(String(query("SELECT config FROM bots WHERE id = ?", botId)[0].config)) as Record<string, unknown>,
    saveConfig: (patch: Record<string, unknown>) => invoke(browser, "update_bot_config", { botId, config: { ...c.config(), ...patch } }),
    /** The chat's messages only (not the composer's "/" menu, which can list /memory). */
    chatText: async () =>
      (await browser.execute(
        () => (document.querySelector('[role="log"][aria-label="Messages"]') ?? document.querySelector("main") ?? document.body).innerText,
      )) as string,
    bodyText: async () => (await browser.execute(() => document.body.innerText)) as string,

    /** PRE-BOT-C: New bot, onboarding through "Chat with me" until "Setup complete"; memory empty. */
    async preBotC(botName: string) {
      name = botName;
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
      assert.ok(memEmpty(m), `Given: memory is empty after onboarding: ${JSON.stringify(m)}`);
    },

    /** End of a Given: EVENTS starts (empty) and SUMCOUNT counts from here. */
    async endGiven() {
      await browser.execute(async () => {
        type W = {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args: object) => Promise<unknown>;
            transformCallback: (cb: (e: { payload: unknown }) => void) => number;
          };
          __e2eEvents?: unknown[];
          __e2eListening?: boolean;
        };
        const w = window as unknown as W;
        w.__e2eEvents = [];
        if (w.__e2eListening) return;
        w.__e2eListening = true;
        await w.__TAURI_INTERNALS__.invoke("plugin:event|listen", {
          event: "kbot://memory",
          target: { kind: "Any" },
          handler: w.__TAURI_INTERNALS__.transformCallback((e) => w.__e2eEvents!.push(e.payload)),
        });
      });
      base = runs().filter(isSummarizer).length;
    },
    events: async () => (await browser.execute(() => (window as unknown as { __e2eEvents: unknown[] }).__e2eEvents)) as unknown[],
    clearEvents: () => browser.execute(() => void ((window as unknown as { __e2eEvents: unknown[] }).__e2eEvents = [])),
    /**
     * EVENTS once `n` have arrived: the event is emitted after the write, so
     * it can come a little after bot_memory shows the new version. Polls up
     * to 3 s, then waits 300 ms more so an extra event would still be seen.
     */
    async waitEvents(n: number) {
      await c.poll(async () => (await c.events()).length >= n, `${n} kbot://memory event(s)`, 3000);
      await sleep(300);
      return c.events();
    },

    /**
     * Starts recording, with a MutationObserver, the most typing indicators
     * (`[data-testid="typing"]`, ChatView's Typing) and Stop buttons the
     * window has shown at once, so a short appearance between polls counts.
     */
    watchUi: () =>
      browser.execute(() => {
        type W = { __e2eUi?: { typing: number; stop: number }; __e2eUiObserver?: MutationObserver };
        const w = window as unknown as W;
        w.__e2eUiObserver?.disconnect();
        const ui = (w.__e2eUi = { typing: 0, stop: 0 });
        const look = () => {
          ui.typing = Math.max(ui.typing, document.querySelectorAll('[data-testid="typing"]').length);
          ui.stop = Math.max(ui.stop, document.querySelectorAll('button[aria-label="Stop"]').length);
        };
        look();
        w.__e2eUiObserver = new MutationObserver(look);
        w.__e2eUiObserver.observe(document.body, { childList: true, subtree: true, attributes: true });
      }),
    /** The most typing indicators and Stop buttons seen at once since watchUi(). */
    uiSeen: async () => {
      const seen = (await browser.execute(() => {
        const ui = (window as unknown as { __e2eUi: { typing: number; stop: number } }).__e2eUi;
        return { ...ui, typingNow: document.querySelectorAll('[data-testid="typing"]').length };
      })) as { typing: number; stop: number; typingNow: number };
      return { typing: Math.max(seen.typing, seen.typingNow), stop: seen.stop };
    },

    /** SEND(x): sends, waits until the run has ended, and returns the user message and the reply as stored. */
    async SEND(text: string): Promise<Exchange> {
      const before = (await c.said()).length;
      if (text.length > 200) {
        // 8,000 keystrokes through WebDriver are slow: set the value the way React reads it.
        await browser.execute(
          (sel: string, value: string) => {
            const ta = document.querySelector(sel) as HTMLTextAreaElement;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, value);
            ta.dispatchEvent(new Event("input", { bubbles: true }));
          },
          `textarea[placeholder="Message ${name}"]`,
          text,
        );
        await browser.$('button[aria-label="Send"]').click();
      } else {
        await send(browser, name, text);
      }
      let pair: Message[] = [];
      await browser.waitUntil(
        async () => {
          pair = (await c.said()).slice(before);
          return pair.length >= 2 && pair.at(-1)!.type === "agent";
        },
        { timeout: 15_000, interval: 100, timeoutMsg: `no reply to ${short(text, 30)}` },
      );
      await waitForText(browser, (pair.at(-1)!.text ?? "").slice(0, 40));
      // fake-claude streams 8 chars per 20 ms: the reply to 8,000 chars takes ~20 s.
      await waitForRunEnd(browser, text.length > 200 ? 60_000 : 15_000);
      // A reply is stored while it streams: read it again now that the run has ended.
      const ids = new Set(pair.map((x) => x.id));
      await sleep(150);
      pair = (await c.said()).filter((x) => ids.has(x.id));
      return { m: pair[0], r: pair.at(-1)! };
    },

    /** WAITMEM: polls bot_memory every 250 ms until `ok` holds; fails after 10 s. */
    async waitMem(ok: (m: Memory) => boolean, what: string, ms = 10_000) {
      const end = Date.now() + ms;
      for (;;) {
        const m = await c.memory();
        if (ok(m)) return m;
        if (Date.now() > end) throw new Error(`WAITMEM(${what}) timed out: ${JSON.stringify(m)}`);
        await sleep(250);
      }
    },

    /** Polls `ok` every 250 ms; fails after `ms`. */
    async poll(ok: () => Promise<boolean> | boolean, what: string, ms = 10_000) {
      const end = Date.now() + ms;
      for (;;) {
        if (await ok()) return;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(250);
      }
    },
  };
  return c;
}

/** SETTLE: long enough for a background compaction to have started. */
const SETTLE = () => sleep(3000);

/** No chat text about memory (no "Couldn't update memory" bubble or other memory text). */
async function assertNoMemoryText(c: Case, label: string) {
  const txt = await c.chatText();
  assert.ok(!/Couldn't update memory|memory/i.test(txt), `${label}: memory text in the chat: ${short(txt)}`);
}

test("TC-005-01: after the 5th reply (10 messages) memory updates in the background with one Haiku call", () =>
  withApp(async (c) => {
    await c.preBotC("Compact Bot");
    await c.endGiven();
    const ex: Exchange[] = [];
    for (let n = 1; n <= 4; n++) ex.push(await c.SEND(`m${n}`));
    await SETTLE();
    assert.equal(c.sums().length, 0, "8 messages: no summarizer call");
    const m4 = await c.memory();
    assert.ok(memEmpty(m4), `memory unchanged: ${JSON.stringify(m4)}`);
    assert.deepEqual(await c.events(), []);

    const before = Date.now();
    ex.push(await c.SEND("m5"));
    const m = await c.waitMem((m) => m.version === 1, "version === 1");
    assert.equal(m.summary, "User is testing Kbot memory.");
    assert.deepEqual(
      m.items.map((i) => ({ kind: i.kind, text: i.text, source: i.source, pinned: i.pinned, importance: i.importance })),
      [{ kind: "fact", text: "The user is testing Kbot.", source: "auto", pinned: false, importance: 2 }],
    );
    assert.equal(m.watermarkAt, ex[4].r.createdAt, "watermarkAt = r5");
    assert.ok((m.updatedAt ?? 0) >= before - 5 && (m.updatedAt ?? 0) > (m4.updatedAt ?? 0), `updatedAt ${m.updatedAt} is after the EXCH(5) step`);
    assert.deepEqual(c.revisions(), ["auto"]);
    assert.deepEqual(await c.waitEvents(1), [{ botId: c.botId }]);

    const sums = c.sums();
    assert.equal(sums.length, 1, "SUMCOUNT");
    const [s] = sums;
    assert.ok(s.args.includes("-p"));
    assert.equal(at(s.args, "--model"), "claude-haiku-5-5");
    assert.equal(at(s.args, "--effort"), "low");
    assert.ok(at(s.args, "--json-schema"));
    assert.ok(!s.args.includes("--resume"));
    const sp = sysPrompt(s);
    assert.ok(sp.startsWith(MARKER) && !sp.includes("# Memory") && !sp.includes(INTRO) && !sp.includes("<memory_update>"), short(sp));
    assert.ok(s.prompt.includes(RENDER(pairs(ex))), `RENDER(m1 … r5) in: ${short(s.prompt, 2000)}`);
    for (const t of ONBOARDING) assert.ok(!s.prompt.includes(t), `onboarding text "${t}" reached the summarizer`);
    const sec = msgsec(s.prompt);
    assert.equal(countLines(sec, "User: "), 5);
    assert.equal(countLines(sec, "Bot: "), 5);

    const since = (await c.said()).filter((x) => x.createdAt >= ex[0].m.createdAt);
    assert.deepEqual(
      since.map((x) => x.text),
      pairs(ex).map((x) => x.text),
      "the chat holds exactly m1 … r5",
    );
    await assertNoMemoryText(c, "TC-005-01");
  }));

test("TC-005-04: the user can send the next message while memory updates, and that exchange is left pending", () =>
  withApp(
    async (c) => {
      await c.preBotC("Busy Bot");
      const ex: Exchange[] = [];
      for (let n = 1; n <= 4; n++) ex.push(await c.SEND(`m${n}`));
      await c.endGiven();
      ex.push(await c.SEND("m5"));
      // The summarizer is held (hold: true) until release() below, so it is
      // still running during all of m6, however slow the machine is.
      await c.poll(() => c.sums().length === 1, "the summarizer call for m1 … r5 has started");

      // Control: m6's own run shows the typing indicator and Stop, so the
      // selectors below match the real elements and the "none" check can fail.
      await c.watchUi();
      ex.push(await c.SEND("m6"));
      const during = await c.uiSeen();
      assert.ok(during.typing >= 1, `control: [data-testid="typing"] shown during m6's run: ${JSON.stringify(during)}`);
      assert.ok(during.stop >= 1, `control: Stop shown during m6's run: ${JSON.stringify(during)}`);
      const body = await c.bodyText();
      assert.ok(!body.includes(BUSY), "no BUSY text");
      assert.ok(body.includes(ex[5].r.text!), "r6 shown");
      assert.equal((await c.memory()).version, 0, "the summarizer is still waiting when r6 shows");
      assert.equal(c.sums().length, 1, "still the one summarizer call");

      // From r6 until version 1: the bot is never running, no Stop, no typing indicator.
      await c.watchUi();
      const running: string[][] = [];
      for (let k = 0; k < 8; k++) {
        running.push(await invoke<string[]>(c.browser, "running_bots"));
        await sleep(250);
      }
      assert.equal((await c.memory()).version, 0, "still held after 2 s of checks");
      c.release();
      const m = await c.waitMem((m) => m.version === 1, "version === 1");
      running.push(await invoke<string[]>(c.browser, "running_bots"));
      const after = await c.uiSeen();
      assert.ok(
        running.every((r) => !r.includes(c.botId)),
        `running_bots while the summarizer ran: ${JSON.stringify(running)}`,
      );
      assert.deepEqual(after, { typing: 0, stop: 0 }, "no typing indicator and no Stop while the summarizer ran");
      assert.equal(m.watermarkAt, ex[4].r.createdAt, "watermarkAt = r5, not r6");
      assert.equal(c.sums().length, 1, "SUMCOUNT");
      const p = c.sums()[0].prompt;
      assert.ok(p.includes(RENDER(pairs(ex.slice(0, 5)))), `RENDER(m1 … r5) in: ${short(p, 2000)}`);
      assert.ok(!p.includes("User: m6"));

      await SETTLE();
      assert.equal(c.sums().length, 1, "no compaction after r6 (2 pending)");
      await c.flush();
      assert.equal(c.sums().length, 2, "the flush makes call 2");
      const p2 = c.sums()[1].prompt;
      assert.ok(p2.includes(RENDER([ex[5].m, ex[5].r])), short(p2, 2000));
      assert.equal(countLines(msgsec(p2), "User: "), 1);
      assert.equal(countLines(msgsec(p2), "Bot: "), 1);
      assert.equal((await c.memory()).watermarkAt, ex[5].r.createdAt, "watermarkAt = r6");
    },
    { mode: "ok", ops: REPLY1, hold: true },
  ));

test("TC-005-06: an update or remove of a user or pinned fact is ignored, while the rest of the reply is applied", () =>
  withApp(
    async (c) => {
      await c.preBotC("Keeper Bot");
      const U = await invoke<Item>(c.browser, "add_memory_item", {
        botId: c.botId,
        kind: "preference",
        text: "Always answer in Vietnamese.",
        pinned: false,
      });
      await c.SEND("m1");
      await c.flush();
      const m1 = await c.memory();
      const A = m1.items.find((i) => i.text === "Project codename is Falcon.")!;
      const B = m1.items.find((i) => i.text === "Reports go out on Friday.")!;
      assert.deepEqual([A?.source, A?.kind, B?.source, B?.kind], ["auto", "fact", "auto", "decision"], "Given: A and B");
      await invoke(c.browser, "update_memory_item", { botId: c.botId, itemId: A.id, patch: { pinned: true }, expectedVersion: m1.version });
      c.fake({ mode: "ok", ops: replyAC3(U.id, A.id, B.id) });
      await c.SEND("m2");
      const before = await c.memory();
      await c.endGiven();

      await c.flush();
      const m = await c.memory();
      assert.equal(m.version, before.version + 1);
      const find = (mem: Memory, id: string) => mem.items.find((i) => i.id === id);
      assert.deepEqual(find(m, U.id), find(before, U.id), "U unchanged");
      assert.deepEqual(
        (({ kind, text, source, pinned, archivedAt }) => ({ kind, text, source, pinned, archived: !!archivedAt }))(find(m, U.id)!),
        { kind: "preference", text: "Always answer in Vietnamese.", source: "user", pinned: false, archived: false },
      );
      assert.deepEqual(find(m, A.id), find(before, A.id), "A unchanged");
      assert.deepEqual(
        (({ kind, text, source, pinned, archivedAt }) => ({ kind, text, source, pinned, archived: !!archivedAt }))(find(m, A.id)!),
        { kind: "fact", text: "Project codename is Falcon.", source: "auto", pinned: true, archived: false },
      );
      assert.equal(find(m, B.id)?.text, "Reports go out on Monday.", "an unpinned auto fact is updated");
      assert.ok(m.items.some((i) => i.kind === "decision" && i.text === "Team lead is An." && i.source === "auto"));
      assert.equal(m.summary, "User tried to change kept facts.");

      assert.equal(c.sums().length, 1, "SUMCOUNT");
      const s = c.sums()[0];
      const lines = s.prompt.split("\n");
      const head = lines.findIndex((l) => l.includes(RO_HEAD));
      assert.ok(head >= 0, `a heading line with RO-HEAD: ${short(s.prompt, 2000)}`);
      const blank = lines.findIndex((l, k) => k > head && l.trim() === "");
      const under = lines.slice(head + 1, blank > 0 ? blank : undefined);
      assert.ok(under.some((l) => l.includes("(preference) Always answer in Vietnamese.")), JSON.stringify(under));
      assert.ok(under.some((l) => l.includes("(fact) Project codename is Falcon.")), JSON.stringify(under));
      for (const id of [U.id, A.id]) {
        assert.ok(!s.prompt.includes(id) && !sysPrompt(s).includes(id), `protected id ${id} sent to the summarizer`);
      }
      assert.ok(lines.includes(`- ${B.id}: (decision) Reports go out on Friday.`), short(s.prompt, 2000));
    },
    { mode: "ok", ops: REPLY2F },
  ));

test("TC-005-09: flush_memory folds what is pending and resolves after the write; with nothing pending it makes no call", () =>
  withApp(async (c) => {
    await c.preBotC("Flush Bot");
    await c.endGiven();
    const { m: m1, r: r1 } = await c.SEND("m1");
    await SETTLE();
    assert.equal(c.sums().length, 0, "2 pending: below the threshold");

    await c.flush();
    const m = await c.memory();
    assert.equal(m.version, 1);
    assert.equal(m.summary, "User is testing Kbot memory.");
    assert.deepEqual(
      m.items.map((i) => [i.text, i.source]),
      [["The user is testing Kbot.", "auto"]],
    );
    assert.equal(m.watermarkAt, r1.createdAt, "watermarkAt = r1");
    assert.equal(c.sums().length, 1, "SUMCOUNT");
    assert.equal(msgsec(c.sums()[0].prompt), RENDER([m1, r1]), "MSGSEC is exactly RENDER(m1, r1)");
    assert.deepEqual(c.revisions(), ["auto"]);
    assert.deepEqual(await c.waitEvents(1), [{ botId: c.botId }]);

    await c.clearEvents();
    await c.flush();
    await sleep(1000);
    assert.equal(c.sums().length, 1, "nothing pending: no call");
    assert.equal((await c.memory()).version, 1);
    assert.deepEqual(await c.events(), []);
  }));

for (const mode of ["fail", "invalid"] as const) {
  test(`TC-005-10 (${mode}): a failing or invalid summarizer makes flush_memory reject, and nothing is written`, () =>
    withApp(
      async (c) => {
        await c.preBotC("Fail Bot");
        await c.endGiven();
        const { m: m1, r: r1 } = await c.SEND("m1");
        await SETTLE();
        let err = "";
        await assert.rejects(c.flush(), (e: Error) => {
          err = e.message;
          return true;
        });
        assert.match(err, ERR_RE);
        assert.ok(!err.includes("\n") && err.replace(/^Couldn't update memory: /, "").length <= 200, err);
        assert.notEqual(err, TIMEOUT);
        assert.equal(c.sums().length, 1, "SUMCOUNT");
        const m = await c.memory();
        assert.ok(memEmpty(m), JSON.stringify(m));
        assert.equal(m.error, null, "1 failure does not set error");
        await sleep(300);
        assert.deepEqual(c.revisions(), []);
        assert.deepEqual(await c.events(), []);
        const since = (await c.said()).filter((x) => x.createdAt >= m1.createdAt);
        assert.deepEqual(
          since.map((x) => x.id),
          [m1.id, r1.id],
          "the chat still shows only m1 and r1",
        );
        await assertNoMemoryText(c, `TC-005-10 (${mode})`);
      },
      { mode },
    ));
}

test("TC-005-21: two failures keep retrying; the third stops auto compaction and sets the error; a successful flush recovers", () =>
  withApp(
    async (c) => {
      await c.preBotC("Retry Bot");
      await c.endGiven();
      const nothingWritten = async (step: string) => {
        const m = await c.memory();
        assert.ok(memEmpty(m), `${step}: ${JSON.stringify(m)}`);
        assert.deepEqual(c.revisions(), [], `${step}: revisions`);
        await assertNoMemoryText(c, step);
        return m;
      };

      // Step 1: EXCH(1…5) → failure 1.
      for (let n = 1; n <= 5; n++) await c.SEND(`m${n}`);
      await c.poll(() => c.sums().length === 1, "SUMCOUNT === 1");
      await SETTLE();
      assert.equal(c.sums().length, 1, "step 1: SUMCOUNT");
      assert.equal((await nothingWritten("step 1")).error, null);
      assert.deepEqual(await c.events(), [], "step 1: EVENTS");

      // Step 2: EXCH(6) (12 pending) → failure 2.
      await c.SEND("m6");
      await c.poll(() => c.sums().length === 2, "SUMCOUNT === 2");
      await SETTLE();
      assert.equal(c.sums().length, 2, "step 2: SUMCOUNT");
      assert.equal((await nothingWritten("step 2")).error, null);
      assert.deepEqual(await c.events(), [], "step 2: EVENTS");

      // Step 3: EXCH(7) → failure 3 sets the error and stops auto compaction.
      await c.SEND("m7");
      await c.poll(async () => c.sums().length === 3 && (await c.memory()).error !== null, "SUMCOUNT === 3 and error set");
      const step3Events = await c.waitEvents(1);
      const error = (await nothingWritten("step 3")).error;
      assert.match(error ?? "", ERR_RE);
      assert.equal(c.sums().length, 3, "step 3: SUMCOUNT");
      assert.deepEqual(step3Events, [{ botId: c.botId }], "step 3: EVENTS");

      // Step 4: stopped, so nothing over the thresholds makes a call.
      await c.SEND("m8");
      await c.SEND(A8000);
      await SETTLE();
      assert.equal(c.sums().length, 3, "step 4: SUMCOUNT (auto stopped)");
      assert.equal((await nothingWritten("step 4")).error, error, "step 4: error unchanged");
      assert.deepEqual(await c.events(), [{ botId: c.botId }], "step 4: EVENTS");

      // Recovery: a flush ignores the stop; its success clears the error.
      c.fake({ mode: "ok", ops: REPLY1 });
      const eventsBefore = (await c.events()).length;
      await c.flush();
      const m = await c.memory();
      assert.equal(c.sums().length, 4, "recovery: SUMCOUNT");
      assert.equal(m.error, null);
      assert.equal(m.version, 1);
      assert.ok((await c.waitEvents(eventsBefore + 1)).length > eventsBefore, "recovery: an event");

      // After-turn compaction has resumed.
      await c.SEND(A8000);
      await c.poll(() => c.sums().length === 5, "SUMCOUNT === 5");
    },
    { mode: "fail" },
  ));

test("TC-005-25: with memory off nothing is compacted; turned back on, the bot also learns what was said while off", () =>
  withApp(async (c) => {
    await c.preBotC("Switch Bot");
    await c.saveConfig({ memory: false });
    assert.equal(c.config().memory, false);
    await c.endGiven();
    const off: Exchange[] = [];
    for (let n = 1; n <= 6; n++) off.push(await c.SEND(`m${n}`));
    const long = await c.SEND(A8000);
    await SETTLE();
    assert.equal(c.sums().length, 0, "memory off: no call");

    await c.flush();
    const m0 = await c.memory();
    await sleep(300);
    assert.equal(c.sums().length, 0, "a flush with memory off makes no call");
    assert.deepEqual([m0.version, m0.watermarkAt], [0, null]);
    assert.deepEqual(await c.events(), []);

    await c.saveConfig({ memory: true });
    const e7 = await c.SEND("m7");
    await c.waitMem((m) => m.version >= 1, "version >= 1");
    await SETTLE();
    await c.flush();
    const sums = c.sums();
    assert.ok(sums.length >= 1, "SUMCOUNT >= 1");
    const all = sums.map((s) => s.prompt).join("\n=====\n");
    for (const e of off) assert.ok(all.includes(RENDER([e.m, e.r])), `the off period: ${e.m.text} missing`);
    assert.ok(all.includes("User: " + "a".repeat(1500) + "…\n\nBot: " + cut(long.r.text!)), "the 8,000-char exchange, cut");
    assert.ok(all.includes(RENDER([e7.m, e7.r])), "RENDER(m7, r7)");
    assert.equal((await c.memory()).watermarkAt, e7.r.createdAt, "watermarkAt = r7");
  }));

test("TC-005-29: an automatic update sends no <memory_update>; the next new session's # Memory has it", () =>
  withApp(async (c) => {
    await c.preBotC("Session Bot");
    const first = c.chatRuns().length;
    for (let n = 1; n <= 5; n++) await c.SEND(`m${n}`);
    const S1 = at(c.chatRuns()[first].args, "--session-id");
    assert.ok(S1 && !c.chatRuns()[first].args.includes("--resume"), "m1 starts a new session S1");
    await c.waitMem((m) => m.version === 1, "version === 1");
    await c.endGiven();

    await c.SEND("m6");
    const r6 = c.chatRuns().at(-1)!;
    assert.ok(r6.prompt.endsWith("m6"));
    assert.equal(at(r6.args, "--resume"), S1, "m6 resumes S1");
    assert.ok(!r6.args.includes("--session-id"));
    assert.ok(!r6.prompt.includes("<memory_update>"));

    // Clear History saves m6 into memory first (TASK-006); here the
    // summarizer learns nothing from it, so memory stays as the Given left it.
    c.fake(NOOP_SUMMARIZER);
    await contextMenu(c.browser, c.name, "Clear History");
    await waitForText(c.browser, `Delete all messages with ${c.name}?`);
    await c.browser.$('//*[@role="alertdialog"]//button[normalize-space()="Clear History"]').click();
    await c.browser.$('[role="alertdialog"]').waitForExist({ reverse: true, timeout: 15_000 });
    assert.equal(c.sums().length, 1, "Clear History's flush");
    assert.ok(c.sums()[0].prompt.includes("User: m6"), "the flush held m6");
    const { r } = await c.SEND("hello");
    const msgs = await c.messages();
    assert.deepEqual(
      msgs.map((x) => x.id),
      [msgs[0].id, r.id],
    );
    assert.equal(msgs[0].text, "hello", "the chat shows only hello and its reply");
    assert.ok(!(await c.chatText()).includes("m6"));

    const h = c.chatRuns().at(-1)!;
    const sid = at(h.args, "--session-id");
    assert.ok(sid && sid !== S1 && !h.args.includes("--resume"), "hello starts a new session");
    const sp = sysPrompt(h);
    const mem = sp.indexOf("# Memory\n" + INTRO);
    assert.ok(mem >= 0, short(sp, 2000));
    const summary = sp.indexOf("## Summary", mem);
    const facts = sp.indexOf("## Facts", mem);
    assert.ok(summary > mem && sp.indexOf("\nUser is testing Kbot memory.\n", summary) > summary, short(sp.slice(mem), 800));
    assert.ok(facts > mem && sp.indexOf("\n- (fact) The user is testing Kbot.", facts) > facts, short(sp.slice(mem), 800));
    assert.ok(!h.prompt.includes("<memory_update>"));
    const m = await c.memory();
    assert.equal(m.summary, "User is testing Kbot memory.", "Clear History keeps memory");
    assert.ok(m.items.some((i) => i.text === "The user is testing Kbot."));
    assert.equal(c.sums().length, 1, "no summarizer call since the Given but Clear History's flush");
  }));
