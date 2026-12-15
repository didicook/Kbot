// Memory compaction (TASK-005): Kbot folds new chat messages into the bot's
// memory in the background (after a turn, when the chat is idle, and on
// `flush_memory`). Other suites launch with KBOT_MEMORY_AUTO=0 (see
// `launch`); these turn it on. The summarizer is fake-claude's memory branch,
// driven by the FAKE_CLAUDE_MEMORY file ({mode, delayMs, holdFile, ops}); every call is
// logged to FAKE_CLAUDE_PROMPTS. Memory has no UI yet (TASK-006), so the
// tests read it through the commands.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, NOOP_SUMMARIZER, send, waitForRunEnd, waitForText } from "./app.ts";

const MARKER = "You keep the long-term memory of a bot in Kbot.";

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
 * The error comes back as `failed`, not `error`: WebDriver reads a result with
 * an `error` key as a failed command and retries it, which would run a
 * failing flush several times.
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
  watermarkAt: number | null;
  items: MemoryItem[];
  error: string | null;
}

interface Message {
  id: string;
  createdAt: number;
  type: string;
  text?: string;
  job?: boolean;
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

/** One app with a bot that skipped setup, and helpers around it. */
async function start(name: string, env: Record<string, string> = {}) {
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const memoryFile = join(dataDir, "fake-memory.json");
  const session = await launch(dataDir, { KBOT_MEMORY_AUTO: "1", FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_MEMORY: memoryFile, ...env });
  const { browser } = session;
  await createBot(browser, name);
  await waitForText(browser, `Hi, I'm ${name}!`);
  await browser.$(button("Skip setup")).click();
  const botId = String(query("SELECT id FROM bots")[0].id);
  const summarizer = () => lines<Run>(prompts).filter(isSummarizer);
  const chats = () => lines<Run>(prompts).filter((r) => !r.args.includes("--json-schema"));
  return {
    session,
    browser,
    botId,
    summarizer,
    chats,
    fake: (conf: object) => writeFileSync(memoryFile, JSON.stringify(conf)),
    memory: () => invoke<Memory>(browser, "bot_memory", { botId }),
    flush: () => invoke<null>(browser, "flush_memory", { botId }),
    messages: () => invoke<Message[]>(browser, "get_messages", { botId }),
    save: (config: Record<string, unknown>) => invoke(browser, "update_bot_config", { botId, config }),
    config: () => JSON.parse(String(query("SELECT config FROM bots WHERE id = ?", botId)[0].config)) as Record<string, unknown>,
    async turn(text: string) {
      await send(browser, name, text);
      await waitForText(browser, `Fake reply to: ${text}`);
      await waitForRunEnd(browser);
    },
    /** Polls `bot_memory` until `ok` holds (10 s). */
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
}

/** Listens for `kbot://memory` in the window; `count()` returns how many arrived. */
async function listenForMemoryEvents(browser: Browser) {
  await browser.execute(async () => {
    type W = {
      __TAURI_INTERNALS__: {
        invoke: (cmd: string, args: object) => Promise<unknown>;
        transformCallback: (cb: (e: { payload: unknown }) => void) => number;
      };
      __e2eMemoryEvents: unknown[];
    };
    const w = window as unknown as W;
    w.__e2eMemoryEvents = [];
    await w.__TAURI_INTERNALS__.invoke("plugin:event|listen", {
      event: "kbot://memory",
      target: { kind: "Any" },
      handler: w.__TAURI_INTERNALS__.transformCallback((e) => w.__e2eMemoryEvents.push(e.payload)),
    });
  });
  const count = async () =>
    (await browser.execute(() => (window as unknown as { __e2eMemoryEvents: unknown[] }).__e2eMemoryEvents.length)) as number;
  /**
   * How many arrived, polled up to 2 s for `want` (the event is emitted
   * after the write, so it can come after the new version is readable),
   * then rechecked 300 ms later so an extra one shows.
   */
  return async (want: number) => {
    const deadline = Date.now() + 2_000;
    while ((await count()) < want && Date.now() < deadline) await sleep(100);
    await sleep(300);
    return count();
  };
}

async function clearChat(browser: Browser, name: string) {
  await contextMenu(browser, name, "Clear History");
  await waitForText(browser, `Delete all messages with ${name}?`);
  await browser.$('//*[@role="alertdialog"]//button[normalize-space()="Clear History"]').click();
  // It saves memory first (TASK-006), then clears and closes.
  await browser.$('[role="alertdialog"]').waitForExist({ reverse: true, timeout: 15_000 });
}

test("after the 5th reply memory updates in the background with one Haiku call; the live session isn't told, the next one is", async () => {
  const name = "Compact Bot";
  const app = await start(name);
  try {
    const events = await listenForMemoryEvents(app.browser);
    // AC-4: 4 exchanges (8 messages) are below the thresholds.
    for (let n = 1; n <= 4; n++) await app.turn(`msg ${n}`);
    await sleep(1500);
    assert.equal(app.summarizer().length, 0, "no summarizer call below 10 messages");
    assert.equal((await app.memory()).version, 0);

    // AC-1: the 5th reply makes 10 pending messages.
    await app.turn("msg 5");
    const m = await app.waitForMemory((m) => m.version === 1, "version 1");
    assert.equal(m.summary, "Fake summary of 10 messages. Last: msg 5");
    assert.deepEqual(m.items.map((i) => [i.source, i.kind, i.text]), [["auto", "fact", "Talked about: msg 5"]]);
    const reply5 = (await app.messages()).filter((x) => x.type === "agent").at(-1)!;
    assert.equal(reply5.text, "Fake reply to: msg 5");
    assert.equal(m.watermarkAt, reply5.createdAt);
    assert.equal(m.error, null);
    assert.deepEqual(query("SELECT reason FROM bot_memory_revisions WHERE bot_id = ?", app.botId).map((r) => r.reason), ["auto"]);
    assert.equal(await events(1), 1, "one kbot://memory");

    const calls = app.summarizer();
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(at(call.args, "--model"), "claude-haiku-5-5");
    assert.equal(at(call.args, "--effort"), "low");
    assert.ok(at(call.args, "--json-schema"));
    assert.ok(!call.args.includes("--resume") && call.args.includes("--no-session-persistence"));
    assert.ok(!(at(call.args, "--system-prompt") ?? "").includes("# Memory"));
    const body = call.prompt.split("New messages since the last update (oldest first):\n\n")[1];
    const want = [1, 2, 3, 4, 5].flatMap((n) => [`User: msg ${n}`, `Bot: Fake reply to: msg ${n}`]).join("\n\n");
    assert.equal(body, want);

    // AC-13: the live session gets no <memory_update> for an automatic change.
    await app.turn("msg 6");
    const m6 = app.chats().at(-1)!;
    assert.ok(m6.prompt.endsWith("msg 6") && at(m6.args, "--resume"));
    assert.ok(!m6.prompt.includes("<memory_update>"));
    // After Clear History the next new session's # Memory holds it. Clear
    // History first saves msg 6 into memory (TASK-006); the summarizer
    // learns nothing new from it here.
    app.fake(NOOP_SUMMARIZER);
    await clearChat(app.browser, name);
    const flushed = app.summarizer();
    assert.equal(flushed.length, 2, "one more call: Clear History's flush");
    assert.ok(flushed[1].prompt.endsWith("User: msg 6\n\nBot: Fake reply to: msg 6"), flushed[1].prompt);
    await app.turn("msg 7");
    const m7 = app.chats().at(-1)!;
    assert.ok(at(m7.args, "--session-id") && !at(m7.args, "--resume"));
    const sp = at(m7.args, "--system-prompt")!;
    assert.ok(sp.includes("## Summary\nFake summary of 10 messages. Last: msg 5\n"), sp);
    assert.ok(sp.includes("- (fact) Talked about: msg 5\n"), sp);
    assert.equal(app.summarizer().length, 2, "no call for msg 7");
  } finally {
    await app.session.close();
  }
});

test("the user keeps chatting while memory updates; the turn still running isn't folded", async () => {
  const name = "Busy Bot";
  const app = await start(name);
  try {
    // The summarizer answers only once `release` exists, so turn 6 surely
    // runs while it is still busy, however slow the machine.
    const release = join(dataDir, "release-summarizer");
    app.fake({ mode: "ok", holdFile: release });
    for (let n = 1; n <= 5; n++) await app.turn(`msg ${n}`);
    // AC-2: no "Wait for the current reply" while the summarizer runs.
    await app.turn("msg 6");
    for (const deadline = Date.now() + 10_000; app.summarizer().length === 0 && Date.now() < deadline; ) await sleep(100);
    assert.equal(app.summarizer().length, 1, "the summarizer was called and is held");
    assert.equal((await app.memory()).version, 0, "reply 6 came before the summarizer finished");
    assert.deepEqual(await invoke<string[]>(app.browser, "running_bots"), [], "compaction holds no run ticket");
    writeFileSync(release, "");
    const m = await app.waitForMemory((m) => m.version === 1, "version 1");
    const agents = (await app.messages()).filter((x) => x.type === "agent");
    assert.equal(m.watermarkAt, agents.at(-2)!.createdAt, "watermark = reply 5");
    assert.equal(m.summary, "Fake summary of 10 messages. Last: msg 5");
    const pending = query(
      "SELECT COUNT(*) AS n FROM messages WHERE bot_id = ? AND json_extract(body, '$.type') IN ('user', 'agent') AND created_at > ?",
      app.botId,
      m.watermarkAt!,
    );
    assert.equal(Number(pending[0].n), 2, "message 6 and reply 6 are still pending");
    assert.equal(app.summarizer().length, 1, "the turn after it was skipped while one was running");
  } finally {
    await app.session.close();
  }
});

test("the summarizer never changes or removes facts the user added or pinned", async () => {
  const app = await start("Keeper Bot");
  try {
    await app.turn("msg 1");
    await app.flush();
    const auto = (await app.memory()).items.find((i) => i.source === "auto")!;
    assert.equal(auto.text, "Talked about: msg 1");
    // update_memory_item returns the whole memory after the change (TASK-011).
    const afterPin = await invoke<Memory>(app.browser, "update_memory_item", {
      botId: app.botId,
      itemId: auto.id,
      patch: { pinned: true },
      expectedVersion: null,
    });
    const pinned = afterPin.items.find((i) => i.id === auto.id)!;
    assert.equal(pinned.pinned, true);
    const user = await invoke<MemoryItem>(app.browser, "add_memory_item", {
      botId: app.botId,
      kind: "preference",
      text: "Answer in Vietnamese",
      pinned: false,
    });
    const before = await app.memory();
    app.fake({
      mode: "ok",
      ops: {
        summary: "Second summary.",
        add: [{ kind: "decision", text: "Use Postgres", importance: 3 }],
        update: [
          { id: user.id, text: "changed" },
          { id: pinned.id, text: "changed too" },
        ],
        remove: [user.id, pinned.id],
      },
    });
    await app.turn("msg 2");
    await app.flush();
    const after = await app.memory();
    for (const kept of [user, pinned]) {
      assert.deepEqual(
        after.items.find((i) => i.id === kept.id),
        before.items.find((i) => i.id === kept.id),
        kept.text,
      );
    }
    assert.ok(after.items.some((i) => i.text === "Use Postgres" && i.source === "auto"));
    assert.equal(after.summary, "Second summary.");
    const prompt = app.summarizer().at(-1)!.prompt;
    assert.ok(prompt.includes("Facts the user keeps (read-only):\n- (fact) Talked about: msg 1\n- (preference) Answer in Vietnamese\n"), prompt);
    assert.ok(!prompt.includes(user.id) && !prompt.includes(pinned.id), "no ids for protected facts");
  } finally {
    await app.session.close();
  }
});

test("3 failures in a row stop automatic updates and set the error; a successful flush clears it", async () => {
  const app = await start("Failing Bot");
  try {
    app.fake({ mode: "fail" });
    await app.turn("msg 1");
    for (let n = 1; n <= 3; n++) {
      await assert.rejects(app.flush(), { message: "Couldn't update memory: Fake summarizer failed" });
      const m = await app.memory();
      assert.deepEqual([m.version, m.watermarkAt], [0, null], "nothing written");
      assert.equal(m.error, n < 3 ? null : "Couldn't update memory: Fake summarizer failed");
    }
    // Stopped: turns over the threshold make no call.
    for (let n = 2; n <= 6; n++) await app.turn(`msg ${n}`);
    await sleep(1500);
    assert.equal(app.summarizer().length, 3);
    const said = (await app.messages()).map((x) => x.text ?? "").join("\n");
    assert.ok(!/memory/i.test(said), "nothing about memory in the chat");
    // An invalid reply is a failure too (still stopped).
    app.fake({ mode: "invalid" });
    await assert.rejects(app.flush(), { message: "Couldn't update memory: the summarizer's reply wasn't valid." });
    // A flush ignores the stop; its success clears the error.
    app.fake({ mode: "ok" });
    await app.flush();
    const m = await app.memory();
    assert.equal(m.error, null);
    assert.equal(m.version, 1);
    assert.equal(m.summary, "Fake summary of 12 messages. Last: msg 6");
    // Nothing pending: a flush makes no call.
    await app.flush();
    assert.equal(app.summarizer().length, 5);
  } finally {
    await app.session.close();
  }
});

test("memory off: no calls; switched back on, it learns what was said while it was off", async () => {
  const app = await start("Switch Bot");
  try {
    await app.save({ ...app.config(), memory: false });
    for (let n = 1; n <= 6; n++) await app.turn(`off ${n}`);
    await sleep(1500);
    assert.equal(app.summarizer().length, 0);
    await app.flush();
    assert.equal(app.summarizer().length, 0, "a flush with memory off makes no call");
    // Owner decision: turning it on folds in the off period, in the background.
    await app.save({ ...app.config(), memory: true });
    const m = await app.waitForMemory((m) => m.version === 1, "version 1");
    assert.equal(m.summary, "Fake summary of 12 messages. Last: off 6");
    const newest = (await app.messages()).filter((x) => x.type === "agent").at(-1)!;
    assert.equal(m.watermarkAt, newest.createdAt);
    assert.equal(app.summarizer().length, 1);
    assert.ok(app.summarizer()[0].prompt.includes("User: off 1\n\nBot: Fake reply to: off 1"));
    await app.flush();
    assert.equal(app.summarizer().length, 1, "nothing left to fold");
  } finally {
    await app.session.close();
  }
});

test("job results are marked and the chat looks the same", async () => {
  const name = "Job Bot";
  const app = await start(name, { KBOT_MEMORY_AUTO: "0" });
  try {
    await app.turn("hello");
    await app.save({ ...app.config(), schedule: { time: "08:00", task: "Brief me" } });
    await invoke(app.browser, "run_now", { botId: app.botId });
    await waitForText(app.browser, "Fake reply to: Brief me");
    await waitForRunEnd(app.browser);
    const agents = (await app.messages()).filter((x) => x.type === "agent");
    assert.deepEqual(
      agents.map((x) => [x.text, x.job]),
      [
        ["Fake reply to: hello", undefined],
        ["Fake reply to: Brief me", true],
      ],
    );
    const stored = query("SELECT body FROM messages WHERE bot_id = ? AND json_extract(body, '$.type') = 'agent' ORDER BY created_at", app.botId);
    assert.deepEqual(
      stored.map((r) => JSON.parse(String(r.body))),
      [
        { type: "agent", text: "Fake reply to: hello" },
        { type: "agent", text: "Fake reply to: Brief me", job: true },
      ],
    );
    // Auto off (the default for other suites): no background call at all.
    assert.equal(app.summarizer().length, 0);
  } finally {
    await app.session.close();
  }
});
