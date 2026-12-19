// The AI chip in a bot's chat box: shows the AI agent, model and effort the
// next reply runs on, and switches them on the spot without losing the
// conversation.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, button, createBot, launch, runFrames, send, waitForText } from "./app.ts";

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
    // The popover moves focus on the next frame, which the hidden e2e window never draws.
    await runFrames(browser);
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

/** Whether `assertFits` passes for `l`. */
function fits(l: Layout) {
  try {
    assertFits(l, "");
    return true;
  } catch {
    return false;
  }
}

/**
 * The toolbar's layout once the chat box has reflowed after the settings panel
 * opened or closed: two reads in a row agree, it fits, and a long label is
 * clipped. Gives up after 5 s and returns the last layout, so `assertFits`
 * reports what was wrong.
 */
async function settledLayout(browser: Browser, long: boolean) {
  let last = await toolbarLayout(browser);
  await browser
    .waitUntil(
      async () => {
        const now = await toolbarLayout(browser);
        const same = JSON.stringify(now) === JSON.stringify(last);
        last = now;
        return same && fits(now) && (!long || now.textClipped);
      },
      { timeout: 5_000, interval: 50 },
    )
    .catch(() => {});
  return last;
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
          const layout = await settledLayout(browser, label.includes(longModel));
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

// ---------------------------------------------------------------------------
// Error paths (TASK-015): a failed model list, picks that change nothing, and
// a failed save. Two one-shot switches make the failures:
// - FAKE_AGY_MODELS_FAIL_FILE (fake-agy.ts): the next `agy models` fails while
//   the file exists.
// - KBOT_E2E_FAIL_CONFIG_SAVE (e2e feature only): the next update_bot_config
//   fails with the file's text while the file exists.
// Both are set at launch; each test writes the file only at its arming step,
// so nothing earlier (create, Skip, a seed) uses the failure up.
// ---------------------------------------------------------------------------

const ERR_BOT = "QA Bot";
const errPopover = `[role="dialog"][aria-label="AI for ${ERR_BOT}"]`;
const errAlert = `${errPopover} [role="alert"]`;
const modelsFailed = `${errPopover} [data-testid="models-failed"]`;
const radioGroup = (group: string) => `//*[@role="radiogroup"][@aria-label="${group}"]`;
const OWN_MODEL = "gemini-4-neon-high";

/** The bot's `config` exactly as stored, for byte-for-byte comparisons. */
const rawConfig = () => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT config FROM bots").get() as { config: string }).config;
  } finally {
    db.close();
  }
};

/** How many `agy models` calls fake-agy logged in `log`. */
const agyModelsCalls = (log: string) =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .filter((l) => (JSON.parse(l) as { args: string[] }).args[0] === "models").length
    : 0;

type Row = { name: string; desc: string; badge: string | null; checked: string | null };

/** The rows of a popover radiogroup, top to bottom. */
const rowsOf = (browser: Browser, group: string) =>
  browser.execute((xp: string) => {
    const found = document.evaluate(`${xp}/*[@role="radio"]`, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const rows = [];
    for (let i = 0; i < found.snapshotLength; i++) {
      const el = found.snapshotItem(i) as HTMLElement;
      const texts = el.querySelectorAll("span.truncate");
      rows.push({
        name: texts[0]?.textContent ?? "",
        desc: texts[1]?.textContent ?? "",
        badge: el.querySelector("span.shrink-0.rounded-md")?.textContent ?? null,
        checked: el.getAttribute("aria-checked"),
      });
    }
    return rows;
  }, radioGroup(group)) as Promise<Row[]>;

const isOwnModel = (r: Row) => r.name.includes(OWN_MODEL) || r.desc.includes(OWN_MODEL);

type ErrHooks = {
  __TAURI_INTERNALS__: {
    invoke: (cmd: string, args: object) => Promise<unknown>;
    transformCallback: (cb: (e: { payload: unknown }) => void) => number;
  };
  __e2eChip: { saves: Save[]; events: number; barrier: number; seq: number };
};
type Save = { body: string; status: number; tauriResponse: string | null; text: string | null };

async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as ErrHooks).__TAURI_INTERNALS__.invoke(cmd, args).then(
        (value) => ({ value }),
        (e: unknown) => ({ error: String(e) }),
      ),
    cmd,
    args,
  )) as { value?: T; error?: string };
  if (out.error !== undefined) throw new Error(out.error);
  return out.value as T;
}

