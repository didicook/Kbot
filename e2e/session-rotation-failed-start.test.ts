// Keep the recent conversation when a rotated turn fails to start (TASK-012):
// the P1 cases of `e2e-cases.md`, run on the desktop build with fake-claude.
//
// - FX-ROT: "Daily Report" set up through "Chat with me" (memory on, setting
//   100k), then one warm-up turn at USAGE(120000), so its session S_old is due
//   for rotation on the next message.
// - FAIL-START: FAKE_CLAUDE_FAIL_START_FILE is a one-shot marker file. While it
//   exists, the next chat run deletes it, logs its prompt, writes
//   "fake-claude: failed to start" to stderr and exits 1 without the init
//   event: a CLI that fails before the new session starts.
// - SUMCOUNT: summarizer runs in FAKE_CLAUDE_LOG, counted from after the
//   warm-up.
//
// TC-012-01, -02 and -03 are one continuous flow (mA fails before start, then
// mB recovers), so they are subtests of one app; the P2 cases TC-012-04, -05
// and -06 ride on the same flow. TC-012-07 (happy-path regression) is the
// existing e2e/session-rotation-cases.test.ts. The CONTROL case shows the
// marker is inert when not armed.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, button, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

// ---------- exact texts (e2e-cases.md) ----------
const MARKER = "You keep the long-term memory of a bot in Kbot.";
const NAME = "Daily Report";
const NOTE = `Long conversation: started fresh and kept what ${NAME} remembers.`;
// The shown line starts with this; for a bot on the user's own Claude Code
// setup the existing isolation hint follows (agent.rs, unchanged by TASK-012).
const ERR = "Claude Code stopped unexpectedly: fake-claude: failed to start";
const RC_OPEN = "<recent_conversation>";
const RC_CLOSE = "</recent_conversation>";

