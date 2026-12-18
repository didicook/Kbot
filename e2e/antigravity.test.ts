// Antigravity (Google's `agy` CLI) as the third AI agent, next to Claude and
// Codex: picked in Kbot > Settings… or in a bot's Edit > AI Provider, with
// `agy` replaced by e2e/fake-agy.ts.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, button, contextMenu, createBot, launch, send, waitForRunEnd, waitForText } from "./app.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

type AgyCall = { args: string[]; prompt?: string };

const agyCalls = (log: string): AgyCall[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as AgyCall)
    : [];

/** Print-mode runs (chat replies and onboarding helpers), in order. */
const agyRuns = (log: string) => agyCalls(log).filter((c) => c.args.at(-1) === "-p=");

const claudeRuns = (log: string) =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[])
        .filter((a) => a[0] === "-p")
    : [];

const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

const readBot = () => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare("SELECT config, claude_session_id, codex_session_id, antigravity_session_id FROM bots").get() as Record<
      string,
      string | null
    >;
  } finally {
    db.close();
  }
};

const radio = (group: string, label: string) =>
  `//*[@role="radiogroup"][@aria-label="${group}"]/*[@role="radio"][contains(., "${label}")]`;

async function pick(browser: Browser, group: string, label: string) {
  const option = browser.$(radio(group, label));
  await option.waitForDisplayed({ timeout: 10_000 });
  await option.click();
  await browser.waitUntil(async () => (await option.getAttribute("aria-checked")) === "true");
}

async function openProviderSettings(browser: Browser) {
  // The shortcut works once the window has rendered.
  await browser.$('button[aria-label="New"]').waitForDisplayed({ timeout: 10_000 });
  await browser.keys(["Control", ","]);
  const tab = browser.$('//*[@role="dialog"]//*[@role="tab"][normalize-space()="AI Providers"]');
  await tab.waitForDisplayed();
  await tab.click();
}

async function closeSettings(browser: Browser) {
  await browser.$('[aria-label="Close settings"]').click();
  await browser.$('[role="dialog"]').waitForExist({ reverse: true });
}

