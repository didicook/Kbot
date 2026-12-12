// Keep long conversations short (TASK-007): the P1 cases of `e2e-cases.md`,
// run on the desktop build with fake-claude.
//
// - USAGE(x): fake-claude's chat replies report a session size through the
//   FAKE_CLAUDE_USAGE_FILE file, read on every run, so a test changes it
//   between turns. `{total: x}` emits a decoy first `assistant` usage, the
//   reply's usage summing to x and a decoy `result.usage`; `{}` = no usage.
// - FAKE-MEM(mode[, delay]): the summarizer (FAKE_CLAUDE_MEMORY) answers
//   REPLY-R, fails, or waits first.
// - SUMCOUNT: summarizer runs in FAKE_CLAUDE_LOG, which fake-claude writes
//   when it starts, so a summarizer stopped mid-way still counts.
// - PRE-BOT-C: "Daily Report", set up through "Chat with me" until "Setup
//   complete"; memory on, setting 100k.
//
// The browser-mock P1 cases have desktop twins here: TC-007-01 (the Settings
// card), TC-007-05 (`?context=120000` = USAGE(120000) on every reply) and
// TC-007-06 row 3 (no size reported: 12 messages, no note). TC-007-06 rows 1,
// 2 and 4 are TC-007-08 rows 2, 1 and 3. Every case (and Examples row)
// launches its own app in a new data folder. Automatic memory updates are off
// (KBOT_MEMORY_AUTO=0, `launch`'s default); rotation's flush runs anyway.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, button, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

// ---------- exact texts (e2e-cases.md) ----------
const MARKER = "You keep the long-term memory of a bot in Kbot.";
const NAME = "Daily Report";
const NOTE = (name: string) => `Long conversation: started fresh and kept what ${name} remembers.`;
const RC_OPEN = "<recent_conversation>";
const RC_INTRO =
  "The last messages of your conversation with the user before it was refreshed, oldest first. Continue from here; what you remember is in # Memory.";
const RC_CLOSE = "</recent_conversation>";
const BLOCK = (lines: string[]) => [RC_OPEN, RC_INTRO, ...lines, RC_CLOSE].join("\n");
const CARD_LABEL = "Refresh long conversations";
const CARD_DESC = "Start fresh, keeping what the bot remembers, once a conversation reaches this size. Only for bots with memory on.";
const PROVIDERS_HINT = "Every bot runs on these, unless it picks its own in Edit > AI Provider.";
const REPLY_R = {
  summary: "User wants daily reports in Vietnamese.",
  add: [{ kind: "preference", text: "Send the daily report in Vietnamese.", importance: 2 }],
  update: [],
  remove: [],
};

