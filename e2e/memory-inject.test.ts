// Memory in the model's context (TASK-004): a new CLI session gets the bot's
// memory as a `# Memory` section in its system instructions, and a resumed one
// gets a `<memory_update>` in front of the next prompt after the user changed
// memory. The fake CLIs log what Kbot sends: FAKE_CLAUDE_PROMPTS ({args,
// prompt} per `-p` run) and FAKE_AGY_LOG. Memory has no UI yet (TASK-006), so
// the test changes it through the commands.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, noopSummarizer, send, waitForRunEnd, waitForText } from "./app.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const query = (sql: string, ...params: string[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string | number | null>[];
  } finally {
    db.close();
  }
};

/** The command's own error text, without WebDriver's wrapper. */
const unwrap = (e: unknown) =>
  new Error(String(e instanceof Error ? e.message : e).replace(/^WebDriverError: ([\s\S]*) when running "[^"]*" with method "[A-Z]+"$/, "$1"));

/** Calls a Tauri command from the window; rejects with its exact error text. */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((value) => ({ value }))
        .catch((e) => ({ error: String(e) })),
    cmd,
    args,
  ).catch((e) => {
    throw unwrap(e);
  })) as { value?: T; error?: string };
  if (out.error !== undefined) throw new Error(out.error);
  return out.value as T;
}

interface Run {
  args: string[];
  prompt: string;
}

const lines = <T>(file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as T);
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const systemPrompt = (run: Run) => at(run.args, "--system-prompt") ?? "";

const CHANGED = "The user changed what you remember. Where this differs from what you were told before, this is right.";
const VIETNAMESE = "- (preference) Always answer in Vietnamese";
const TEAM_LEAD = "- (fact) Team lead is An";

/** The bot's only row: id, config and what each provider's session saw of memory. */
const readBot = () => {
  const [row] = query("SELECT id, config FROM bots");
  const injected = query("SELECT injected FROM bot_memory WHERE bot_id = ?", String(row.id))[0]?.injected;
  return {
    id: String(row.id),
    config: JSON.parse(String(row.config)) as Record<string, unknown>,
    injected: JSON.parse(String(injected ?? "{}")) as Record<string, number>,
  };
};

async function clearChat(browser: Browser, name: string) {
  await contextMenu(browser, name, "Clear History");
  await waitForText(browser, `Delete all messages with ${name}?`);
  await browser.$('//*[@role="alertdialog"]//button[normalize-space()="Clear History"]').click();
  // It saves memory first (TASK-006), then clears and closes.
  await browser.$('[role="alertdialog"]').waitForExist({ reverse: true, timeout: 15_000 });
}

