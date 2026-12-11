// Memory in the model's context (TASK-004): the P1 cases of `e2e-cases.md`,
// as written, in the desktop build with the fake CLIs. `memory-inject.test.ts`
// walks the same behaviour as longer stories; this file checks each case's
// exact Given/When/Then: the `# Memory` block and where it sits in the system
// instructions, and the exact `<memory_update>` text in front of a prompt.
//
// Each case launches the app with a fresh data folder and its own bot(s).
// Memory has no UI yet (TASK-006), so it is changed through the commands.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, noopSummarizer, send, waitForRunEnd, waitForText } from "./app.ts";

// ---------- exact texts (e2e-cases.md "Exact texts") ----------
const INTRO =
  "What you remember from earlier conversations with this user. It can be out of date: if the user says otherwise, the user is right.";
const P_LINE = "- (preference) Always answer in Vietnamese.";
const D_LINE = "- (decision) Use Postgres for the reporting DB.";
const BLOCK_P = `# Memory\n${INTRO}\n\n## Facts\n${P_LINE}`;
const BLOCK_PD = `# Memory\n${INTRO}\n\n## Facts\n${D_LINE}\n${P_LINE}`;
const FORM1 = "The user changed what you remember. Where this differs from what you were told before, this is right.";
const TIME_LINE = /^\[[A-Z][a-z]+, [A-Z][a-z]+ \d{1,2}, \d{4}, \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)\]$/;

let dataDir: string;
let files: { claudeLog: string; claudePrompts: string; agyLog: string; agySessions: string };

/**
 * PRE-DESK: a fresh data folder and the app with every fake CLI log on. Set up
 * per case rather than in `beforeEach`, which would also run before each
 * Examples row (subtest) and swap the folder under the running app.
 */
function open(t: TestContext) {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const dir = dataDir;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  files = {
    claudeLog: join(dataDir, "claude-calls.jsonl"),
    claudePrompts: join(dataDir, "claude-prompts.jsonl"),
    agyLog: join(dataDir, "agy-calls.jsonl"),
    agySessions: join(dataDir, "agy-sessions.txt"),
  };
  return launch(dataDir, {
    FAKE_CLAUDE_LOG: files.claudeLog,
    FAKE_CLAUDE_PROMPTS: files.claudePrompts,
    FAKE_AGY_LOG: files.agyLog,
    FAKE_AGY_SESSIONS: files.agySessions,
    // Clear History saves memory first (TASK-006); here it learns nothing.
    ...noopSummarizer(dataDir),
  });
}

// ---------- fake CLI logs ----------
interface Run {
  args: string[];
  prompt: string;
}

const jsonl = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as T)
    : [];
/** Every fake-claude `-p` call (chat turns and structured calls), in order. */
const claudeAll = () => jsonl<Run>(files.claudePrompts);
/** Chat turns only (no `--json-schema`). */
const claudeRuns = () => claudeAll().filter((r) => !r.args.includes("--json-schema"));
/** fake-agy chat turns (print mode, no `--json-schema`). */
const agyRuns = () =>
  jsonl<{ args: string[]; prompt?: string }>(files.agyLog).filter(
    (r) => r.args.at(-1) === "-p=" && !r.args.includes("--json-schema"),
  ) as Run[];

const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const systemPrompt = (r: Run) => at(r.args, "--system-prompt") ?? "";
const isNewSession = (r: Run) => !!at(r.args, "--session-id") && !r.args.includes("--resume");
const count = (s: string, sub: string) => s.split(sub).length - 1;

/** PLACED(B): `\n\n` + B + `\n\n# Access`, `# Instructions` before `# Memory`, exactly one `# Memory`. */
function assertPlaced(sp: string, block: string, job?: string) {
  assert.ok(sp.includes(`\n\n${block}\n\n# Access`), `PLACED block:\n${sp}`);
  assert.ok(sp.indexOf("# Instructions") >= 0 && sp.indexOf("# Instructions") < sp.indexOf("# Memory"), sp);
  if (job) assert.ok(sp.indexOf(job) >= 0 && sp.indexOf(job) < sp.indexOf("# Memory"), `${job} before # Memory:\n${sp}`);
  assert.equal(count(sp, "# Memory"), 1, "exactly one # Memory");
}