type Run = { args: string[]; prompt: string };
interface Message {
  id: string;
  type: string;
  text?: string;
  job?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const isSummarizer = (args: string[]) => args.includes("--json-schema") && (at(args, "--system-prompt") ?? "").startsWith(MARKER);
const lastLine = (p: string) => p.trim().split("\n").at(-1) ?? "";
const session = (r: Run) => ({ id: at(r.args, "--session-id"), resume: at(r.args, "--resume") });
const rotRadio = (label: string) =>
  `//*[@role="radiogroup"][@aria-label="${CARD_LABEL}"]//*[@role="radio"][normalize-space()="${label}"]`;
/** SETTLE: wait before asserting that something did not happen. */
const settle = () => sleep(3000);

async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  // Errors come back as `failed`: an `error` key would make WebDriver retry.
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: object) => Promise<unknown> } }).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((value) => ({ value }))
        .catch((e) => ({ failed: String(e) })),
    cmd,
    args,
  )) as { value?: T; failed?: string };
  if (out.failed !== undefined) throw new Error(out.failed);
  return out.value as T;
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
  const files = {
    log: join(dataDir, "claude-calls.jsonl"),
    prompts: join(dataDir, "claude-prompts.jsonl"),
    memory: join(dataDir, "fake-memory.json"),
    usage: join(dataDir, "fake-usage.json"),
  };
  writeFileSync(files.memory, JSON.stringify({ mode: "ok", ops: REPLY_R }));
  writeFileSync(files.usage, "{}");
  const appEnv = {
    FAKE_CLAUDE_LOG: files.log,
    FAKE_CLAUDE_PROMPTS: files.prompts,
    FAKE_CLAUDE_MEMORY: files.memory,
    FAKE_CLAUDE_USAGE_FILE: files.usage,
    ...env,
  };
  let app: Awaited<ReturnType<typeof launch>>;
  try {
    app = await launch(dataDir, appEnv);
  } catch (e) {
    rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
  const jsonl = <T>(file: string): T[] =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as T)
      : [];
  const query = (sql: string, ...params: string[]) => {
    const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as Record<string, string | number | null>[];
    } finally {
      db.close();
    }
  };
  let botId = "";
  let sumBase = 0;
  const c = {
    get browser() {
      return app.browser;
    },
    get botId() {
      return botId;
    },
    async close() {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
    /** Quits Kbot and starts it again on the same data folder. */
    async restart() {
      await app.close();
      app = await launch(dataDir, appEnv);
    },
    /** USAGE(x); null = USAGE(none). */
    /** The app's process id (`launch` doesn't expose it): the one listening on the WebDriver port. */
    appPid: () => execFileSync("lsof", ["-tiTCP:4455", "-sTCP:LISTEN"], { encoding: "utf8" }).trim(),
    usage: (x: number | null | object) =>
      writeFileSync(files.usage, JSON.stringify(x === null ? {} : typeof x === "number" ? { total: x } : x)),
    /** FAKE-MEM(mode[, delay in seconds]), answering REPLY-R. */
    fakeMem: (mode: "ok" | "fail", delaySec = 0) =>
      writeFileSync(files.memory, JSON.stringify({ mode, ops: REPLY_R, delayMs: delaySec * 1000 })),
    log: () => jsonl<string[]>(files.log),
    /** CHATRUN(m): the chat run (no --json-schema) answering `m`. */
    chatRun(m: string) {
      const run = jsonl<Run>(files.prompts).findLast((r) => !r.args.includes("--json-schema") && lastLine(r.prompt) === m);
      assert.ok(run, `CHATRUN(${m})`);
      return run;
    },
    hasChatRun: (m: string) => jsonl<Run>(files.prompts).some((r) => !r.args.includes("--json-schema") && lastLine(r.prompt) === m),
    chatRuns: () => jsonl<Run>(files.prompts).filter((r) => !r.args.includes("--json-schema")),
    summarizerRuns: () => jsonl<Run>(files.prompts).filter((r) => isSummarizer(r.args)),
    sumcount: () => jsonl<string[]>(files.log).filter(isSummarizer).length - sumBase,
    size: () => ({ ...query("SELECT context_tokens, context_provider FROM bot_memory WHERE bot_id = ?", botId)[0] }),
    claudeSession: () => query("SELECT claude_session_id FROM bots WHERE id = ?", botId)[0].claude_session_id,
    rotateRevs: () => Number(query("SELECT COUNT(*) AS n FROM bot_memory_revisions WHERE bot_id = ? AND reason = 'rotate'", botId)[0].n),
    memoryVersion: () => Number(query("SELECT version FROM bot_memory WHERE bot_id = ?", botId)[0].version),
    config: () => JSON.parse(String(query("SELECT config FROM bots WHERE id = ?", botId)[0].config)) as Record<string, unknown>,
    messages: () => invoke<Message[]>(app.browser, "get_messages", { botId }),
    notes: async () => (await c.messages()).filter((m) => m.type === "system" && m.text?.startsWith("Long conversation:")),
    appSettings: () => invoke<Record<string, unknown>>(app.browser, "get_app_settings"),

    /** PRE-BOT-C. */
    async preBotC() {
      const { browser } = app;
      await createBot(browser, NAME);
      await waitForText(browser, `Hi, I'm ${NAME}!`);
      await browser.$(button("Chat with me")).click();
      await waitForText(browser, "Describe what I should do.");
      await send(browser, NAME, "Write my daily report");
      await waitForText(browser, "Any folders I should look into?");
      await browser.$(button("Skip")).click();
      await waitForText(browser, "Which topics matter most to you?");
      await send(browser, NAME, "Sales numbers");
      await waitForText(browser, "Here's my setup. Look good?");
      await browser.$(button("Looks good")).click();
      await waitForText(browser, "Setup complete");
      botId = String(query("SELECT id FROM bots WHERE name = ?", NAME)[0].id);
      assert.equal((await c.appSettings()).memoryRotateTokens, 100000, "setting 100k");
      assert.equal(c.config().memory, true, "memory on");
      // SUMCOUNT counts from the end of the Given.
      sumBase = jsonl<string[]>(files.log).filter(isSummarizer).length;
    },

    /** SEND(x): returns the messages stored from x on, once the run has ended. */
    async SEND(text: string) {
      const n0 = (await c.messages()).length;
      await send(app.browser, NAME, text);
      await app.browser.waitUntil(async () => (await c.messages()).slice(n0).some((m) => m.type === "agent" && !!m.text), {
        timeout: 20_000,
        timeoutMsg: `no reply to ${text}`,
      });
      await waitForRunEnd(app.browser, 20_000);
      await sleep(300);
      return (await c.messages()).slice(n0);
    },
    /** EXCH(n) = SEND("m{n}"); returns r{n}. */
    async EXCH(n: number) {
      const tail = await c.SEND(`m${n}`);
      return tail.find((m) => m.type === "agent")!.text!;
    },

    /** Settings › AI Providers. */
    async openSettings() {
      const { browser } = app;
      const tab = '//*[@role="dialog"]//*[@role="tab"][normalize-space()="AI Providers"]';
      await browser.$('button[aria-label="New"]').waitForDisplayed({ timeout: 10_000 });
      await browser.keys(["Control", ","]);
      // Right after launch the window may have nothing focused yet, so the keys can miss: fire the shortcut on the window.
      if (!(await browser.$(tab).waitForDisplayed({ timeout: 2000 }).catch(() => false))) {
        await browser.execute(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true })));
      }
      await browser.$(tab).click();
      await browser.$(rotRadio("100k")).waitForDisplayed();
    },
    async closeSettings() {
      await app.browser.$('[aria-label="Close settings"]').click();
      await app.browser.$('[role="dialog"]').waitForExist({ reverse: true });
    },
    async rotation() {
      return (await app.browser.execute((label: string) => {
        const group = document.querySelector(`[role="radiogroup"][aria-label="${label}"]`);
        return group ? [...group.querySelectorAll('[role="radio"]')].map((r) => [r.textContent?.trim(), r.getAttribute("aria-checked")]) : null;
      }, CARD_LABEL)) as [string, string][] | null;
    },
    async selected() {
      return (await c.rotation())?.find(([, checked]) => checked === "true")?.[0];
    },
    async pick(label: string) {
      await app.browser.$(rotRadio(label)).click();
      await app.browser.waitUntil(async () => (await app.browser.$(rotRadio(label)).getAttribute("aria-checked")) === "true");
    },
    async setRotation(label: string) {
      await c.openSettings();
      await c.pick(label);
      await c.closeSettings();
    },
  };
  return c;
}