test("Antigravity is picked in Settings, then a new bot is set up and chats through agy", async () => {
  const name = "Agy Bot";
  const log = join(dataDir, "agy-calls.jsonl");
  const claudeLog = join(dataDir, "claude-calls.jsonl");
  const session = await launch(dataDir, {
    FAKE_AGY_LOG: log,
    FAKE_AGY_SESSIONS: join(dataDir, "agy-sessions.txt"),
    FAKE_CLAUDE_LOG: claudeLog,
  });
  try {
    const { browser } = session;
    await openProviderSettings(browser);
    // Claude is the default.
    assert.equal(await browser.$(radio("AI agent", "Claude")).getAttribute("aria-checked"), "true");
    await pick(browser, "AI agent", "Antigravity");
    await waitForText(browser, "Antigravity CLI is installed and signed in");
    // `agy models` lists one row per model; its effort variants fold into it.
    await browser.$(radio("Antigravity model", "Gemini 4 Neon")).waitForDisplayed({ timeout: 10_000 });
    const rows = await browser.$$('//*[@role="radiogroup"][@aria-label="Antigravity model"]/*[@role="radio"]');
    assert.equal(rows.length, 4, "Antigravity's own pick, Gemini 4 Neon, Orchestrator, Claude Opus 5.5");
    assert.equal(await rows[0].getAttribute("aria-checked"), "true", "Antigravity's own pick until one is chosen");
    await pick(browser, "Antigravity model", "Gemini 4 Neon");
    await closeSettings(browser);

    await createBot(browser, name);
    // Onboarding helpers (clarifying question, instructions) run on agy too.
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Chat with me")).click();
    await waitForText(browser, "Describe what I should do.");
    await send(browser, name, "Help me plan my week");
    await waitForText(browser, "Any folders I should look into?");
    await browser.$(button("Skip")).click();
    await waitForText(browser, "Which topics matter most to you?");
    await send(browser, name, "Work and gym");
    await waitForText(browser, "Here's my setup. Look good?");
    await waitForText(browser, "You write a short, friendly brief. Work and gym");
    await browser.$(button("Looks good")).click();
    await waitForText(browser, "Setup complete");

    await send(browser, name, "hello there");
    await waitForText(browser, "Agy reply to: hello there");
    // Tool calls aren't posted in the chat; the spinner covers them.
    assert.ok(!(await browser.$("body").getText()).includes("Running echo hi"), "no tool-call line in the chat");
    await send(browser, name, "and again");
    await waitForText(browser, "Agy reply to: and again");
  } finally {
    await session.close();
  }

  const bot = readBot();
  assert.ok(bot.antigravity_session_id, "Antigravity conversation saved");
  assert.equal(bot.claude_session_id, null);

  const calls = agyCalls(log);
  assert.ok(calls.some((c) => c.args[0] === "usage"), "sign-in checked with `agy usage`");
  assert.ok(calls.some((c) => c.args[0] === "models"), "models listed with `agy models`");
  const runs = agyRuns(log);
  assert.equal(runs.length, 4, "clarifying question, instructions, two chat replies");
  for (const { args } of runs) {
    assert.ok(args.includes("--dangerously-skip-permissions"));
    assert.equal(at(args, "--output-format"), "stream-json");
    assert.equal(at(args, "--input-format"), "stream-json");
    assert.equal(at(args, "--model"), "gemini-4-neon");
    assert.equal(at(args, "--effort"), "medium");
  }
  const [questions, instructions, first, second] = runs;
  // New bots use your own Antigravity setup; onboarding helpers still run isolated.
  for (const chat of [first, second]) {
    assert.ok(!chat.args.includes("--disable-slash-commands"), "new bots use your own Antigravity setup");
  }
  for (const helper of [questions, instructions]) {
    assert.ok(helper.args.includes("--disable-slash-commands"), "onboarding helpers run isolated");
    assert.ok(at(helper.args, "--json-schema"), "onboarding helpers answer in JSON");
    assert.equal(at(helper.args, "--conversation"), undefined, "onboarding helpers don't resume");
  }
  // The system prompt leads the first message of a conversation only.
  assert.equal(at(first.args, "--conversation"), undefined);
  assert.match(first.prompt!, /^<system_instructions>\nYou are Agy Bot/);
  assert.match(first.prompt!, /hello there$/);
  assert.equal(at(second.args, "--conversation"), bot.antigravity_session_id);
  assert.ok(!second.prompt!.includes("<system_instructions>"));
  assert.match(second.prompt!, /and again$/);
  assert.deepEqual(claudeRuns(claudeLog), [], "Claude Code never ran");
});

test("Connect Antigravity is shown until agy is signed in", async () => {
  const stateFile = join(dataDir, "agy-state.txt");
  writeFileSync(stateFile, "loggedOut");
  const session = await launch(dataDir, { FAKE_AGY_STATE_FILE: stateFile });
  try {
    const { browser } = session;
    await createBot(browser, "Waiting Bot");
    await openProviderSettings(browser);
    await pick(browser, "AI agent", "Antigravity");
    await waitForText(browser, "Installed but not signed in.");
    await closeSettings(browser);

    const connect = browser.$('[data-testid="connect-antigravity"]');
    await connect.waitForDisplayed({ timeout: 10_000 });
    await waitForText(browser, "Antigravity is installed but not signed in.");
    assert.equal(await browser.$('textarea[placeholder="Message Waiting Bot"]').isExisting(), false, "no chat until signed in");

    // Signed in in Terminal meanwhile: "Check again" brings the chat back.
    writeFileSync(stateFile, "ready");
    await browser.$(button("Check again")).click();
    await connect.waitForExist({ reverse: true, timeout: 10_000 });
    await browser.$('textarea[placeholder="Message Waiting Bot"]').waitForDisplayed();
  } finally {
    await session.close();
  }
});