/** Plain prompt: the time line, a blank line, the message; no `<memory_update>`. */
function assertPlain(prompt: string, msg: string) {
  const m = prompt.match(/^(\[[^\n]*\])\n\n([\s\S]*)$/);
  assert.ok(m && TIME_LINE.test(m[1]), `starts with the time line: ${JSON.stringify(prompt)}`);
  assert.equal(m[2], msg);
  assert.ok(!prompt.includes("<memory_update>"));
}

/** UPDATE(body): `<memory_update>\n` + body + `\n</memory_update>\n\n`, then a plain prompt. */
function assertUpdate(prompt: string, body: string, msg: string) {
  const head = `<memory_update>\n${body}\n</memory_update>\n\n`;
  assert.ok(prompt.startsWith(head), `expected the update:\n${head}\ngot:\n${prompt}`);
  assertPlain(prompt.slice(head.length), msg);
}

/** Splits an agy prompt into the `<system_instructions>` text and what follows it. */
function systemInstructions(prompt: string) {
  const open = "<system_instructions>\n";
  const close = "</system_instructions>";
  assert.ok(prompt.startsWith(open) && prompt.includes(close), `starts with <system_instructions>: ${prompt.slice(0, 200)}`);
  const end = prompt.indexOf(close);
  return { inner: prompt.slice(open.length, end), after: prompt.slice(end + close.length) };
}

// ---------- app ----------
const query = (sql: string, ...params: string[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number | null>[];
  } finally {
    db.close();
  }
};

const readBot = (name: string) => {
  const [row] = query("SELECT id, config, antigravity_session_id FROM bots WHERE name = ?", name);
  const injected = query("SELECT injected FROM bot_memory WHERE bot_id = ?", String(row.id))[0]?.injected;
  return {
    id: String(row.id),
    config: JSON.parse(String(row.config)) as Record<string, unknown>,
    agySession: row.antigravity_session_id as string | null,
    injected: JSON.parse(String(injected ?? "{}")) as Record<string, number>,
  };
};

/** The command's own error text, without WebDriver's wrapper. */
const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/** Calls a Tauri command from the window; rejects with its exact error text. */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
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

/** The chat's text (the main section). */
/** The chat's messages only (not the composer's "/" menu, which can list /memory). */
const chatText = async (browser: Browser) =>
  (await browser.execute(
    () => (document.querySelector('[role="log"][aria-label="Messages"]') ?? document.querySelector("main") ?? document.body).innerText,
  )) as string;

/** PRE-BOT-C / PRE-BOT-A: New bot, then onboarding as a chat bot until "Setup complete". */
async function newChatBot(browser: Browser, name: string, image = "bot01") {
  await createBot(browser, name, image);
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
}

/** Makes Antigravity the app's AI agent (Kbot > Settings… > AI Providers), so new bots run on it. */
async function useAntigravity(browser: Browser) {
  await browser.$('button[aria-label="New"]').waitForDisplayed({ timeout: 10_000 });
  await browser.keys(["Control", ","]);
  const tab = browser.$('//*[@role="dialog"]//*[@role="tab"][normalize-space()="AI Providers"]');
  await tab.waitForDisplayed();
  await tab.click();
  const option = browser.$('//*[@role="radiogroup"][@aria-label="AI agent"]/*[@role="radio"][contains(., "Antigravity")]');
  await option.waitForDisplayed({ timeout: 10_000 });
  await option.click();
  await browser.waitUntil(async () => (await option.getAttribute("aria-checked")) === "true");
  await waitForText(browser, "Antigravity CLI is installed and signed in");
  await browser.$('[aria-label="Close settings"]').click();
  await browser.$('[role="dialog"]').waitForExist({ reverse: true });
}