/** The new messages are the user's `m`, NOTE once, then the reply: nothing else. */
function assertNoteBetween(tail: Message[], m: string) {
  assert.deepEqual(
    tail.map((x) => (x.type === "agent" ? "agent" : `${x.type}: ${x.text}`)),
    [`user: ${m}`, `system: ${NOTE(NAME)}`, "agent"],
  );
}
/** The new messages are only the user's `m` and the reply. */
function assertNoNote(tail: Message[], m: string) {
  assert.deepEqual(
    tail.map((x) => (x.type === "agent" ? "agent" : `${x.type}: ${x.text}`)),
    [`user: ${m}`, "agent"],
  );
}

// ================= A. Settings card (AC-6) =================

test("TC-007-01 (desktop twin): AI Providers shows Refresh long conversations with Off / 50k / 100k / 150k, default 100k", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.openSettings();
    const card = (await browser.execute(
      (label: string, hint: string) => {
        const group = document.querySelector(`[role="radiogroup"][aria-label="${label}"]`)!;
        let card: HTMLElement | null = group as HTMLElement;
        while (card && !card.innerText.includes("Start fresh")) card = card.parentElement;
        const hintEl = [...document.querySelectorAll('[role="dialog"] p')].find((p) => p.textContent?.trim() === hint);
        return {
          groups: document.querySelectorAll(`[role="radiogroup"][aria-label="${label}"]`).length,
          text: card?.innerText ?? "",
          afterHint: !!hintEl && !!(hintEl.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING),
        };
      },
      CARD_LABEL,
      PROVIDERS_HINT,
    )) as { groups: number; text: string; afterHint: boolean };
    assert.equal(card.afterHint, true, "the card sits below the providers hint");
    assert.ok(card.text.includes(CARD_LABEL) && card.text.includes(CARD_DESC), card.text);
    assert.equal(card.groups, 1);
    assert.deepEqual(await c.rotation(), [
      ["Off", "false"],
      ["50k", "false"],
      ["100k", "true"],
      ["150k", "false"],
    ]);
    for (const agent of ["Codex", "Antigravity", "Claude"]) {
      await browser.$(`//*[@role="radiogroup"][@aria-label="AI agent"]//*[@role="radio"][contains(., "${agent}")]`).click();
      await browser.$(rotRadio("100k")).waitForDisplayed();
      assert.equal(await c.selected(), "100k", `with ${agent}`);
    }
    await c.pick("50k");
    await c.closeSettings();
    await c.openSettings();
    assert.equal(await c.selected(), "50k");
    assert.equal(await browser.$('//*[@role="dialog"]//button[normalize-space()="Save"]').isExisting(), false, "no Save button");
  }));

