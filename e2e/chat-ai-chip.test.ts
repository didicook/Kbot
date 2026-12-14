// The AI chip in a bot's chat box: shows the AI agent, model and effort the
// next reply runs on, and switches them on the spot without losing the
// conversation.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    // The button went away; keyboard focus stays in the popover, on the checked AI agent.
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.activeElement?.closest('[aria-label="AI agent"]') !== null && document.activeElement?.getAttribute("aria-checked") === "true",
        ),
      { timeout: 2_000, timeoutMsg: "focus left the popover after Use Kbot Settings" },
    );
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

/** The message a bot gets when its own AI agent isn't set up (`agent.rs` `bot_binary`). */
const notSetUp = (cli: string) =>
  `This bot runs on ${cli}, which isn't set up yet. Choose ${cli} in Kbot Settings to see the setup steps, ` +
  "or pick another AI provider in the bot's Edit > AI Provider.";

/** Sends `text` and waits for the bot's error reply, which is returned in full. */
async function replyContaining(browser: Browser, part: string) {
  const el = browser.$(`//*[contains(text(), ${JSON.stringify(part)})]`);
  await el.waitForDisplayed({ timeout: 10_000 });
  return (await el.getText()).replace(/\s+/g, " ").trim();
}

for (const agent of [
  {
    label: "Antigravity",
    provider: "antigravity",
    // fake-agy says "Please sign in" for `usage`.
    env: (dir: string) => {
      const file = join(dir, "agy-state");
      writeFileSync(file, "loggedOut");
      return { FAKE_AGY_STATE_FILE: file };
    },
  },
  {
    label: "Codex",
    provider: "codex",
    // A `codex` that isn't signed in (`codex login status` exits 1), and no
    // custom provider from the user's own ~/.codex/config.toml.
    env: (dir: string) => {
      const bin = join(dir, "codex");
      writeFileSync(bin, '#!/bin/sh\nif [ "$1" = login ]; then echo "Not logged in"; exit 1; fi\necho "Not logged in" >&2\nexit 1\n');
      chmodSync(bin, 0o755);
      return { KBOT_CODEX_BIN: bin, CODEX_HOME: dir };
    },
  },
]) {
  test(`a bot switched in the chat box to ${agent.label}, which isn't set up, says so`, async () => {
    const name = "Unready Bot";
    const session = await launch(dataDir, agent.env(dataDir));
    try {
      const { browser } = session;
      await createBot(browser, name);
      await waitForText(browser, `Hi, I'm ${name}!`);
      await browser.$(button("Skip setup")).click();
      await chipReads(browser, "Claude · Sonnet 5.5 Medium");

      await browser.$(chip).click();
      const row = browser.$(radio("AI agent", agent.label));
      await row.waitForDisplayed();
      // Its CLI isn't signed in: a red dot and "Not set up", but it can still be picked.
      await browser.waitUntil(async () => (await row.getText()).includes("Not set up"), { timeout: 10_000 });
      await row.click();
      await browser.waitUntil(
        async () => (await browser.$(chip).getAttribute("aria-label"))?.startsWith(`AI: ${agent.label} · `),
        { timeout: 10_000 },
      );
      await browser.$('[data-testid="ai-chip-not-ready"]').waitForDisplayed({ timeout: 10_000 });
      await browser.keys("Escape");

      await send(browser, name, "hello");
      assert.equal(await replyContaining(browser, `This bot runs on ${agent.label}, which`), notSetUp(agent.label));
    } finally {
      await session.close();
    }
    assert.equal(readConfig().provider, agent.provider);
  });
}

type Box = { left: number; right: number; top: number; bottom: number; width: number };
type Layout = { form: Box; add: Box; chip: Box; caret: Box; send: Box; textClipped: boolean; innerWidth: number };

/** Where the chat box's toolbar row puts Add, the chip (and its caret) and Send. */
const toolbarLayout = (browser: Browser) =>
  browser.execute(() => {
    const box = (el: Element | null | undefined) => {
      if (!el) throw new Error("missing element");
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
    };
    const chipEl = document.querySelector('button[aria-label^="AI:"]')!;
    const form = chipEl.closest("form");
    const text = chipEl.querySelector("span.truncate") as HTMLElement;
    return {
      form: box(form),
      add: box(form?.querySelector('button[aria-label="Add"]')),
      chip: box(chipEl),
      caret: box(chipEl.querySelector("svg")),
      send: box(form?.querySelector('button[aria-label="Send"], button[aria-label="Stop"]')),
      textClipped: text.scrollWidth > text.clientWidth,
      innerWidth: window.innerWidth,
    };
  }) as Promise<Layout>;