/** SEND(x): sends, waits for the reply and the run's end; returns the chat runs it made (last = the reply's). */
async function SEND(browser: Browser, name: string, text: string, cli: "claude" | "agy" = "claude") {
  const runs = cli === "agy" ? agyRuns : claudeRuns;
  const before = runs().length;
  await send(browser, name, text);
  await waitForText(browser, `${cli === "agy" ? "Agy" : "Fake"} reply to: ${text}`, 15_000);
  await waitForRunEnd(browser, 15_000);
  const made = runs().slice(before);
  const run = made.at(-1);
  assert.ok(run && run.prompt.endsWith(`\n\n${text}`), `the run for ${text}`);
  return { run, made };
}

const addItem = (browser: Browser, botId: string, kind: string, text: string) =>
  invoke<{ id: string }>(browser, "add_memory_item", { botId, kind, text, pinned: false });
/** SEED-P → fact P. */
const seedP = (browser: Browser, botId: string) => addItem(browser, botId, "preference", "Always answer in Vietnamese.");
/** SEED-PD → facts P and D (D newer, listed first). */
async function seedPD(browser: Browser, botId: string) {
  const p = await seedP(browser, botId);
  await new Promise((r) => setTimeout(r, 5));
  const d = await addItem(browser, botId, "decision", "Use Postgres for the reporting DB.");
  return { p, d };
}
const deleteItem = (browser: Browser, botId: string, itemId: string) => invoke(browser, "delete_memory_item", { botId, itemId });
/** update_bot_config with the bot's current config and only `patch` changed. */
const updateConfig = (browser: Browser, name: string, patch: Record<string, unknown>) => {
  const bot = readBot(name);
  return invoke(browser, "update_bot_config", { botId: bot.id, config: { ...bot.config, ...patch } });
};

async function clearHistory(browser: Browser, name: string) {
  await contextMenu(browser, name, "Clear History");
  await waitForText(browser, `Delete all messages with ${name}?`);
  await browser.$('//*[@role="alertdialog"]//button[normalize-space()="Clear History"]').click();
  // It saves memory first (TASK-006), then clears and closes.
  await browser.$('[role="alertdialog"]').waitForExist({ reverse: true, timeout: 15_000 });
}

// ================= A. Memory in a new session (AC-1, AC-2) =================

test("TC-004-01: Claude — the first message starts a session with the bot's memory in --system-prompt", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    const name = "Memo One";
    await newChatBot(browser, name);
    await seedPD(browser, readBot(name).id);

    const { run } = await SEND(browser, name, "hello");
    assert.ok(isNewSession(run), "new session: --session-id, no --resume");
    assertPlaced(systemPrompt(run), BLOCK_PD);
    assertPlain(run.prompt, "hello");
    const chat = await chatText(browser);
    assert.ok(chat.includes("Fake reply to: hello"));
    assert.ok(!/memory/i.test(chat), "no message about memory in the chat");
  } finally {
    await session.close();
  }
});

test("TC-004-02: Antigravity — the first message carries the memory inside <system_instructions>", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    await useAntigravity(browser);
    const name = "Agy One";
    await newChatBot(browser, name);
    // The bot keeps `provider: null` and follows the app's choice (Antigravity),
    // so what proves PRE-BOT-A is which CLI ran the turn.
    await seedP(browser, readBot(name).id);

    const { run } = await SEND(browser, name, "hello", "agy");
    assert.equal(claudeRuns().length, 0, "the turn ran on agy, not Claude");
    assert.equal(at(run.args, "--conversation"), undefined, "a new conversation");
    const { inner, after } = systemInstructions(run.prompt);
    assertPlaced(inner, BLOCK_P);
    assert.ok(!after.includes("<memory_update>"));
    assert.ok((await chatText(browser)).includes("Agy reply to: hello"));
  } finally {
    await session.close();
  }
});