test("TC-007-02: the setting saves at once and survives reopening Settings and restarting Kbot", () =>
  withApp(async (c) => {
    const p0 = await c.appSettings();
    assert.equal(p0.memoryRotateTokens, 100000);
    await c.openSettings();
    assert.equal(await c.selected(), "100k");
    await c.pick("150k");
    const s1 = await c.appSettings();
    assert.equal(s1.memoryRotateTokens, 150000, "saved at once");
    assert.deepEqual([s1.provider, s1.defaultModel, s1.effort], [p0.provider, p0.defaultModel, p0.effort]);
    await c.closeSettings();
    await c.openSettings();
    assert.equal(await c.selected(), "150k", "after reopening");
    await c.closeSettings();

    const pid = await c.appPid();
    await c.restart();
    assert.notEqual(await c.appPid(), pid, "a new Kbot process");
    await c.openSettings();
    assert.equal(await c.selected(), "150k", "after restart");
    assert.equal((await c.appSettings()).memoryRotateTokens, 150000);
    for (const [label, tokens] of [
      ["Off", 0],
      ["50k", 50000],
      ["100k", 100000],
    ] as const) {
      await c.pick(label);
      assert.equal((await c.appSettings()).memoryRotateTokens, tokens, label);
    }
    await c.browser.$('//*[@role="radiogroup"][@aria-label="Claude model"]//*[@role="radio"][contains(., "Opus 5.5")]').click();
    await c.browser.$('//*[@role="radiogroup"][@aria-label="Reasoning effort"]//*[@role="radio"][normalize-space()="High"]').click();
    await c.browser.waitUntil(async () => (await c.appSettings()).effort === "high");
    const s2 = await c.appSettings();
    assert.deepEqual([s2.defaultModel, s2.effort, s2.memoryRotateTokens], ["claude-opus-5-5", "high", 100000]);
  }));

// ================= B. Rotation (AC-1, AC-7, AC-10) =================