/**
 * Starts recording `update_bot_config` requests (IPC goes through
 * window.fetch; a failed one answers `Tauri-Response: error`) and
 * `kbot://bots` events. Installed after any seeding, so only the picks count.
 */
async function recordSaves(browser: Browser) {
  await browser.execute(async () => {
    const w = window as unknown as ErrHooks & Window;
    const tauri = w.__TAURI_INTERNALS__;
    w.__e2eChip = { saves: [], events: 0, barrier: 0, seq: 0 };
    const fetch0 = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("update_bot_config")) return fetch0(input, init);
      const save: Save = { body: String(init?.body ?? ""), status: 0, tauriResponse: null, text: null };
      w.__e2eChip.saves.push(save);
      return fetch0(input, init).then(async (r) => {
        save.status = r.status;
        save.tauriResponse = r.headers.get("Tauri-Response");
        save.text = (await r.clone().text()).slice(0, 300);
        return r;
      });
    };
    await tauri.invoke("plugin:event|listen", {
      event: "kbot://bots",
      target: { kind: "Any" },
      handler: tauri.transformCallback(() => {
        w.__e2eChip.events++;
      }),
    });
    await tauri.invoke("plugin:event|listen", {
      event: "e2e://barrier",
      target: { kind: "Any" },
      handler: tauri.transformCallback((e) => {
        w.__e2eChip.barrier = e.payload as number;
      }),
    });
  });
}

/**
 * The recorded saves and `kbot://bots` count, read after an `e2e://barrier`
 * round trip so every event the app emitted before it has arrived.
 */
async function savesAfterBarrier(browser: Browser) {
  return (await browser.execute(async () => {
    const w = window as unknown as ErrHooks;
    const seq = ++w.__e2eChip.seq;
    await w.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "e2e://barrier", payload: seq });
    const deadline = Date.now() + 5_000;
    while (w.__e2eChip.barrier !== seq) {
      if (Date.now() > deadline) throw new Error("e2e barrier event never arrived");
      await new Promise((r) => setTimeout(r, 5));
    }
    return { saves: w.__e2eChip.saves, events: w.__e2eChip.events };
  })) as { saves: Save[]; events: number };
}

/** Creates the bot and skips setup: it follows Kbot Settings (Claude · Sonnet 5.5 Medium). */
async function startBot(env: Record<string, string> = {}) {
  const session = await launch(dataDir, env);
  const { browser } = session;
  await createBot(browser, ERR_BOT);
  await waitForText(browser, `Hi, I'm ${ERR_BOT}!`);
  await browser.$(button("Skip setup")).click();
  await chipReads(browser, "Claude · Sonnet 5.5 Medium");
  return session;
}

async function openErrPopover(browser: Browser) {
  await browser.$(chip).click();
  await browser.$(errPopover).waitForDisplayed({ timeout: 5_000 });
}

const textInPopover = (browser: Browser, re: string) =>
  browser.execute((sel: string, re: string) => new RegExp(re).test(document.querySelector(sel)?.textContent ?? ""), errPopover, re);

/**
 * FX-A: the bot moves to Antigravity on its own model while `agy models`
 * fails once. The settings panel stays closed (it lists models too). Returns
 * fake-agy's log and the fail file, which the failed load used up.
 */
