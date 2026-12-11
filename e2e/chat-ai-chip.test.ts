// The AI chip in a bot's chat box: shows the AI agent, model and effort the
// next reply runs on, and switches them on the spot without losing the
// conversation.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, button, createBot, launch, send, waitForText } from "./app.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const chip = 'button[aria-label^="AI:"]';
const radio = (group: string, label: string) =>
  `//*[@role="radiogroup"][@aria-label="${group}"]/*[@role="radio"][contains(normalize-space(), "${label}")]`;

/** Waits until the chip reads `label` (its accessible name is "AI: <label>"). */
async function chipReads(browser: Browser, label: string) {
  await browser.waitUntil(async () => (await browser.$(chip).getAttribute("aria-label")) === `AI: ${label}`, {
    timeout: 5_000,
    timeoutMsg: `chip never read "${label}" (last: ${await browser.$(chip).getAttribute("aria-label")})`,
  });
}

const readConfig = () => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT config FROM bots").get() as { config: string };
    return JSON.parse(row.config) as Record<string, unknown>;
  } finally {
    db.close();
  }
};

const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

test("the chat box switches the bot's model and effort and keeps the conversation", async () => {
  const name = "Chip Bot";
  const log = join(dataDir, "claude-calls.jsonl");
  const session = await launch(dataDir, { FAKE_CLAUDE_LOG: log });
  let before: Record<string, unknown>;
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();

    // Follows Kbot Settings: Claude, Sonnet 5.5, Medium; the tooltip has the whole label.
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");
    assert.equal(await browser.$(chip).getAttribute("title"), "Claude · Sonnet 5.5 Medium");
    before = readConfig();

    await send(browser, name, "first");
    await waitForText(browser, "Fake reply to: first");

    await browser.$(chip).click();
    // Looked up afresh each time: the popover is a new element each time it opens.
    const popover = () => browser.$(`[role="dialog"][aria-label="AI for ${name}"]`);
    await popover().waitForDisplayed();
    assert.equal(await browser.$(chip).getAttribute("aria-expanded"), "true");
    await waitForText(browser, "Same as Kbot Settings");

    await browser.$(radio("Claude model", "Opus 5.5")).click();
    await chipReads(browser, "Claude · Opus 5.5 Medium");
    // Saved on the spot, and the popover stays open.
    assert.equal(await popover().isDisplayed(), true);
    assert.equal(await browser.$(radio("Claude model", "Opus 5.5")).getAttribute("aria-checked"), "true");

    await browser.$(radio("Reasoning effort", "High")).click();
    await chipReads(browser, "Claude · Opus 5.5 High");
    await waitForText(browser, "This bot's own choice");

    // Escape closes it and puts the cursor back in the message box.
    await browser.keys("Escape");
    await popover().waitForExist({ reverse: true });
    assert.equal(await browser.execute(() => document.activeElement?.getAttribute("placeholder")), `Message ${name}`);

    // The earlier messages are still there.
    await waitForText(browser, "Fake reply to: first");
    await send(browser, name, "second");
    await waitForText(browser, "Fake reply to: second");

    // Back to Kbot Settings.
    await browser.$(chip).click();
    await popover().waitForDisplayed();
    await browser.$('//*[@role="dialog"]//button[normalize-space()="Use Kbot Settings"]').click();
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");
    await waitForText(browser, "Same as Kbot Settings");
    await browser.$('//*[@role="dialog"]//button[normalize-space()="Use Kbot Settings"]').waitForExist({ reverse: true });
    // A click elsewhere closes it too.
    await browser.$(`textarea[placeholder="Message ${name}"]`).click();
    await popover().waitForExist({ reverse: true });

    await send(browser, name, "third");
    await waitForText(browser, "Fake reply to: third");
  } finally {
    await session.close();
  }

  // Only the AI fields changed, and they follow Kbot Settings again.
  const after = readConfig();
  assert.deepEqual(after, before);
  assert.equal(after.model, null);
  assert.equal(after.effort, null);

  const runs = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[])
    .filter((a) => a[0] === "-p" && !a.includes("--json-schema"));
  assert.deepEqual(
    runs.map((a) => at(a, "--model")),
    ["claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5-5"],
  );
  assert.deepEqual(
    runs.map((a) => at(a, "--effort")),
    ["medium", "high", "medium"],
  );
  // One conversation: the first run starts it, the others resume it.
  assert.equal(at(runs[0], "--resume"), undefined);
  const resumed = runs.slice(1).map((a) => at(a, "--resume"));
  assert.ok(resumed[0], "the second run resumes the conversation");
  assert.deepEqual(resumed, [resumed[0], resumed[0]]);
  const started = at(runs[0], "--session-id");
  if (started) assert.equal(resumed[0], started);
});

test("a bot switched in the chat box to an AI agent that isn't set up says so", async () => {
  const name = "Unready Bot";
  const stateFile = join(dataDir, "agy-state");
  writeFileSync(stateFile, "loggedOut");
  const session = await launch(dataDir, { FAKE_AGY_STATE_FILE: stateFile });
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");

    await browser.$(chip).click();
    const agy = browser.$(radio("AI agent", "Antigravity"));
    await agy.waitForDisplayed();
    // Its CLI isn't signed in: a red dot and "Not set up", but it can still be picked.
    await browser.waitUntil(async () => (await agy.getText()).includes("Not set up"), { timeout: 10_000 });
    await agy.click();
    await browser.waitUntil(async () => (await browser.$(chip).getAttribute("aria-label"))?.startsWith("AI: Antigravity · "), {
      timeout: 10_000,
    });
    await browser.$('[data-testid="ai-chip-not-ready"]').waitForDisplayed({ timeout: 10_000 });
    await browser.keys("Escape");

    await send(browser, name, "hello");
    await waitForText(browser, "This bot runs on Antigravity, which isn't set up yet");
  } finally {
    await session.close();
  }
  assert.equal(readConfig().provider, "antigravity");
});