test("TC-007-04: over 100k the next message saves memory, starts a fresh session with memory and the last 6 messages, and shows the note once", () =>
  withApp(async (c) => {
    await c.preBotC();
    const r: string[] = [];
    for (const n of [1, 2, 3]) r[n] = await c.EXCH(n);
    c.usage(110000);
    r[4] = await c.EXCH(4);
    const S1 = session(c.chatRun("m1")).id;
    assert.ok(S1);
    assert.equal(session(c.chatRun("m1")).resume, undefined);
    for (const m of ["m2", "m3", "m4"]) assert.deepEqual(session(c.chatRun(m)), { id: undefined, resume: S1 }, m);
    assert.deepEqual(c.size(), { context_tokens: 110000, context_provider: "claude" });
    assert.equal((await c.notes()).length, 0);
    assert.equal(c.sumcount(), 0);
    assert.equal(c.rotateRevs(), 0);

    c.usage(5000);
    const t5 = await c.SEND("m5");
    assert.equal(c.sumcount(), 1, "exactly one SUMCALL");
    const m5 = c.chatRun("m5");
    const S2 = session(m5).id;
    const log = c.log();
    const sumAt = log.findIndex(isSummarizer);
    const m5At = log.findIndex((a) => !a.includes("--json-schema") && at(a, "--session-id") === S2);
    assert.ok(sumAt >= 0 && m5At > sumAt, "the SUMCALL comes before CHATRUN(m5)");
    const sumPrompt = c.summarizerRuns().at(-1)!.prompt;
    for (const s of ["m1", r[1], "m2", r[2], "m3", r[3], "m4", r[4]]) assert.ok(sumPrompt.includes(s), `SUMCALL has ${s}`);
    assert.doesNotMatch(sumPrompt, /\bm5\b/);
    assert.ok(S2 && S2 !== S1, "a new --session-id");
    assert.equal(session(m5).resume, undefined);
    const sys = at(m5.args, "--system-prompt") ?? "";
    for (const s of ["# Memory", "User wants daily reports in Vietnamese.", "- (preference) Send the daily report in Vietnamese."])
      assert.ok(sys.includes(s), `system prompt has ${s}`);
    const block = BLOCK(["User: m2", `Bot: ${r[2]}`, "User: m3", `Bot: ${r[3]}`, "User: m4", `Bot: ${r[4]}`]);
    assert.ok(m5.prompt.startsWith(`${block}\n\n`), m5.prompt);
    const normal = m5.prompt.slice(block.length + 2);
    assert.equal(lastLine(normal), "m5");
    assert.ok(!normal.includes(RC_OPEN) && !m5.prompt.includes("<memory_update>"), m5.prompt);
    assertNoteBetween(t5, "m5");
    assert.equal(c.claudeSession(), S2);
    assert.deepEqual(c.size(), { context_tokens: 5000, context_provider: "claude" });
    assert.equal(c.rotateRevs(), 1);

    const t6 = await c.SEND("m6");
    await settle();
    const m6 = c.chatRun("m6");
    assert.deepEqual(session(m6), { id: undefined, resume: S2 });
    assert.ok(!m6.prompt.includes(RC_OPEN) && !m6.prompt.includes("<memory_update>"), m6.prompt);
    // The normal prompt is the same shape as an ordinary turn's (time line + message).
    assert.equal(normal.replace(/m5$/, "").split("\n").length, m6.prompt.replace(/m6$/, "").split("\n").length);
    assertNoNote(t6, "m6");
    assert.equal(c.sumcount(), 1);
    assert.equal((await c.notes()).length, 1, "NOTE once in total");
  }));

test("TC-007-05 (desktop twin): with the size over the setting on every reply, each message after the first shows the note before its reply", () =>
  withApp(async (c) => {
    await c.preBotC();
    // Like the mock's ?context=120000: every reply reports 120,000.
    c.usage(120000);
    assertNoNote(await c.SEND("hello"), "hello");
    assertNoteBetween(await c.SEND("again"), "again");
    assertNoteBetween(await c.SEND("third"), "third");
    assert.equal((await c.notes()).length, 2);
  }));