test("TC-004-04: no # Memory section when memory is empty or only archived; summary-only memory has no ## Facts", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;

    await t.test("never touched (empty)", async () => {
      await newChatBot(browser, "Empty Bot", "bot01");
      const { run } = await SEND(browser, "Empty Bot", "hello");
      const sp = systemPrompt(run);
      assert.ok(isNewSession(run));
      assert.ok(!sp.includes("# Memory"), sp);
      const instructions = sp.slice(sp.indexOf("# Instructions"));
      assert.equal(instructions.slice(1).match(/\n\n# [^\n]+/)?.[0], "\n\n# Access", "# Instructions is followed directly by # Access");
      assert.ok((await chatText(browser)).includes("Fake reply to: hello"));
    });

    await t.test("only an archived fact left", async () => {
      await newChatBot(browser, "Archived Bot", "bot02");
      const botId = readBot("Archived Bot").id;
      const p = await seedP(browser, botId);
      await deleteItem(browser, botId, p.id);
      const { run } = await SEND(browser, "Archived Bot", "hello");
      assert.ok(isNewSession(run));
      assert.ok(!systemPrompt(run).includes("# Memory"), systemPrompt(run));
      assert.ok((await chatText(browser)).includes("Fake reply to: hello"));
    });

    await t.test("summary only, no facts", async () => {
      await newChatBot(browser, "Summary Bot", "bot03");
      const botId = readBot("Summary Bot").id;
      await invoke(browser, "set_memory_summary", { botId, summary: "User is preparing the Q1 delivery plan.", expectedVersion: null });
      const { run } = await SEND(browser, "Summary Bot", "hello");
      const sp = systemPrompt(run);
      assert.ok(isNewSession(run));
      assertPlaced(sp, `# Memory\n${INTRO}\n\n## Summary\nUser is preparing the Q1 delivery plan.`);
      assert.ok(!sp.includes("## Facts"), sp);
      assert.ok((await chatText(browser)).includes("Fake reply to: hello"));
    });
  } finally {
    await session.close();
  }
});

test("TC-004-05: after Clear History the new session still knows the remembered fact", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    const name = "Clear Bot";
    await newChatBot(browser, name);
    const botId = readBot(name).id;
    const p = await seedP(browser, botId);
    const first = (await SEND(browser, name, "Xin chào")).run;
    const s1 = at(first.args, "--session-id");
    assert.equal(at((await SEND(browser, name, "How are you?")).run.args, "--resume"), s1, "the second run resumed S1");

    await clearHistory(browser, name);
    const question = "What is the capital of France?";
    const { run } = await SEND(browser, name, question);
    const chat = await chatText(browser);
    assert.ok(!chat.includes("Xin chào") && !chat.includes("How are you?"), "only the new question and its reply");
    assert.ok(chat.includes(question) && chat.includes(`Fake reply to: ${question}`));
    assert.ok(isNewSession(run) && at(run.args, "--session-id") !== s1, "a new session, id ≠ S1");
    assertPlaced(systemPrompt(run), BLOCK_P);
    assertPlain(run.prompt, question);
    const memory = await invoke<{ items: { id: string; text: string }[] }>(browser, "bot_memory", { botId });
    assert.ok(memory.items.some((i) => i.id === p.id && i.text === "Always answer in Vietnamese."), "memory survives Clear History");
  } finally {
    await session.close();
  }
});

// ================= B. Mid-conversation edits (AC-3, AC-9) =================

test("TC-004-06: Claude — deleting a fact mid-conversation is told to the next turn once, without a restart", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    const name = "Edit Bot";
    await newChatBot(browser, name);
    const botId = readBot(name).id;
    const { d } = await seedPD(browser, botId);
    const one = (await SEND(browser, name, "one")).run;
    assert.ok(isNewSession(one));
    const s1 = at(one.args, "--session-id");
    const two = (await SEND(browser, name, "two")).run;
    assert.equal(at(two.args, "--resume"), s1);
    assertPlain(two.prompt, "two");

    await deleteItem(browser, botId, d.id);
    const three = (await SEND(browser, name, "three")).run;
    assert.equal(at(three.args, "--resume"), s1, "the conversation is not restarted");
    assert.ok(!three.args.includes("--session-id"));
    assertUpdate(three.prompt, `${FORM1}\nRemoved:\n${D_LINE}`, "three");
    assert.ok(!/Added:|Changed:|Summary now:/.test(three.prompt));

    const four = (await SEND(browser, name, "four")).run;
    assert.equal(at(four.args, "--resume"), s1);
    assertPlain(four.prompt, "four");
  } finally {
    await session.close();
  }
});

// ================= C. Memory switch off (AC-4) =================