test("Claude: memory starts every new session, survives Clear History, reaches a live session once, and the switch turns it off", async () => {
  const name = "Memo Bot";
  const log = join(dataDir, "claude-calls.jsonl");
  const prompts = join(dataDir, "claude-prompts.jsonl");
  // Clear History saves memory first (TASK-006); here it learns nothing.
  const session = await launch(dataDir, { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_PROMPTS: prompts, ...noopSummarizer(dataDir) });
  const runs = () => lines<Run>(prompts).filter((r) => !r.args.includes("--json-schema"));
  const last = () => runs().at(-1)!;
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    const botId = readBot().id;
    const turn = async (text: string) => {
      await send(browser, name, text);
      await waitForText(browser, `Fake reply to: ${text}`);
      await waitForRunEnd(browser);
      const run = last();
      assert.ok(run.prompt.endsWith(`\n\n${text}`), `the run for ${text}`);
      return run;
    };
    const save = (config: Record<string, unknown>) => invoke(browser, "update_bot_config", { botId, config });
    const vietnamese = await invoke<{ id: string }>(browser, "add_memory_item", {
      botId,
      kind: "preference",
      text: "Always answer in Vietnamese",
    });

    // AC-1: the first message starts a new session with # Memory before # Access.
    const m1 = await turn("msg 1");
    assert.ok(at(m1.args, "--session-id") && !at(m1.args, "--resume"));
    const sp1 = systemPrompt(m1);
    assert.ok(sp1.includes("\n\n# Memory\nWhat you remember from earlier conversations with this user."), sp1);
    assert.ok(sp1.includes(`\n\n## Facts\n${VIETNAMESE}\n\n# Access\n`), sp1);
    assert.ok(sp1.indexOf("# Instructions") < sp1.indexOf("# Memory"));
    assert.ok(!m1.prompt.includes("<memory_update>"));
    assert.match(m1.prompt, /^\[/, "the prompt still starts with the time");
    assert.deepEqual(readBot().injected, { claude: 1 });

    // Resumed with nothing new: no update.
    const m2 = await turn("msg 2");
    assert.equal(at(m2.args, "--resume"), at(m1.args, "--session-id"));
    assert.ok(!m2.prompt.includes("<memory_update>"));

    // AC-2: Clear History keeps memory; the next session starts with it.
    await clearChat(browser, name);
    assert.deepEqual(readBot().injected, {}, "Clear History forgets what the session saw");
    const m3 = await turn("msg 3");
    assert.ok(at(m3.args, "--session-id") && !at(m3.args, "--resume"));
    assert.ok(systemPrompt(m3).includes(VIETNAMESE));

    // AC-3: the user changes memory mid-conversation → Form 1 on the next turn, once.
    await invoke(browser, "add_memory_item", { botId, kind: "fact", text: "Team lead is An" });
    await invoke(browser, "delete_memory_item", { botId, itemId: vietnamese.id });
    const m4 = await turn("msg 4");
    assert.equal(at(m4.args, "--resume"), at(m3.args, "--session-id"), "the conversation isn't restarted");
    assert.ok(
      m4.prompt.startsWith(`<memory_update>\n${CHANGED}\nAdded:\n${TEAM_LEAD}\nRemoved:\n${VIETNAMESE}\n</memory_update>\n\n[`),
      m4.prompt,
    );
    assert.deepEqual(readBot().injected, { claude: 3 });
    const m5 = await turn("msg 5");
    assert.equal(at(m5.args, "--resume"), at(m3.args, "--session-id"));
    assert.ok(!m5.prompt.includes("<memory_update>"), "sent once");

    // AC-5: a config change starts a new session with the current memory and no update.
    const config = readBot().config;
    await save({ ...config, instructions: "Be brief." });
    const m6 = await turn("msg 6");
    assert.ok(at(m6.args, "--session-id") && !at(m6.args, "--resume"));
    assert.ok(systemPrompt(m6).includes(TEAM_LEAD) && !systemPrompt(m6).includes(VIETNAMESE));
    assert.ok(systemPrompt(m6).includes("Be brief."));
    assert.ok(!m6.prompt.includes("<memory_update>"));

    // AC-4: the switch off → no # Memory, and an edit sends no update.
    await save({ ...readBot().config, memory: false });
    const m7 = await turn("msg 7");
    assert.ok(at(m7.args, "--session-id") && !at(m7.args, "--resume"));
    assert.ok(!systemPrompt(m7).includes("# Memory"));
    await invoke(browser, "add_memory_item", { botId, kind: "fact", text: "Office is in Hanoi" });
    const m8 = await turn("msg 8");
    assert.equal(at(m8.args, "--resume"), at(m7.args, "--session-id"));
    assert.ok(!m8.prompt.includes("<memory_update>") && !systemPrompt(m8).includes("# Memory"));
    assert.deepEqual(readBot().injected, {}, "nothing recorded while memory is off");

    // AC-10: a `/setup` change (a structured call) never carries memory.
    await save({ ...readBot().config, memory: true });
    await send(browser, name, "/setup");
    await browser.$(button("Exit setup")).waitForDisplayed();
    await send(browser, name, "Keep answers under 5 bullets");
    await waitForText(browser, "Here's my updated setup. Save it?");
    await browser.$(button("Exit setup")).click();
    await waitForText(browser, "Setup closed. Nothing changed.");
  } finally {
    await session.close();
  }

  const structured = lines<string[]>(log).filter((a) => a[0] === "-p" && a.includes("--json-schema"));
  assert.ok(structured.length >= 1, "the /setup change ran");
  for (const args of structured) assert.ok(!(at(args, "--system-prompt") ?? "").includes("# Memory"));
  assert.equal(runs().length, 8);
});