test("TC-007-06 row 3 (desktop twin): with no size reported, 12 messages never show the note", () =>
  withApp(async (c) => {
    await c.preBotC();
    for (let n = 1; n <= 12; n++) assertNoNote(await c.SEND(`m${n}`), `m${n}`);
    assert.equal(c.sumcount(), 0);
    assert.ok(Number(c.size().context_tokens) < 100000, "the estimate stays under 100k");
  }));

// ================= C. No rotation (AC-2, AC-3) =================

for (const [size, rotates] of [
  [99999, false],
  [100000, true],
] as const) {
  test(`TC-007-07: ${size} tokens ${rotates ? "rotates" : "does not rotate"}`, () =>
    withApp(async (c) => {
      await c.preBotC();
      await c.EXCH(1);
      const S1 = session(c.chatRun("m1")).id;
      c.usage(size);
      await c.EXCH(2);
      assert.deepEqual(c.size(), { context_tokens: size, context_provider: "claude" });
      c.usage(null);
      const t3 = await c.SEND("m3");
      await settle();
      const m3 = c.chatRun("m3");
      if (!rotates) {
        assert.deepEqual(session(m3), { id: undefined, resume: S1 });
        assert.ok(!m3.prompt.includes(RC_OPEN));
        assert.equal(c.sumcount(), 0);
        assertNoNote(t3, "m3");
        assert.equal(c.rotateRevs(), 0);
      } else {
        assert.equal(c.sumcount(), 1);
        assert.ok(session(m3).id && session(m3).id !== S1 && !session(m3).resume, JSON.stringify(session(m3)));
        assert.ok(m3.prompt.startsWith(RC_OPEN), m3.prompt);
        assertNoteBetween(t3, "m3");
      }
    }));
}

for (const [before, size, after, rotates] of [
  ["Off", 200000, null, false],
  ["150k", 120000, null, false],
  ["150k", 120000, "50k", true],
] as const) {
  test(`TC-007-08: setting ${before}${after ? ` → ${after}` : ""} at ${size} tokens ${rotates ? "rotates" : "does not rotate"}`, () =>
    withApp(async (c) => {
      await c.preBotC();
      await c.EXCH(1);
      const S1 = session(c.chatRun("m1")).id;
      await c.setRotation(before);
      c.usage(size);
      await c.EXCH(2);
      assert.equal(c.size().context_tokens, size);
      if (after) await c.setRotation(after);
      c.usage(null);
      const t3 = await c.SEND("m3");
      await settle();
      const m3 = c.chatRun("m3");
      if (!rotates) {
        assert.deepEqual(session(m3), { id: undefined, resume: S1 });
        assert.ok(!m3.prompt.includes(RC_OPEN));
        assert.equal(c.sumcount(), 0);
        assertNoNote(t3, "m3");
        assert.equal(c.rotateRevs(), 0);
      } else {
        assert.equal(c.sumcount(), 1);
        assert.ok(session(m3).id && session(m3).id !== S1 && !session(m3).resume, JSON.stringify(session(m3)));
        assertNoteBetween(t3, "m3");
      }
    }));
}

test("TC-007-09: memory switch off: no rotation at 200k, the size is still measured", () =>
  withApp(async (c) => {
    await c.preBotC();
    await invoke(c.browser, "update_bot_config", { botId: c.botId, config: { ...c.config(), memory: false } });
    assert.equal(c.config().memory, false);
    c.usage(200000);
    await c.EXCH(1);
    const S1 = session(c.chatRun("m1")).id;
    assert.deepEqual(c.size(), { context_tokens: 200000, context_provider: "claude" });
    const t2 = await c.SEND("m2");
    const t3 = await c.SEND("m3");
    await settle();
    assert.deepEqual(session(c.chatRun("m2")), { id: undefined, resume: S1 });
    assert.deepEqual(session(c.chatRun("m3")), { id: undefined, resume: S1 });
    assert.ok(!c.chatRuns().some((r) => r.prompt.includes(RC_OPEN)));
    assert.equal(c.sumcount(), 0);
    assertNoNote(t2, "m2");
    assertNoNote(t3, "m3");
    assert.equal(c.rotateRevs(), 0);
    assert.deepEqual(c.size(), { context_tokens: 200000, context_provider: "claude" });
  }));

