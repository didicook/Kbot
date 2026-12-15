// Background memory call limit (TASK-010): a summarizer call that runs in the
// background (after a turn or when idle) is ended at the call limit, the CLI
// is killed, nothing is written, and 3 timeouts in a row pause automatic
// updates with the "it took too long." reason.
//
// The rules themselves (120 s, the idle gate and backoff, chunks, cancel) are
// proven by the Rust tests in `src-tauri/src/memory_tc010_tests.rs` with
// virtual time. This file is TC-10 of the task's e2e-cases.md: the same path
// in the real app. The e2e build reads KBOT_MEMORY_CALL_SECS, so the limit is
// 2 s here. The summarizer is fake-claude's memory branch (FAKE_CLAUDE_MEMORY);
// a `holdFile` that is never written makes it hang.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

const MARKER = "You keep the long-term memory of a bot in Kbot.";
const REPLY1 = {
  summary: "User is testing Kbot memory.",
  add: [{ kind: "fact", text: "The user is testing Kbot.", importance: 2 }],
  update: [],
  remove: [],
};
const HUNG_REPLY = {
  summary: "User keeps two facts.",
  add: [{ kind: "fact", text: "Project codename is Falcon.", importance: 2 }],
  update: [],
  remove: [],
};
const STOPPED = "Couldn't update memory: it took too long.";
const PAUSED = `${STOPPED} Automatic updates are paused until Kbot restarts. Update now tries again.`;
const DIALOG = '//*[@role="dialog"]';
const PANEL = '//*[@role="tabpanel"][@aria-label="Memory"]';
const MEMORY_TAB = `${DIALOG}//button[@role="tab"][contains(., "Memory")]`;

interface Memory {
  summary: string;
  version: number;
  watermarkAt: number | null;
  items: { text: string }[];
  error: string | null;
}
interface Message {
  id: string;
  type: string;
  text?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Calls a Tauri command from the window; rejects with its error text. */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((value) => ({ value }))
        .catch((e) => ({ failed: String(e) })),
    cmd,
    args,
  )) as { value?: T; failed?: string };
  if (out.failed !== undefined) throw new Error(out.failed);
  return out.value as T;
}