test("TC-004-08: with the memory switch off, neither # Memory nor <memory_update> is sent", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    const name = "Off Bot";
    await newChatBot(browser, name);
    const botId = readBot(name).id;
    const p = await seedP(browser, botId);
    const s1 = at((await SEND(browser, name, "one")).run.args, "--session-id");

    await updateConfig(browser, name, { memory: false });
    const two = (await SEND(browser, name, "two")).run;
    assert.ok(isNewSession(two) && at(two.args, "--session-id") !== s1, "a new session, id ≠ S1");
    assert.ok(!systemPrompt(two).includes("# Memory") && !systemPrompt(two).includes(INTRO), systemPrompt(two));
    assertPlain(two.prompt, "two");

    await deleteItem(browser, botId, p.id);
    await addItem(browser, botId, "fact", "Team lead is An.");
    const three = (await SEND(browser, name, "three")).run;
    assert.equal(at(three.args, "--resume"), at(two.args, "--session-id"), "resumes the session of two");
    assertPlain(three.prompt, "three");
    assert.ok(!systemPrompt(three).includes("# Memory"));
  } finally {
    await session.close();
  }
});

// ================= D. Reset paths (AC-5) =================

test("TC-004-09: config change, rename and memory switched back on start a new session with current memory and no <memory_update>", async (t) => {
  const current = `# Memory\n${INTRO}\n\n## Facts\n- (fact) Team lead is An.\n${P_LINE}`;
  const rows: { reset: string; resetName: string; image: string; run: (browser: Browser, name: string) => Promise<{ name: string; sp?: string }> }[] = [
    {
      reset: "update_bot_config with different instructions",
      resetName: "Reset One",
      image: "bot01",
      run: async (browser, name) => {
        await updateConfig(browser, name, { instructions: `${String(readBot(name).config.instructions)} Keep it short.` });
        return { name };
      },
    },
    {
      reset: "rename the bot",
      resetName: "Reset Two",
      image: "bot02",
      run: async (browser, name) => {
        await invoke(browser, "rename_bot", { botId: readBot(name).id, name: "Reset Renamed" });
        await browser.$('textarea[placeholder="Message Reset Renamed"]').waitForDisplayed();
        return { name: "Reset Renamed" };
      },
    },
    {
      reset: "memory off, SEND(off), memory on",
      resetName: "Reset Three",
      image: "bot03",
      run: async (browser, name) => {
        await updateConfig(browser, name, { memory: false });
        const off = (await SEND(browser, name, "off")).run;
        assert.ok(isNewSession(off) && !systemPrompt(off).includes("# Memory"), "Soff: a new session without memory");
        await updateConfig(browser, name, { memory: true });
        return { name, sp: at(off.args, "--session-id") };
      },
    },
  ];
  const session = await open(t);
  try {
    const { browser } = session;
    for (const row of rows) {
      await t.test(row.reset, async () => {
        await newChatBot(browser, row.resetName, row.image);
        const botId = readBot(row.resetName).id;
        const { d } = await seedPD(browser, botId);
        const s1 = at((await SEND(browser, row.resetName, "one")).run.args, "--session-id");
        await deleteItem(browser, botId, d.id);
        await addItem(browser, botId, "fact", "Team lead is An.");

        const { name, sp = s1 } = await row.run(browser, row.resetName);
        const two = (await SEND(browser, name, "two")).run;
        const id = at(two.args, "--session-id");
        assert.ok(isNewSession(two), "a new session, no --resume");
        assert.ok(id !== s1 && id !== sp, `id ≠ S1 (${s1}) and ≠ Sp (${sp})`);
        assertPlaced(systemPrompt(two), current);
        assert.ok(!systemPrompt(two).includes("Use Postgres"));
        assertPlain(two.prompt, "two");

        const three = (await SEND(browser, name, "three")).run;
        assert.equal(at(three.args, "--resume"), id, "resumes the session of two");
        assertPlain(three.prompt, "three");
      });
    }
  } finally {
    await session.close();
  }
});