// ================= D. Flush errors (AC-4) =================

test("TC-007-10: a failed flush keeps the session without a word; the next message tries again and rotates", () =>
  withApp(async (c) => {
    await c.preBotC();
    await c.EXCH(1);
    const S1 = session(c.chatRun("m1")).id;
    c.usage(110000);
    await c.EXCH(2);
    c.fakeMem("fail");
    const t3 = await c.SEND("m3");
    await settle();
    assert.equal(c.sumcount(), 1, "the failed flush");
    const m3 = c.chatRun("m3");
    assert.deepEqual(session(m3), { id: undefined, resume: S1 });
    assert.ok(!m3.prompt.includes(RC_OPEN));
    assertNoNote(t3, "m3");
    const chat = (await c.browser.$('//*[@role="log"][@aria-label="Messages"]').getText()) as string;
    assert.ok(!chat.includes("Couldn't update memory"), chat);
    assert.equal(c.claudeSession(), S1);
    assert.deepEqual(c.size(), { context_tokens: 110000, context_provider: "claude" });
    assert.equal(c.rotateRevs(), 0);

    c.fakeMem("ok");
    c.usage(5000);
    const t4 = await c.SEND("m4");
    assert.equal(c.sumcount(), 2, "tried again");
    const m4 = c.chatRun("m4");
    assert.ok(session(m4).id && session(m4).id !== S1 && !session(m4).resume, JSON.stringify(session(m4)));
    assert.ok(m4.prompt.startsWith(RC_OPEN), m4.prompt);
    assertNoteBetween(t4, "m4");
    assert.equal(c.rotateRevs(), 1);
    assert.deepEqual(c.size(), { context_tokens: 5000, context_provider: "claude" });
  }));

// ================= E. Size (AC-5) =================

test("TC-007-14: the size is the last assistant event's usage; earlier ones and result.usage are ignored", () =>
  withApp(async (c) => {
    await c.preBotC();
    c.usage({
      assistants: [
        { input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 },
        { input_tokens: 2, cache_read_input_tokens: 3539, cache_creation_input_tokens: 334 },
      ],
      result: { input_tokens: 4, cache_read_input_tokens: 6150, cache_creation_input_tokens: 1262 },
    });
    await c.EXCH(1);
    assert.deepEqual(c.size(), { context_tokens: 3875, context_provider: "claude" });
    c.usage(42000);
    await c.EXCH(2);
    assert.deepEqual(c.size(), { context_tokens: 42000, context_provider: "claude" }, "replaced, not added");
  }));

// ================= G. Turn kinds (AC-9) =================