async function modelsListFailed() {
  const log = join(dataDir, "agy-calls.jsonl");
  const failFile = join(dataDir, "agy-models-fail");
  const session = await startBot({ FAKE_AGY_LOG: log, FAKE_AGY_MODELS_FAIL_FILE: failFile });
  const { browser } = session;
  assert.equal(agyModelsCalls(log), 0, "no model list was loaded before arming");
  // Armed before the switch: the chip loads Antigravity's list as soon as the bot runs on it.
  writeFileSync(failFile, "fail\n");
  const bots = await invoke<{ id: string; name: string; config: Record<string, unknown> }[]>(browser, "list_bots");
  const bot = bots.find((b) => b.name === ERR_BOT);
  assert.ok(bot, "the bot is listed");
  await invoke(browser, "update_bot_config", {
    botId: bot.id,
    config: { ...bot.config, provider: "antigravity", antigravityModel: OWN_MODEL },
  });
  await browser.waitUntil(
    async () => (await browser.$(chip).getAttribute("aria-label"))?.startsWith("AI: Antigravity · ") && !existsSync(failFile),
    {
      timeout: 10_000,
      timeoutMsg: `the failing model list load never happened (chip: ${await browser.$(chip).getAttribute("aria-label")}, fail file left: ${existsSync(failFile)})`,
    },
  );
  assert.equal(await browser.$(`aside[aria-label="${ERR_BOT} settings"]`).isExisting(), false, "the settings panel stayed closed");
  return { session, log, failFile };
}