type Run = { args: string[]; prompt: string };
interface Message {
  id: string;
  type: string;
  text?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const isSummarizer = (args: string[]) => args.includes("--json-schema") && (at(args, "--system-prompt") ?? "").startsWith(MARKER);
const lastLine = (p: string) => p.trim().split("\n").at(-1) ?? "";
const session = (r: Run) => ({ id: at(r.args, "--session-id"), resume: at(r.args, "--resume") });
const shape = (ms: Message[]) => ms.map((x) => `${x.type}: ${x.text}`);
/** SETTLE: wait before asserting that something did not happen. */
const settle = () => sleep(3000);
/** The <recent_conversation> block's message lines, and what follows the close tag. */
function blockOf(prompt: string) {
  if (!prompt.startsWith(RC_OPEN)) return null;
  const end = prompt.indexOf(RC_CLOSE);
  const lines = prompt.slice(0, end).split("\n").slice(2).filter((l) => l.trim());
  return { lines, rest: prompt.slice(end + RC_CLOSE.length) };
}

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
async function withApp(body: (c: Case) => Promise<void>) {
  const c = await open();
  try {
    await body(c);
  } finally {
    await c.close();
  }
}

type Case = Awaited<ReturnType<typeof open>>;

async function open() {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const files = {
    log: join(dataDir, "claude-calls.jsonl"),
    prompts: join(dataDir, "claude-prompts.jsonl"),
    memory: join(dataDir, "fake-memory.json"),
    usage: join(dataDir, "fake-usage.json"),
    failStart: join(dataDir, "fail-start.marker"),
  };
  // FAKE_CLAUDE_MEMORY=ok with its default answer (a summary naming the last user line, plus one fact).
  writeFileSync(files.memory, JSON.stringify({ mode: "ok" }));
  writeFileSync(files.usage, "{}");
  let app: Awaited<ReturnType<typeof launch>>;
  try {
    app = await launch(dataDir, {
      FAKE_CLAUDE_LOG: files.log,
      FAKE_CLAUDE_PROMPTS: files.prompts,
      FAKE_CLAUDE_MEMORY: files.memory,
      FAKE_CLAUDE_USAGE_FILE: files.usage,
      FAKE_CLAUDE_FAIL_START_FILE: files.failStart,
    });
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
    files,
    get browser() {
      return app.browser;
    },
    async close() {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
    /** USAGE(x). */
    usage: (x: number) => writeFileSync(files.usage, JSON.stringify({ total: x })),
    /** Arms FAIL-START for the next chat run. */
    armFailStart: () => writeFileSync(files.failStart, "1"),
    chatRuns: () => jsonl<Run>(files.prompts).filter((r) => !r.args.includes("--json-schema")),
    /** CHATRUN(m): the chat run (no --json-schema) answering `m`. */
    chatRun(m: string) {
      const run = jsonl<Run>(files.prompts).findLast((r) => !r.args.includes("--json-schema") && lastLine(r.prompt) === m);
      assert.ok(run, `CHATRUN(${m})`);
      return run;
    },
    summarizerRuns: () => jsonl<Run>(files.prompts).filter((r) => isSummarizer(r.args)),
    sumcount: () => jsonl<string[]>(files.log).filter(isSummarizer).length - sumBase,
    size: () => ({ ...query("SELECT context_tokens, context_provider FROM bot_memory WHERE bot_id = ?", botId)[0] }),
    claudeSession: () => query("SELECT claude_session_id FROM bots WHERE id = ?", botId)[0].claude_session_id,
    summary: () => String(query("SELECT summary FROM bot_memory WHERE bot_id = ?", botId)[0].summary ?? ""),
    messages: () => invoke<Message[]>(app.browser, "get_messages", { botId }),
    notes: async () => (await c.messages()).filter((m) => m.type === "system" && m.text === NOTE),
    /** How many times `text` shows on the page. */
    domCount: (text: string) => app.browser.execute((t: string) => document.body.innerText.split(t).length - 1, text) as Promise<number>,

    /** FX-ROT: the bot, then one warm-up turn at USAGE(120000). Returns S_old. */
    async fxRot() {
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
      assert.equal((await invoke<Record<string, unknown>>(browser, "get_app_settings")).memoryRotateTokens, 100000, "setting 100k");
      assert.equal(JSON.parse(String(query("SELECT config FROM bots WHERE id = ?", botId)[0].config)).memory, true, "memory on");

      c.usage(120000);
      await c.SEND("warm-up");
      const S_old = session(c.chatRun("warm-up")).id;
      assert.ok(S_old, "warm-up started a session");
      assert.equal(c.claudeSession(), S_old);
      assert.deepEqual(c.size(), { context_tokens: 120000, context_provider: "claude" });
      assert.equal((await c.notes()).length, 0, "no note during the warm-up");
      sumBase = jsonl<string[]>(files.log).filter(isSummarizer).length;
      return S_old;
    },

    /** SEND(x): returns the messages stored from x on, once the reply is in and the run has ended. */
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
    /** SEND(x) for a run that fails: waits for the error line and the run's end, then SETTLE. */
    async SEND_FAIL(text: string) {
      const n0 = (await c.messages()).length;
      await send(app.browser, NAME, text);
      await waitForText(app.browser, ERR, 20_000);
      await waitForRunEnd(app.browser, 20_000);
      await settle();
      return (await c.messages()).slice(n0);
    },
  };
  return c;
}

// ================= TC-012-01..06: a rotated turn fails before start, then the next turn recovers =================
test("TC-012-01..06: a rotated turn that fails before start keeps the rotation pending; the next turn rotates with the recent conversation", () =>
  withApp(async (c) => {
    const S_old = await c.fxRot();
    const runs0 = c.chatRuns().length;

    // mA: the rotated turn (size 120000 ≥ 100k) fails before its session starts.
    c.armFailStart();
    const tA = await c.SEND_FAIL("mA");

    // TC-012-01 (P1): the existing error line, no note, no reply; the one-shot was consumed.
    assert.deepEqual(
      tA.map((m) => m.type),
      ["user", "system"],
      `TC-012-01: mA then one error line, no note, no reply: ${JSON.stringify(shape(tA))}`,
    );
    assert.equal(tA[0].text, "mA");
    assert.ok(tA[1].text?.startsWith(ERR), `TC-012-01: error line: ${tA[1].text}`);
    assert.equal(await c.domCount(ERR), 1, "TC-012-01: the error line shows once");
    assert.equal(await c.domCount(NOTE), 0, "TC-012-01: no note shown");
    assert.equal((await c.notes()).length, 0, "TC-012-01: no note stored");
    assert.equal(existsSync(c.files.failStart), false, "TC-012-01: the marker file was consumed");
    // mA's run did go out as a rotation (a new --session-id), it just never started.
    const runA = c.chatRuns().slice(runs0);
    assert.equal(runA.length, 1, "TC-012-01: one chat run for mA");
    assert.equal(session(runA[0]).resume, undefined, "TC-012-01: mA's run was rotated (no --resume)");

    // TC-012-04 (P2), before mB: the old session and its size are kept while the rotation is pending.
    assert.equal(c.claudeSession(), S_old, "TC-012-04: session still S_old before mB");
    assert.deepEqual(c.size(), { context_tokens: 120000, context_provider: "claude" }, "TC-012-04: size kept before mB");

    // mB: reports a size under 100k so mC won't rotate again (TC-012-04/-06).
    c.usage(20000);
    const tB = await c.SEND("mB");

    // TC-012-02 (P1): mB starts a new session with the <recent_conversation> block.
    const runB = c.chatRun("mB");
    const sB = session(runB);
    const S_new = sB.id;
    const blk = blockOf(runB.prompt);
    assert.ok(blk, `TC-012-02: mB's prompt starts with ${RC_OPEN}: ${runB.prompt}`);
    assert.ok(blk.rest.startsWith("\n\n"), "TC-012-02: a blank line after the block");
    assert.equal(lastLine(blk.rest), "mB", "TC-012-02: then the normal prompt");
    assert.equal(blk.lines.at(-1), "User: mA", "TC-012-02: the block's last line is User: mA");
    assert.ok(blk.lines.filter((l) => /^(User|Bot): /.test(l)).length <= 6, "TC-012-02: at most 6 messages in the block");
    assert.ok(S_new && S_new !== S_old, `TC-012-02: a new --session-id (${S_new} vs ${S_old})`);
    assert.ok(!runB.args.includes("--resume"), "TC-012-02: no --resume");
    assert.ok(tB.some((m) => m.type === "agent" && m.text === "Fake reply to: mB"), "TC-012-02: mB gets a normal reply");

    // TC-012-03 (P1): the note exactly once, after mA's error line and before mB's reply.
    const all = await c.messages();
    const iErr = all.findIndex((m) => m.type === "system" && m.text?.startsWith(ERR));
    const iNote = all.findIndex((m) => m.type === "system" && m.text === NOTE);
    const iReplyB = all.findIndex((m) => m.type === "agent" && m.text === "Fake reply to: mB");
    assert.equal(all.filter((m) => m.type === "system" && m.text === NOTE).length, 1, "TC-012-03: one note stored");
    assert.equal(await c.domCount(NOTE), 1, "TC-012-03: one note shown");
    assert.ok(iErr >= 0 && iErr < iNote && iNote < iReplyB, `TC-012-03: error ${iErr} < note ${iNote} < mB reply ${iReplyB}`);
    assert.deepEqual(shape(tB), ["user: mB", `system: ${NOTE}`, "agent: Fake reply to: mB"], "TC-012-03: mB, the note, then the reply");

    // TC-012-04 (P2), after mB: the new session and its size are stored.
    assert.equal(c.claudeSession(), S_new, "TC-012-04: session S_new after mB");
    assert.deepEqual(c.size(), { context_tokens: 20000, context_provider: "claude" }, "TC-012-04: new size after mB");

    // TC-012-05 (P2): memory saved on both rotated turns; mB's new session carries it.
    assert.equal(c.sumcount(), 2, "TC-012-05: SUMCOUNT = 2 (mA's flush and mB's flush)");
    const lastUsers = c.summarizerRuns().slice(-2).map((s) => s.prompt.split("\n").filter((l) => l.startsWith("User: ")).at(-1));
    assert.deepEqual(lastUsers, ["User: warm-up", "User: mA"], "TC-012-05: mB's flush folded mA");
    const memOk = c.summary();
    assert.ok(memOk.length > 0, "TC-012-05: saved memory (MEM_OK) is not empty");
    assert.ok((at(runB.args, "--system-prompt") ?? "").includes(memOk), "TC-012-05: mB's run carries MEM_OK");

    // TC-012-06 (P2): the next turn resumes S_new, with no block and no second note.
    const tC = await c.SEND("mC");
    await settle();
    const runC = c.chatRun("mC");
    assert.deepEqual(session(runC), { id: undefined, resume: S_new }, "TC-012-06: mC resumes S_new");
    assert.ok(!runC.prompt.includes(RC_OPEN), "TC-012-06: no block in mC's prompt");
    assert.deepEqual(shape(tC), ["user: mC", "agent: Fake reply to: mC"], "TC-012-06: no note on mC");
    assert.equal((await c.notes()).length, 1, "TC-012-06: still exactly one note");
    assert.equal(c.sumcount(), 2, "TC-012-06: no flush on mC");
  }));

// ================= CONTROL: FAIL-START not armed =================
test("CONTROL: with the fail-start marker not armed, the rotated turn shows the note and replies", () =>
  withApp(async (c) => {
    const S_old = await c.fxRot();
    c.usage(20000);
    const t = await c.SEND("mA");
    assert.deepEqual(shape(t), ["user: mA", `system: ${NOTE}`, "agent: Fake reply to: mA"]);
    const s = session(c.chatRun("mA"));
    assert.ok(s.id && s.id !== S_old && !s.resume, "a new session");
    assert.equal(c.claudeSession(), s.id);
  }));