test("TC-007-22: a Run now job rotates; the note comes after the job header and before the result", () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.preBotC();
    // Edit: the chat's Settings panel, a daily job at 08:00.
    const panel = '[data-testid="settings-panel"]';
    await browser.$('//header//button[@title="Settings"]').click();
    await browser.$(panel).waitForDisplayed();
    await browser.$('//*[@data-testid="settings-panel"]//label[contains(., "Run a job by itself")]//input').click();
    const task = await browser.$(`${panel} textarea[aria-label="Each run"]`);
    await task.waitForDisplayed();
    await browser.execute((el: HTMLTextAreaElement) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, "Write the daily report.");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, task);
    await browser.$('//*[@data-testid="settings-panel"]//button[normalize-space()="Save"]').click();
    await browser.waitUntil(async () => (c.config().schedule as { task?: string } | null)?.task === "Write the daily report.");
    const schedule = c.config().schedule as { time: string; everyMinutes: number | null };
    assert.deepEqual([schedule.time, schedule.everyMinutes], ["08:00", null]);

    const r1 = await c.EXCH(1);
    const S1 = session(c.chatRun("m1")).id;
    c.usage(110000);
    const r2 = await c.EXCH(2);
    c.usage(null);
    const n0 = (await c.messages()).length;
    const runs0 = c.chatRuns().length;
    await browser.$(button("Run now")).click();
    await browser.waitUntil(async () => (await c.messages()).slice(n0).some((m) => m.type === "agent" && !!m.text), { timeout: 20_000 });
    await waitForRunEnd(browser, 20_000);
    await sleep(300);
    const tail = (await c.messages()).slice(n0);
    assert.equal(c.sumcount(), 1);
    assert.equal(tail.length, 3, JSON.stringify(tail));
    assert.ok(tail[0].type === "system" && /Run now/.test(tail[0].text ?? ""), `job header: ${tail[0].text}`);
    assert.deepEqual([tail[1].type, tail[1].text], ["system", NOTE(NAME)]);
    assert.deepEqual([tail[2].type, tail[2].job], ["agent", true]);
    const job = c.chatRuns()[runs0];
    assert.ok(session(job).id && session(job).id !== S1 && !session(job).resume, JSON.stringify(session(job)));
    const block = BLOCK(["User: m1", `Bot: ${r1}`, "User: m2", `Bot: ${r2}`]);
    assert.ok(job.prompt.startsWith(`${block}\n\n`), job.prompt);
    assert.ok(job.prompt.slice(block.length).includes("Write the daily report."), job.prompt);

    const t3 = await c.SEND("m3");
    await settle();
    const m3 = c.chatRun("m3");
    assert.deepEqual(session(m3), { id: undefined, resume: session(job).id });
    assert.ok(!m3.prompt.includes(RC_OPEN));
    assertNoNote(t3, "m3");
  }));

// ================= I. Stop (AC-11) =================

test('TC-007-26: Stop while memory is being saved shows "Stopped", keeps the old session and no note; the next message tries again', () =>
  withApp(async (c) => {
    const { browser } = c;
    await c.preBotC();
    await c.EXCH(1);
    const S1 = session(c.chatRun("m1")).id;
    c.usage(110000);
    await c.EXCH(2);
    c.fakeMem("ok", 10);
    const version = c.memoryVersion();
    const n0 = (await c.messages()).length;
    await send(browser, NAME, "m3");
    await browser.$('button[aria-label="Stop"]').waitForExist({ timeout: 2000 });
    // Stop while the summarizer runs: its call is logged when it starts.
    await browser.waitUntil(async () => c.sumcount() === 1, { timeout: 2000, interval: 20, timeoutMsg: "the flush never started" });
    await browser.$('button[aria-label="Stop"]').click();
    await browser.$('button[aria-label="Send"]').waitForExist({ timeout: 10_000 });
    await settle();
    const tail = (await c.messages()).slice(n0);
    assert.deepEqual(
      tail.map((m) => [m.type, m.text]),
      [
        ["user", "m3"],
        ["system", "Stopped"],
      ],
    );
    assert.equal(c.hasChatRun("m3"), false, "no CHATRUN for m3");
    assert.equal(c.claudeSession(), S1);
    assert.equal(c.rotateRevs(), 0);
    assert.equal(c.memoryVersion(), version);
    const K = c.sumcount();
    assert.equal(K, 1, "the stopped flush");

    c.fakeMem("ok");
    c.usage(null);
    const t4 = await c.SEND("m4");
    assert.equal(c.sumcount(), K + 1);
    const m4 = c.chatRun("m4");
    const log = c.log();
    const lastSum = log.findLastIndex(isSummarizer);
    assert.ok(lastSum < log.findIndex((a) => !a.includes("--json-schema") && at(a, "--session-id") === session(m4).id), "the new SUMCALL comes first");
    assert.ok(session(m4).id && session(m4).id !== S1 && !session(m4).resume, JSON.stringify(session(m4)));
    assertNoteBetween(t4, "m4");
    assert.equal(c.rotateRevs(), 1);
  }));