/** The chip stays inside the chat box, between Add and Send, at most 220 px wide. */
function assertFits(l: Layout, where: string) {
  const at = `${where} (window ${l.innerWidth}px): ${JSON.stringify(l)}`;
  assert.ok(l.chip.width <= 220.5, `chip wider than 220px, ${at}`);
  assert.ok(l.chip.left >= l.add.right, `chip runs under Add, ${at}`);
  assert.ok(l.chip.right <= l.send.left, `chip runs under Send/Stop, ${at}`);
  assert.ok(l.caret.right <= l.chip.right && l.caret.width > 0, `caret outside the chip, ${at}`);
  assert.ok(l.send.right <= l.form.right && l.send.left >= l.form.left, `Send outside the chat box, ${at}`);
  assert.ok(l.chip.left >= l.form.left && l.chip.right <= l.form.right, `chip outside the chat box, ${at}`);
}

test("the chip shrinks to fit the chat box at narrow widths, with and without the settings panel", async () => {
  const name = "Narrow Bot";
  const longModel = "claude-custom-model-with-a-very-long-identifier-for-truncation";
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");

    const panel = `aside[aria-label="${name} settings"]`;
    const modelField = `//aside[@aria-label="${name} settings"]//*[normalize-space()="Claude model"]/following::input[1]`;
    const togglePanel = async (open: boolean) => {
      if ((await browser.$(panel).isExisting()) === open) return;
      await browser.$('header button[title="Settings"]').click();
      await browser.$(panel).waitForExist({ reverse: !open });
    };
    const setModel = async (model: string) => {
      await togglePanel(true);
      const field = browser.$(modelField);
      await field.clearValue();
      if (model) await field.setValue(model);
      await browser.$(`//aside[@aria-label="${name} settings"]//button[normalize-space()="Save"]`).click();
    };

    // 860 is the window's minWidth; 901 is where QA saw the overlap.
    for (const width of [860, 901, 1198]) {
      await browser.setWindowSize(width, 900);
      await browser.waitUntil(async () => Math.abs((await browser.getWindowSize()).width - width) <= 2, {
        timeout: 5_000,
        timeoutMsg: `window never became ${width}px wide`,
      });
      for (const label of ["Claude · Sonnet 5.5 Medium", `Claude · ${longModel} Medium`]) {
        await setModel(label.includes(longModel) ? longModel : "");
        await chipReads(browser, label);
        for (const open of [true, false]) {
          await togglePanel(open);
          await browser.pause(100);
          const layout = await toolbarLayout(browser);
          assertFits(layout, `${label}, panel ${open ? "open" : "closed"}`);
          // The tooltip keeps the whole label; a long one is cut with an ellipsis.
          assert.equal(await browser.$(chip).getAttribute("title"), label);
          if (label.includes(longModel)) assert.ok(layout.textClipped, `long label not clipped at ${width}px`);
        }
      }
    }
  } finally {
    await session.close();
  }
});

test("a chip pick made while the settings panel has unsaved edits survives the panel's Save, and the panel is clean after", async () => {
  const name = "Panel Bot";
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    await createBot(browser, name);
    await waitForText(browser, `Hi, I'm ${name}!`);
    await browser.$(button("Skip setup")).click();
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");

    const aside = `//aside[@aria-label="${name} settings"]`;
    const field = (label: string, tag: string) => browser.$(`${aside}//*[normalize-space()="${label}"]/following::${tag}[1]`);
    const save = browser.$(`${aside}//button[normalize-space()="Save"]`);
    await browser.$('header button[title="Settings"]').click();
    await browser.$(aside).waitForDisplayed();

    // An unsaved edit in the panel...
    await field("Description", "textarea").setValue("Triage bug tickets");
    assert.equal(await save.isEnabled(), true);

    // ...then a pick in the chip, saved on its own.
    await browser.$(chip).click();
    await browser.$(radio("Claude model", "Opus 5.5")).click();
    await chipReads(browser, "Claude · Opus 5.5 Medium");
    await browser.keys("Escape");
    await browser.$(`[role="dialog"][aria-label="AI for ${name}"]`).waitForExist({ reverse: true });
    assert.equal(readConfig().model, "claude-opus-5-5");

    // The panel's Save keeps both: its own edit and the chip's pick.
    await save.click();
    await browser.waitUntil(() => readConfig().description === "Triage bug tickets", {
      timeout: 5_000,
      timeoutMsg: "the panel's Description was never saved",
    });
    assert.equal(readConfig().model, "claude-opus-5-5", "the chip's pick was overwritten");
    await chipReads(browser, "Claude · Opus 5.5 Medium");

    // And the panel is clean again, showing what was saved.
    await browser.waitUntil(async () => !(await save.isEnabled()), {
      timeout: 5_000,
      timeoutMsg: "Save still enabled after saving (panel stuck dirty)",
    });
    assert.equal(await field("Claude model", "input").getValue(), "claude-opus-5-5");
    assert.equal(await field("Description", "textarea").getValue(), "Triage bug tickets");
  } finally {
    await session.close();
  }
});