/** Polls `ok` every 250 ms; fails after `ms`. */
async function poll(ok: () => Promise<boolean> | boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

/**
 * pids of running fake-claude summarizer processes. The summarizer's system
 * prompt is in their argv; matching fake-claude too leaves out any real
 * Claude Code a Kbot app of the user's own may run.
 */
function summarizerPids(): number[] {
  try {
    return execFileSync("pgrep", ["-f", "fake-claude\\.ts.*keep the long-term memory of a bot"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches.
  }
}

/** Every 50 ms, records when each summarizer pid was first and last seen. */
function watchSummarizers() {
  const seen = new Map<number, { first: number; last: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const pid of summarizerPids()) {
      const s = seen.get(pid);
      if (s) s.last = now;
      else seen.set(pid, { first: now, last: now });
    }
  }, 50);
  return { seen, stop: () => clearInterval(timer) };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("TC-10: a hung background summarizer is killed at the call limit, memory is unchanged, and 3 timeouts pause auto updates", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const memoryFile = join(dataDir, "fake-memory.json");
  // Never written: a summarizer set to wait for it hangs until it is killed.
  const holdFile = join(dataDir, "summarizer-release");
  writeFileSync(memoryFile, JSON.stringify({ mode: "ok", ops: REPLY1 }));
  const session = await launch(dataDir, {
    KBOT_MEMORY_AUTO: "1",
    KBOT_MEMORY_CALL_SECS: "2",
    FAKE_CLAUDE_PROMPTS: prompts,
    FAKE_CLAUDE_MEMORY: memoryFile,
  });
  const { browser } = session;
  const name = "Timeout Bot";
  let botId = "";
  let watcher: ReturnType<typeof watchSummarizers> | undefined;

  const query = (sql: string, ...params: string[]) => {
    const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as Record<string, string | number | null>[];
    } finally {
      db.close();
    }
  };
  const summarizerCalls = () =>
    existsSync(prompts)
      ? readFileSync(prompts, "utf8")
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as { args: string[] })
          .filter((r) => (r.args[r.args.indexOf("--system-prompt") + 1] ?? "").startsWith(MARKER)).length
      : 0;
  const memory = () => invoke<Memory>(browser, "bot_memory", { botId });
  const said = async () =>
    (await invoke<Message[]>(browser, "get_messages", { botId })).filter((m) => m.type === "user" || m.type === "agent");
  const chatText = async () =>
    (await browser.execute(
      () => (document.querySelector('[role="log"][aria-label="Messages"]') ?? document.querySelector("main") ?? document.body).innerText,
    )) as string;
  const assertNoMemoryText = async (label: string) => {
    const text = await chatText();
    assert.ok(!/memory/i.test(text), `${label}: memory text in the chat: ${text.slice(0, 600)}`);
  };

  /** Sends `text` and waits until its reply is stored and the run has ended. */
  const exchange = async (text: string) => {
    const before = (await said()).length;
    await send(browser, name, text);
    await browser.waitUntil(
      async () => {
        const after = (await said()).slice(before);
        return after.length >= 2 && after.at(-1)!.type === "agent";
      },
      { timeout: 15_000, interval: 100, timeoutMsg: `no reply to ${text}` },
    );
    await waitForRunEnd(browser, 15_000);
  };

  /** Edit › Memory: the panel's text, the summary field's value and the item rows. */
  const memoryTab = async () => {
    await contextMenu(browser, name, "Edit");
    await browser.$(MEMORY_TAB).click();
    await browser.$(PANEL).waitForDisplayed();
    await browser.$(`${PANEL}//*[contains(text(), "of 2,000 tokens")]`).waitForDisplayed();
    const text = (await browser.execute(() => {
      const p = document.querySelector('[role="dialog"] [role="tabpanel"][aria-label="Memory"]') as HTMLElement;
      const fields = [...p.querySelectorAll("textarea, input")].map((f) => (f as HTMLInputElement).value).filter(Boolean);
      const rows = [...p.querySelectorAll("li[aria-label]")].map((li) => li.getAttribute("aria-label"));
      return [p.textContent, ...fields, ...rows].join("\n");
    })) as string;
    await browser.$(`${DIALOG}//button[normalize-space()="Cancel"]`).click();
    await browser.$(DIALOG).waitForExist({ reverse: true });
    return text;
  };

  try {
    // Given: a bot set up through "Chat with me", with memory on.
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

    // And a known memory state: one after-turn update that answers (10 pending messages).
    for (let n = 1; n <= 5; n++) await exchange(`k${n}`);
    await poll(async () => (await memory()).version === 1, "the known update (version 1)");
    await poll(() => summarizerPids().length === 0, "no summarizer running");
    const known = await memory();
    assert.equal(known.summary, REPLY1.summary);
    assert.deepEqual(
      known.items.map((i) => i.text),
      ["The user is testing Kbot."],
    );
    assert.equal(known.error, null);
    const knownTab = await memoryTab();
    assert.ok(knownTab.includes(REPLY1.summary) && knownTab.includes("The user is testing Kbot."), `known state in Edit › Memory: ${knownTab}`);
    const revisions = query("SELECT reason FROM bot_memory_revisions WHERE bot_id = ?", botId).length;

    // When the summarizer hangs and 3 after-turn updates come due one after another.
    writeFileSync(memoryFile, JSON.stringify({ mode: "ok", ops: HUNG_REPLY, holdFile }));
    const w = (watcher = watchSummarizers());
    const calls = summarizerCalls();
    const turns = [["h1", "h2", "h3", "h4", "h5"], ["h6"], ["h7"]];
    for (let k = 1; k <= 3; k++) {
      for (const t of turns[k - 1]) await exchange(t);
      await poll(() => summarizerCalls() === calls + k, `summarizer call ${k} to start`, 15_000);
      await poll(() => w.seen.size === k && summarizerPids().length === 0, `summarizer ${k} to be gone`, 15_000);
      await sleep(300);

      // Then the summarizer process is gone about 2 s after it started.
      const [pid, s] = [...w.seen.entries()][k - 1];
      const life = s.last - s.first;
      assert.ok(life >= 1000 && life <= 5000, `call ${k}: summarizer pid ${pid} was killed about 2 s after it started (seen for ${life} ms)`);
      assert.equal(alive(pid), false, `call ${k}: pid ${pid} no longer exists`);

      // And memory is unchanged, with no memory text in the chat.
      const m = await memory();
      assert.equal(m.version, known.version, `call ${k}: version unchanged`);
      assert.equal(m.summary, known.summary, `call ${k}: summary unchanged`);
      assert.deepEqual(
        m.items.map((i) => i.text),
        known.items.map((i) => i.text),
        `call ${k}: facts unchanged`,
      );
      assert.equal(m.watermarkAt, known.watermarkAt, `call ${k}: watermark unchanged`);
      if (k < 3) assert.equal(m.error, null, `call ${k}: no error before the 3rd timeout`);
      await assertNoMemoryText(`after call ${k}`);
    }

    // And after the 3rd, automatic updates are paused with the reason.
    await poll(async () => (await memory()).error !== null, "the stop reason after the 3rd timeout", 5000);
    assert.equal((await memory()).error, STOPPED);
    assert.equal(query("SELECT reason FROM bot_memory_revisions WHERE bot_id = ?", botId).length, revisions, "no revision saved by a timed-out call");
    const tab = await memoryTab();
    assert.ok(tab.includes(PAUSED), `Edit › Memory shows the paused text: ${tab}`);
    assert.ok(tab.includes(REPLY1.summary) && tab.includes("The user is testing Kbot."), "Edit › Memory keeps the known summary and fact");
    assert.ok(!tab.includes("Project codename is Falcon."), "the hung reply's fact never landed");
    await assertNoMemoryText("after the 3rd timeout");

    // And a further due turn starts no summarizer while paused.
    const paused = summarizerCalls();
    await exchange("h8");
    await sleep(3000);
    assert.equal(summarizerCalls(), paused, "no summarizer call while automatic updates are paused");
    assert.equal(w.seen.size, 3, "exactly 3 summarizers ran after the known update, all timed out");
  } finally {
    watcher?.stop();
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