test("TC-004-10: SESSION_MISSING — the retry starts a new conversation with current memory and drops the <memory_update>", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    await useAntigravity(browser);
    const name = "Agy Lost";
    await newChatBot(browser, name);
    const botId = readBot(name).id;
    const { d } = await seedPD(browser, botId);
    await SEND(browser, name, "one", "agy");
    const c1 = readBot(name).agySession!;
    await deleteItem(browser, botId, d.id);
    // agy no longer knows C1, so it reports it missing.
    const known = readFileSync(files.agySessions, "utf8").split("\n").filter((l) => l && l !== c1);
    writeFileSync(files.agySessions, known.map((l) => `${l}\n`).join(""));

    const { made } = await SEND(browser, name, "two", "agy");
    assert.equal(made.length, 2, "the failed try on C1, then exactly one retry");
    const [lost, retry] = made;
    assert.equal(at(lost.args, "--conversation"), c1);
    const c2 = readBot(name).agySession;
    assert.equal(at(retry.args, "--conversation"), undefined, "the retry starts a new conversation");
    assert.ok(c2 && c2 !== c1, "C2 ≠ C1");
    const { inner, after } = systemInstructions(retry.prompt);
    assertPlaced(inner, BLOCK_P);
    assert.ok(!inner.includes("Use Postgres"));
    assert.ok(!after.includes("<memory_update>"));
    const chat = await chatText(browser);
    assert.equal(count(chat, "Agy reply to: two"), 1, "one bot reply for two");
    assert.ok(!/not found|error/i.test(chat), "no error bubble");

    const three = (await SEND(browser, name, "three", "agy")).run;
    assert.equal(at(three.args, "--conversation"), c2);
    assertPlain(three.prompt, "three");
  } finally {
    await session.close();
  }
});

test("TC-004-11: provider switch — the first message on the new provider is a new conversation with memory", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    const name = "Switch Bot";
    await newChatBot(browser, name);
    await seedP(browser, readBot(name).id);
    await SEND(browser, name, "one");
    const claudeBefore = claudeRuns().length;

    await updateConfig(browser, name, { provider: "antigravity" });
    const { run, made } = await SEND(browser, name, "two", "agy");
    assert.equal(made.length, 1);
    assert.equal(claudeRuns().length, claudeBefore, "fake-agy, not fake-claude, ran two");
    assert.equal(at(run.args, "--conversation"), undefined, "a new conversation");
    const { inner, after } = systemInstructions(run.prompt);
    assertPlaced(inner, BLOCK_P);
    assert.ok(!after.includes("<memory_update>"));
  } finally {
    await session.close();
  }
});

// ================= G. Scheduled jobs (AC-8) =================

test("TC-004-15 (row 1): Run now gets the memory after the job section", async (t) => {
  const session = await open(t);
  try {
    const { browser } = session;
    const name = "Job Bot";
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Run a daily job")).click();
    await waitForText(browser, "Describe the job I should do each day.");
    await send(browser, name, "Brief me on AI news every morning");
    await waitForText(browser, "When should I run each day?");
    await browser.$(button("Continue")).click();
    await waitForText(browser, "Any folders I should look into?");
    await browser.$(button("Skip")).click();
    await waitForText(browser, "Which topics matter most to you?");
    await send(browser, name, "Robotics and chips");
    await waitForText(browser, "Here's my setup. Look good?");
    await browser.$(button("Looks good")).click();
    await waitForText(browser, "Setup complete · Next run:");
    assert.ok(readBot(name).config.schedule, "the bot has a schedule");
    assert.equal(claudeRuns().length, 0, "no chat yet");
    await seedP(browser, readBot(name).id);

    await browser.$(`//header//button[@title="Settings"]`).click();
    await browser.$('[data-testid="settings-panel"]').waitForDisplayed();
    await browser.$(button("Run now")).click();
    await browser.waitUntil(() => claudeRuns().length === 1, { timeout: 15_000 });
    const [run] = claudeRuns();
    const task = run.prompt.trim().split("\n").at(-1)!;
    await waitForText(browser, `Fake reply to: ${task}`, 15_000);
    await waitForRunEnd(browser, 15_000);
    assertPlaced(systemPrompt(run), BLOCK_P, "# Daily job");
  } finally {
    await session.close();
  }
});