test("a bot runs on its own Antigravity model while Kbot stays on Claude, and a lost conversation starts over", async () => {
  const name = "Mixed Bot";
  const log = join(dataDir, "agy-calls.jsonl");
  const sessions = join(dataDir, "agy-sessions.txt");
  const claudeLog = join(dataDir, "claude-calls.jsonl");
  const dialog = '//*[@role="dialog"][starts-with(@aria-label, "Edit ")]';
  const session = await launch(dataDir, { FAKE_AGY_LOG: log, FAKE_AGY_SESSIONS: sessions, FAKE_CLAUDE_LOG: claudeLog });
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    await send(browser, name, "on claude");
    await waitForText(browser, "Fake reply to: on claude");
    await waitForRunEnd(browser);

    await contextMenu(browser, name, "Edit");
    await browser.$(dialog).waitForDisplayed();
    await browser.$('//button[@role="tab"][starts-with(normalize-space(), "AI Provider")]').click();
    await waitForText(browser, "Same as Kbot Settings");
    await pick(browser, "AI agent", "Antigravity");
    // A model without effort levels: Kbot retries without `--effort`.
    await pick(browser, "Antigravity model", "Orchestrator (Carbon)");
    await waitForText(browser, "This bot's own choice");
    await browser.$(button("Save")).click();
    await browser.$(dialog).waitForExist({ reverse: true });

    await send(browser, name, "on agy");
    await waitForText(browser, "Agy reply to: on agy");

    // Antigravity's history was cleared: the next message starts a new conversation.
    rmSync(sessions);
    await send(browser, name, "after the purge");
    await waitForText(browser, "Agy reply to: after the purge");
    await waitForRunEnd(browser);

    // Back to Kbot Settings (Claude): the Claude conversation goes on.
    await contextMenu(browser, name, "Edit");
    await browser.$(dialog).waitForDisplayed();
    await browser.$('//button[@role="tab"][starts-with(normalize-space(), "AI Provider")]').click();
    await browser.$(button("Use Kbot Settings")).click();
    await waitForText(browser, "Same as Kbot Settings");
    await browser.$(button("Save")).click();
    await browser.$(dialog).waitForExist({ reverse: true });
    await send(browser, name, "back on claude");
    await waitForText(browser, "Fake reply to: back on claude");
  } finally {
    await session.close();
  }

  const runs = agyRuns(log);
  // Kbot remembers that the model has no effort levels, so only the first run is refused.
  assert.equal(runs.length, 4, "refused --effort + retry, then not found + new conversation");
  const [refused, retried, lost, restarted] = runs;
  assert.equal(at(refused.args, "--model"), "gemini-pro-orchestrator");
  assert.equal(at(refused.args, "--effort"), "medium");
  assert.equal(at(retried.args, "--model"), "gemini-pro-orchestrator");
  assert.equal(at(retried.args, "--effort"), undefined);
  assert.match(retried.prompt!, /^<system_instructions>/);
  assert.ok(at(lost.args, "--conversation"), "resumes the saved conversation");
  assert.equal(at(lost.args, "--effort"), undefined, "the refusal was remembered");
  assert.equal(at(restarted.args, "--conversation"), undefined, "then starts over");
  assert.equal(at(restarted.args, "--effort"), undefined);
  assert.match(restarted.prompt!, /^<system_instructions>/);
  assert.match(restarted.prompt!, /after the purge$/);

  const bot = readBot();
  assert.equal(JSON.parse(bot.config!).provider, null, "follows Kbot Settings again");
  assert.ok(bot.antigravity_session_id, "the new Antigravity conversation is kept for later");
  assert.notEqual(bot.antigravity_session_id, at(lost.args, "--conversation"));

  const claude = claudeRuns(claudeLog);
  assert.equal(claude.length, 2);
  assert.ok(at(claude[0], "--session-id"));
  assert.equal(at(claude[1], "--resume"), at(claude[0], "--session-id"), "the Claude conversation was kept");
});