test("when the model list fails to load, the chip shows Couldn't load models, the fallback and the bot's own model (TASK-015 TC-1)", async () => {
  const { session, log } = await modelsListFailed();
  try {
    const { browser } = session;
    await openErrPopover(browser);
    await browser.$(modelsFailed).waitForDisplayed({ timeout: 5_000 });
    assert.match(await browser.$(modelsFailed).getText(), /Couldn't load models/);
    assert.equal(await browser.$(`${modelsFailed} button`).getText(), "Try again");
    // The box comes before the model rows, on screen and in the DOM.
    const place = await browser.execute((p: string) => {
      const box = document.querySelector(`${p} [data-testid="models-failed"]`);
      const rows = document.querySelector(`${p} [role="radiogroup"][aria-label="Antigravity model"]`);
      if (!box || !rows) return null;
      return {
        boxBottom: box.getBoundingClientRect().bottom,
        rowsTop: rows.getBoundingClientRect().top,
        before: Boolean(box.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    }, errPopover);
    assert.ok(place && place.before && place.boxBottom <= place.rowsTop, `failure box not above the rows: ${JSON.stringify(place)}`);

    const rows = await rowsOf(browser, "Antigravity model");
    // The first row is the fallback. Its name comes from the machine's Antigravity settings, so only its badge is checked.
    assert.equal(rows[0]?.badge, "Kbot default", `first row is not the fallback: ${JSON.stringify(rows)}`);
    assert.equal(isOwnModel(rows[0]), false);
    const own = rows.filter(isOwnModel);
    assert.equal(own.length, 1, `the bot's own model is listed once: ${JSON.stringify(rows)}`);
    assert.deepEqual(
      rows.filter((r) => r.checked === "true"),
      own,
      "the bot's own model is the only checked row",
    );
    assert.equal(agyModelsCalls(log), 1);
  } finally {
    await session.close();
  }
});

test("the fallback row can be picked while the model list has failed (TASK-015 TC-2)", async () => {
  const { session } = await modelsListFailed();
  try {
    const { browser } = session;
    await openErrPopover(browser);
    await browser.$(modelsFailed).waitForDisplayed({ timeout: 5_000 });
    const fallback = (await rowsOf(browser, "Antigravity model"))[0].name;
    assert.ok(fallback, "the fallback row has a name");

    await browser.$(`(${radioGroup("Antigravity model")}/*[@role="radio"])[1]`).click();
    await chipReads(browser, `Antigravity · ${fallback} Medium`);
    await browser.waitUntil(async () => (await rowsOf(browser, "Antigravity model"))[0]?.checked === "true", {
      timeout: 5_000,
      timeoutMsg: "the fallback row never became checked",
    });
    const rows = await rowsOf(browser, "Antigravity model");
    // The own model may leave the list once the bot no longer uses it; it is never still checked.
    assert.deepEqual(
      rows.filter((r) => r.checked === "true").map((r) => r.name),
      [fallback],
      `only the fallback is checked: ${JSON.stringify(rows)}`,
    );
    assert.equal(rows.some((r) => r.checked === "true" && isOwnModel(r)), false);
    assert.equal(await browser.$$(errAlert).length, 0);
    assert.equal(await textInPopover(browser, "Couldn't save"), false);
    assert.equal(readConfig().antigravityModel ?? null, null);
  } finally {
    await session.close();
  }
});

test("Try again after a failed model list loads the real list with one more agy models call (TASK-015 TC-3)", async () => {
  const { session, log, failFile } = await modelsListFailed();
  try {
    const { browser } = session;
    await openErrPopover(browser);
    await browser.$(modelsFailed).waitForDisplayed({ timeout: 5_000 });
    assert.equal(existsSync(failFile), false);

    await browser.$(`${modelsFailed} button`).click();
    for (const model of ["Gemini 4 Neon", "Orchestrator (Carbon)", "Claude Opus 5.5"]) {
      await browser.$(radio("Antigravity model", model)).waitForDisplayed({ timeout: 10_000 });
    }
    await browser.$(modelsFailed).waitForExist({ reverse: true, timeout: 5_000 });
    assert.equal(agyModelsCalls(log), 2, "the failed load and the retry");
  } finally {
    await session.close();
  }
});

test("picking the AI agent, model and effort already in effect saves nothing; a different pick saves once (TASK-015 TC-4, TC-5)", async () => {
  const session = await startBot();
  try {
    const { browser } = session;
    const cfg0 = rawConfig();
    await recordSaves(browser);
    await openErrPopover(browser);

    // TC-4: the checked values, clicked again.
    await browser.$(radio("AI agent", "Claude")).click();
    await browser.$(radio("Claude model", "Sonnet 5.5")).click();
    await browser.$(radio("Reasoning effort", "Medium")).click();
    const same = await savesAfterBarrier(browser);
    assert.equal(same.saves.length, 0, `update_bot_config calls: ${JSON.stringify(same.saves)}`);
    assert.equal(same.events, 0, "kbot://bots events");
    assert.equal(await browser.$(errPopover).isDisplayed(), true);
    assert.equal(await browser.$$(errAlert).length, 0);
    assert.equal(await browser.$(chip).getAttribute("aria-label"), "AI: Claude · Sonnet 5.5 Medium");
    for (const [group, label] of [
      ["AI agent", "Claude"],
      ["Claude model", "Sonnet 5.5"],
      ["Reasoning effort", "Medium"],
    ]) {
      assert.equal(await browser.$(radio(group, label)).getAttribute("aria-checked"), "true", `${label} still checked`);
    }
    assert.equal(rawConfig(), cfg0);

    // TC-5, the control: the same recorder counts a real pick.
    await browser.$(radio("Reasoning effort", "High")).click();
    await chipReads(browser, "Claude · Sonnet 5.5 High");
    const changed = await savesAfterBarrier(browser);
    assert.equal(changed.saves.length, 1, `update_bot_config calls: ${JSON.stringify(changed.saves)}`);
    assert.notEqual(changed.saves[0].tauriResponse, "error");
    assert.ok(changed.events >= 1, "at least one kbot://bots event");
    assert.equal(await browser.$(chip).getAttribute("aria-label"), "AI: Claude · Sonnet 5.5 High");
  } finally {
    await session.close();
  }
});

/**
 * FX-S: the bot at Claude · Sonnet 5.5 Medium, the recorder on, the popover
 * open, then the save hook armed with "e2e: disk is full" (last, so create,
 * Skip and the popover use nothing up). Returns the stored config and the hook file.
 */
async function saveWillFail() {
  const failFile = join(dataDir, "config-save-fail");
  const session = await startBot({ KBOT_E2E_FAIL_CONFIG_SAVE: failFile });
  const { browser } = session;
  assert.equal(existsSync(failFile), false);
  const cfg0 = rawConfig();
  await recordSaves(browser);
  await openErrPopover(browser);
  writeFileSync(failFile, "e2e: disk is full");
  return { session, cfg0, failFile };
}

/** Picks Opus 5.5, whose save fails, and returns the alert's text. */
async function failedOpusPick(browser: Browser) {
  await browser.$(radio("Claude model", "Opus 5.5")).click();
  await browser.$(errAlert).waitForDisplayed({ timeout: 5_000 });
  return browser.$(errAlert).getText();
}

test("a failed save shows Couldn't save, reverts the pick and keeps the popover open (TASK-015 TC-6)", async () => {
  const { session, cfg0, failFile } = await saveWillFail();
  try {
    const { browser } = session;
    assert.equal(await failedOpusPick(browser), "Couldn't save: e2e: disk is full");
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");
    await browser.waitUntil(async () => (await browser.$(radio("Claude model", "Sonnet 5.5")).getAttribute("aria-checked")) === "true", {
      timeout: 5_000,
      timeoutMsg: "the pick was never undone in the popover",
    });
    assert.equal(await browser.$(errPopover).isDisplayed(), true);
    assert.equal(await browser.$(radio("Claude model", "Opus 5.5")).getAttribute("aria-checked"), "false");
    assert.equal(rawConfig(), cfg0);
    const after = await savesAfterBarrier(browser);
    assert.equal(after.saves.length, 1, `update_bot_config calls: ${JSON.stringify(after.saves)}`);
    assert.equal(after.saves[0].tauriResponse, "error");
    assert.equal(after.events, 0, "kbot://bots events after the failed save");
    assert.equal(existsSync(failFile), false, "the hook is used up");
  } finally {
    await session.close();
  }
});

test("after a failed save the next pick saves and clears the error (TASK-015 TC-7)", async () => {
  const { session, failFile } = await saveWillFail();
  try {
    const { browser } = session;
    // The next pick clears the alert, so it is checked first.
    assert.equal(await failedOpusPick(browser), "Couldn't save: e2e: disk is full");
    assert.equal(existsSync(failFile), false);

    await browser.$(radio("Claude model", "Opus 5.5")).click();
    await chipReads(browser, "Claude · Opus 5.5 Medium");
    await browser.$(errAlert).waitForExist({ reverse: true, timeout: 5_000 });
    assert.equal(await browser.$(radio("Claude model", "Opus 5.5")).getAttribute("aria-checked"), "true");
    assert.equal(readConfig().model, "claude-opus-5-5");
  } finally {
    await session.close();
  }
});

test("closing the popover clears a save error (TASK-015 TC-8)", async () => {
  const { session, cfg0 } = await saveWillFail();
  try {
    const { browser } = session;
    assert.equal(await failedOpusPick(browser), "Couldn't save: e2e: disk is full");

    await browser.keys("Escape");
    await browser.$(errPopover).waitForExist({ reverse: true, timeout: 5_000 });
    await openErrPopover(browser);
    assert.equal(await browser.$$(errAlert).length, 0);
    assert.equal(await textInPopover(browser, "Couldn't save"), false);
    assert.equal(await browser.$(chip).getAttribute("aria-label"), "AI: Claude · Sonnet 5.5 Medium");
    assert.equal(rawConfig(), cfg0);
  } finally {
    await session.close();
  }
});