test("Antigravity: memory in <system_instructions>, an update on resume, and a lost conversation starts over with memory", async () => {
  const name = "Agy Memo";
  const log = join(dataDir, "agy-calls.jsonl");
  const sessions = join(dataDir, "agy-sessions.txt");
  const session = await launch(dataDir, { FAKE_AGY_LOG: log, FAKE_AGY_SESSIONS: sessions });
  const runs = () => lines<{ args: string[]; prompt?: string }>(log).filter((r) => r.args.at(-1) === "-p=" && !r.args.includes("--json-schema"));
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    const botId = readBot().id;
    const turn = async (text: string) => {
      await send(browser, name, text);
      await waitForText(browser, `Agy reply to: ${text}`);
      await waitForRunEnd(browser);
    };
    const fact = await invoke<{ id: string }>(browser, "add_memory_item", { botId, kind: "decision", text: "Use Postgres" });
    await invoke(browser, "add_memory_item", { botId, kind: "fact", text: "Budget is 10k" });
    // Provider switch: Antigravity has no conversation yet, so it starts one with memory.
    await invoke(browser, "update_bot_config", { botId, config: { ...readBot().config, provider: "antigravity" } });

    await turn("agy 1");
    const [first] = runs();
    assert.equal(at(first.args, "--conversation"), undefined);
    assert.match(first.prompt!, /^<system_instructions>\n/);
    const close = first.prompt!.indexOf("</system_instructions>");
    assert.ok(first.prompt!.indexOf("# Memory\n") > 0 && first.prompt!.indexOf("# Memory\n") < close);
    assert.ok(first.prompt!.slice(0, close).includes("- (decision) Use Postgres"));
    assert.equal(readBot().injected.antigravity, 2);

    await invoke(browser, "delete_memory_item", { botId, itemId: fact.id });
    await turn("agy 2");
    const second = runs()[1];
    assert.ok(at(second.args, "--conversation"), "resumed");
    assert.ok(
      second.prompt!.startsWith(`<memory_update>\n${CHANGED}\nRemoved:\n- (decision) Use Postgres\n</memory_update>\n\n[`),
      second.prompt,
    );
    assert.ok(!second.prompt!.includes("<system_instructions>"));

    // The conversation is gone on Antigravity's side: Kbot starts over once,
    // with the current memory and without the update the failed try carried.
    rmSync(sessions);
    await invoke(browser, "add_memory_item", { botId, kind: "fact", text: "Launch is in May" });
    await turn("agy 3");
    const [, , lost, restarted] = runs();
    assert.ok(at(lost.args, "--conversation"), "tried the saved conversation");
    assert.ok(lost.prompt!.startsWith(`<memory_update>\n${CHANGED}\nAdded:\n- (fact) Launch is in May\n</memory_update>`), lost.prompt);
    assert.equal(at(restarted.args, "--conversation"), undefined);
    assert.match(restarted.prompt!, /^<system_instructions>\n/);
    assert.ok(restarted.prompt!.includes("- (fact) Launch is in May") && restarted.prompt!.includes("- (fact) Budget is 10k"));
    assert.ok(!restarted.prompt!.includes("Use Postgres"));
    assert.ok(!restarted.prompt!.includes("<memory_update>"));
    assert.equal(readBot().injected.antigravity, 4);
  } finally {
    await session.close();
  }
  assert.equal(runs().length, 4);
});

test("Run now: a scheduled job's run gets the bot's memory", async () => {
  const name = "Job Memo";
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const session = await launch(dataDir, { FAKE_CLAUDE_PROMPTS: prompts });
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    const botId = readBot().id;
    await invoke(browser, "add_memory_item", { botId, kind: "profile", text: "User is a night owl" });
    await invoke(browser, "update_bot_config", {
      botId,
      config: { ...readBot().config, schedule: { time: "08:00", task: "Brief me on the news" } },
    });
    await invoke(browser, "run_now", { botId });
    await waitForText(browser, "Fake reply to: Brief me on the news");
    await waitForRunEnd(browser);
  } finally {
    await session.close();
  }
  const [run] = lines<Run>(prompts).filter((r) => !r.args.includes("--json-schema"));
  assert.match(run.prompt, /It's time for your daily job/);
  const sp = systemPrompt(run);
  assert.ok(sp.indexOf("# Daily job") < sp.indexOf("# Memory") && sp.indexOf("# Memory") < sp.indexOf("# Access"), sp);
  assert.ok(sp.includes("- (profile) User is a night owl"));
});
