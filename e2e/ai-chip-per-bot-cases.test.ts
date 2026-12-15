// TASK-009: the AI chip keeps its state per bot. Quick picks on bot A followed
// at once by a switch to bot B save only to A, B's chip shows B's own AI, and a
// save for A that fails after the switch writes nothing and shows nothing in B.
//
// Shared data (e2e-cases.md): A = Claude · Sonnet 5.5 · Medium, B = Codex ·
// its default model · Low, both as the bot's own choice. Picks on A: model
// Opus 5.5 (M2), then effort High.
//
// The browser mock holds A's save open with `?saveConfig=slow|fail`. Here the
// test holds SQLite's write lock (the app waits on it through busy_timeout), so
// A's save is still in flight when B is clicked; for TC-3 a trigger then makes
// that held save fail after the switch. TC-4 is the plain desktop path.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, button, createBot, launch, sidebarRow, waitForText } from "./app.ts";

const chip = 'button[aria-label^="AI:"]';
const radio = (group: string, label: string) =>
  `//*[@role="radiogroup"][@aria-label="${group}"]/*[@role="radio"][contains(normalize-space(), "${label}")]`;
const popover = (name: string) => `[role="dialog"][aria-label="AI for ${name}"]`;
const composer = (name: string) => `textarea[placeholder="Message ${name}"]`;
const A_START = "AI: Claude · Sonnet 5.5 Medium";
const A_PICKED = "AI: Claude · Opus 5.5 High";

type Rows = Record<string, { id: string; config: string }>;

/** `SELECT id, config FROM bots`, by bot name. */
function rows(dataDir: string): Rows {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    const out: Rows = {};
    for (const r of db.prepare("SELECT id, name, config FROM bots").all() as { id: string; name: string; config: string }[])
      out[r.name] = { id: r.id, config: r.config };
    return out;
  } finally {
    db.close();
  }
}

/** The config without the two picked fields, to compare everything else. */
const rest = (config: string) => JSON.stringify({ ...JSON.parse(config), model: null, effort: null });

async function chipReads(browser: Browser, label: string) {
  await browser.waitUntil(async () => (await browser.$(chip).getAttribute("aria-label")) === label, {
    timeout: 5_000,
    timeoutMsg: `chip never read "${label}" (last: ${await browser.$(chip).getAttribute("aria-label")})`,
  });
}

type Pop = { heading: string | null; checked: Record<string, string | null>; source: string | null; alerts: string[]; couldntSave: boolean };

/** What the open AI popover shows, and any alert or "Couldn't save" in the window. */
async function popState(browser: Browser) {
  return (await browser.execute(() => {
    const p = document.querySelector('[role="dialog"][aria-label^="AI for"]');
    if (!p) return null;
    const checked: Record<string, string | null> = {};
    p.querySelectorAll('[role="radiogroup"]').forEach((g) => {
      const c = g.querySelector('[role="radio"][aria-checked="true"]');
      checked[g.getAttribute("aria-label")!] = c ? (c.textContent || "").replace(/\s+/g, " ").trim() : null;
    });
    const text = (p.textContent || "").replace(/\s+/g, " ");
    return {
      heading: p.getAttribute("aria-label"),
      checked,
      source: /This bot's own choice/.test(text) ? "own" : /Same as Kbot Settings/.test(text) ? "app" : null,
      alerts: [...document.querySelectorAll('[role="alert"]')].map((a) => a.textContent || ""),
      couldntSave: /Couldn't save/.test(document.body.textContent || ""),
    };
  })) as Pop | null;
}

/** B's chip and popover show B's own AI (Codex · its default · Low), with no error. */
async function assertBShowsItsOwn(browser: Browser) {
  const label = (await browser.$(chip).getAttribute("aria-label")) ?? "";
  assert.match(label, /^AI: Codex · .* Low$/);
  assert.doesNotMatch(label, /Opus|High|Claude/);
  await browser.$(chip).click();
  await browser.$(popover("Bot B")).waitForDisplayed();
  const pop = await popState(browser);
  assert.equal(pop?.heading, "AI for Bot B");
  assert.equal(pop?.checked["AI agent"], "Codex");
  assert.match(pop?.checked["Codex model"] ?? "", /default/i);
  assert.equal(pop?.checked["Reasoning effort"], "Low");
  assert.equal(pop?.source, "own");
  assert.deepEqual(pop?.alerts, []);
  assert.equal(pop?.couldntSave, false);
  await browser.keys("Escape");
  await browser.$(popover("Bot B")).waitForExist({ reverse: true });
}

/** Everything the chat ever showed while it was B's: chip labels and any "Couldn't save". */
async function assertBLogClean(browser: Browser) {
  const log = (await browser.execute(() => (window as any).__chipLog)) as { chip: string | null; composer: string | null; couldntSave: boolean }[];
  const onB = log.filter((e) => e.composer === "Message Bot B");
  assert.ok(onB.length > 0, "the recorder never saw B's chat");
  assert.ok(
    onB.every((e) => !/Opus|High|Claude/.test(e.chip ?? "") && !e.couldntSave),
    `B's chat showed A's state: ${JSON.stringify(onB)}`,
  );
}

/**
 * Launches the app with A and B as in the shared data and A's chat open.
 * Codex is a signed-in fake with its own CODEX_HOME, so the real `codex` and
 * ~/.codex are never used. Returns the rows before any pick.
 */
async function open(t: { after: (fn: () => Promise<void>) => void }) {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const codex = join(dataDir, "codex");
  writeFileSync(codex, '#!/bin/sh\nif [ "$1" = login ]; then echo "Logged in using ChatGPT"; exit 0; fi\necho "fake codex" >&2\nexit 1\n');
  chmodSync(codex, 0o755);
  const session = await launch(dataDir, { KBOT_CODEX_BIN: codex, CODEX_HOME: dataDir });
  t.after(async () => {
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { browser } = session;
  await createBot(browser, "Bot B", "bot02");
  await waitForText(browser, "Hi, I'm Bot B!");
  await browser.$(button("Skip setup")).click();
  await createBot(browser, "Bot A", "bot01");
  await waitForText(browser, "Hi, I'm Bot A!");
  await browser.$(button("Skip setup")).click();
  const seeded = await browser.executeAsync((done: (v: string) => void) => {
    const invoke = (window as any).__TAURI_INTERNALS__.invoke;
    (async () => {
      const bots = (await invoke("list_bots")) as any[];
      const a = bots.find((b) => b.name === "Bot A");
      const b = bots.find((b) => b.name === "Bot B");
      await invoke("update_bot_config", { botId: a.id, config: { ...a.config, provider: "claude", model: "claude-sonnet-5-5", effort: "medium" } });
      await invoke("update_bot_config", { botId: b.id, config: { ...b.config, provider: "codex", codexModel: null, effort: "low" } });
      done("ok");
    })().catch((e) => done(String(e)));
  });
  assert.equal(seeded, "ok");
  await browser.$(sidebarRow("Bot A")).click();
  await browser.$(composer("Bot A")).waitForDisplayed();
  await chipReads(browser, A_START);

  // Records every chip label the chat shows (with whose chat it is) and any
  // "Couldn't save", so a value that flashes on B's chip is caught too.
  // Also logs each update_bot_config call: which bot, when it went out and when it ended.
  await browser.execute(() => {
    const w = window as any;
    w.__chipLog = [];
    let last = "";
    const tick = () => {
      const chip = document.querySelector('button[aria-label^="AI:"]')?.getAttribute("aria-label") ?? null;
      const composer = document.querySelector("main textarea")?.getAttribute("placeholder") ?? null;
      const couldntSave = /Couldn't save/.test(document.body.textContent || "");
      const key = `${chip}|${composer}|${couldntSave}`;
      if (key !== last) {
        last = key;
        w.__chipLog.push({ t: Math.round(performance.now()), chip, composer, couldntSave });
      }
    };
    new MutationObserver(tick).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    tick();
    // invoke() is read-only on __TAURI_INTERNALS__; its IPC goes through fetch.
    w.__saves = [];
    const fetch0 = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("update_bot_config")) return fetch0(input, init);
      let args: any = {};
      try {
        args = JSON.parse(String(init?.body ?? "{}"));
      } catch {}
      const call = { botId: args?.botId, model: args?.config?.model, effort: args?.config?.effort, start: Date.now(), end: 0, ok: false };
      w.__saves.push(call);
      return fetch0(input, init).then(
        // A command error comes back as a response marked "Tauri-Response: error".
        (r) => ((call.end = Date.now()), (call.ok = r.ok && r.headers.get("Tauri-Response") !== "error"), r),
        (e) => {
          call.end = Date.now();
          throw e;
        },
      );
    };
  });

  const before = rows(dataDir);
  assert.match(before["Bot A"].config, /"provider":"claude"/);
  assert.match(before["Bot A"].config, /"model":"claude-sonnet-5-5"/);
  assert.match(before["Bot B"].config, /"provider":"codex"/);
  assert.match(before["Bot B"].config, /"effort":"low"/);
  return { browser, dataDir, before };
}

type Picks = { pick2: number; switchAt: number; bChip: string | null; bComposerShown: boolean; popStayedOpen: boolean; effortShown: string | null };

/**
 * In one script: Opus 5.5, then High 60 ms later (the popover stays open),
 * then bot B in the sidebar 30 ms after that. Also reads B's chip 50 ms after
 * the switch. Times are Date.now(), as in `__saves`.
 */
function pickThenSwitch(browser: Browser) {
  return browser.executeAsync((done: (v: Picks) => void) => {
    const radio = (group: string, label: string) =>
      [...document.querySelectorAll(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)].find((r) =>
        (r.textContent || "").includes(label),
      ) as HTMLElement;
    radio("Claude model", "Opus 5.5").click();
    setTimeout(() => {
      const popStayedOpen = !!document.querySelector('[role="dialog"][aria-label="AI for Bot A"]');
      radio("Reasoning effort", "High").click();
      const pick2 = Date.now();
      setTimeout(() => {
        const effortShown = document.querySelector('[role="radiogroup"][aria-label="Reasoning effort"] [aria-checked="true"]')?.textContent ?? null;
        const row = [...document.querySelectorAll("nav button")].find((b) => (b.textContent || "").includes("Bot B")) as HTMLElement;
        const switchAt = Date.now();
        row.click();
        setTimeout(() => {
          done({
            pick2,
            switchAt,
            bChip: document.querySelector('button[aria-label^="AI:"]')?.getAttribute("aria-label") ?? null,
            bComposerShown: !!document.querySelector('textarea[placeholder="Message Bot B"]'),
            popStayedOpen,
            effortShown,
          });
        }, 50);
      }, 30);
    }, 60);
  });
}

/**
 * Takes SQLite's write lock so the app's next write waits (busy_timeout is
 * 5 s), and optionally adds a trigger that fails A's first save (Opus with
 * effort still Medium). `release` commits, which lets the held save run.
 */
function holdWrites(dataDir: string, failFirstSaveOf?: string) {
  const db = new DatabaseSync(join(dataDir, "kbot.db"));
  db.exec("BEGIN IMMEDIATE");
  if (failFirstSaveOf)
    db.exec(
      `CREATE TRIGGER e2e_fail_save BEFORE UPDATE OF config ON bots
       WHEN OLD.id = '${failFirstSaveOf}' AND NEW.config LIKE '%"model":"claude-opus-5-5"%' AND NEW.config LIKE '%"effort":"medium"%'
       BEGIN SELECT RAISE(ABORT, 'e2e: this save fails'); END`,
    );
  return {
    release: () => db.exec("COMMIT"),
    close: () => {
      if (failFirstSaveOf) db.exec("DROP TRIGGER IF EXISTS e2e_fail_save");
      db.close();
    },
  };
}

type Save = { botId: string; model: string | null; effort: string | null; start: number; end: number; ok: boolean };
const saves = async (browser: Browser) => (await browser.execute(() => (window as any).__saves)) as Save[];

/**
 * Opens A's popover, holds the database, picks and switches to B, then lets
 * the held save go. Returns the picks script's result once the page answers.
 */
async function pickWhileHeld(browser: Browser, dataDir: string, failFirstSaveOf?: string) {
  await browser.$(chip).click();
  await browser.$(popover("Bot A")).waitForDisplayed();
  const hold = holdWrites(dataDir, failFirstSaveOf);
  try {
    const picks = pickThenSwitch(browser);
    // The app's command waits on the lock (and blocks its main thread), so the
    // script's answer only comes back once the lock goes.
    await new Promise((r) => setTimeout(r, 1_000));
    const releasedAt = Date.now();
    hold.release();
    const result = { ...(await picks), releasedAt };
    // The switch came while the lock (so A's first save) was still held.
    assert.ok(result.switchAt < releasedAt, JSON.stringify(result));
    // Let A's queued saves settle (each is a few ms once the lock is free).
    await browser.pause(2_000);
    return result;
  } finally {
    hold.close();
  }
}

test("TC-1: switching to B while A's picks are still saving leaves B untouched and shows B's own values", async (t) => {
  const { browser, dataDir, before } = await open(t);
  const picks = await pickWhileHeld(browser, dataDir);
  const calls = await saves(browser);
  t.diagnostic(`picks ${JSON.stringify(picks)} saves ${JSON.stringify(calls)}`);

  // The switch came while A's first save was still in flight.
  assert.equal(picks.popStayedOpen, true);
  assert.match(picks.effortShown ?? "", /High/);
  assert.ok(calls.length > 0 && calls[0].start <= picks.switchAt && calls[0].end > picks.switchAt, JSON.stringify({ picks, calls }));
  assert.ok(picks.switchAt - picks.pick2 < 500);
  // Every save went to A.
  assert.ok(calls.every((c) => c.botId === before["Bot A"].id), JSON.stringify(calls));

  // B's chat opened with B's own chip, even before A's save was done.
  assert.equal(picks.bComposerShown, true);
  // 50 ms after the switch B's chip may not be drawn yet, but never with A's state.
  assert.doesNotMatch(picks.bChip ?? "", /Opus|High|Claude/);
  await browser.$(composer("Bot B")).waitForDisplayed();
  await assertBShowsItsOwn(browser);
  await assertBLogClean(browser);

  // B's stored config is byte-for-byte unchanged.
  assert.equal(rows(dataDir)["Bot B"].config, before["Bot B"].config);
});

test("TC-2: A keeps both quick picks after the switch, and its chip shows them on return", async (t) => {
  const { browser, dataDir, before } = await open(t);
  const picks = await pickWhileHeld(browser, dataDir);
  const calls = await saves(browser);
  t.diagnostic(`picks ${JSON.stringify(picks)} saves ${JSON.stringify(calls)}`);
  assert.ok(calls.length > 0 && calls[0].end > picks.switchAt, JSON.stringify({ picks, calls }));
  assert.ok(calls.every((c) => c.botId === before["Bot A"].id && c.ok), JSON.stringify(calls));

  // A stored the last value of each picked field; nothing else changed.
  const after = rows(dataDir);
  const a = JSON.parse(after["Bot A"].config);
  assert.equal(a.provider, "claude");
  assert.equal(a.model, "claude-opus-5-5");
  assert.equal(a.effort, "high");
  assert.equal(rest(after["Bot A"].config), rest(before["Bot A"].config));
  assert.equal(after["Bot B"].config, before["Bot B"].config);

  // Back on A, the chip and popover read the picks, with no error.
  await browser.$(composer("Bot B")).waitForDisplayed();
  await browser.$(sidebarRow("Bot A")).click();
  await browser.$(composer("Bot A")).waitForDisplayed();
  await chipReads(browser, A_PICKED);
  await browser.$(chip).click();
  await browser.$(popover("Bot A")).waitForDisplayed();
  const pop = await popState(browser);
  assert.equal(pop?.checked["AI agent"], "Claude");
  assert.match(pop?.checked["Claude model"] ?? "", /Opus 5\.5/);
  assert.equal(pop?.checked["Reasoning effort"], "High");
  assert.equal(pop?.source, "own");
  assert.deepEqual(pop?.alerts, []);
  assert.equal(pop?.couldntSave, false);
});

test("TC-3: a save for A that fails after the switch writes nothing and shows no error in B", async (t) => {
  const { browser, dataDir, before } = await open(t);
  const picks = await pickWhileHeld(browser, dataDir, before["Bot A"].id);
  const calls = await saves(browser);
  t.diagnostic(`picks ${JSON.stringify(picks)} saves ${JSON.stringify(calls)}`);

  // A's first save went out before the switch and failed after it.
  assert.ok(calls.length > 0, "no save went out");
  assert.equal(calls[0].botId, before["Bot A"].id);
  assert.equal(calls[0].ok, false);
  assert.ok(calls[0].start <= picks.switchAt && calls[0].end > picks.switchAt, JSON.stringify({ picks, calls }));
  assert.ok(calls.every((c) => c.botId === before["Bot A"].id), JSON.stringify(calls));

  // B shows its own values and no error, at the switch and after the failure.
  assert.doesNotMatch(picks.bChip ?? "", /Opus|High|Claude/);
  await browser.$(composer("Bot B")).waitForDisplayed();
  await assertBShowsItsOwn(browser);
  await assertBLogClean(browser);

  // Neither bot's config changed: A keeps Claude · Sonnet · Medium.
  const after = rows(dataDir);
  assert.equal(after["Bot A"].config, before["Bot A"].config);
  assert.equal(after["Bot B"].config, before["Bot B"].config);
});

test("TC-4: quick picks on A then a switch to B save only to A (desktop path)", async (t) => {
  const { browser, dataDir, before } = await open(t);
  await browser.$(chip).click();
  await browser.$(popover("Bot A")).waitForDisplayed();
  await browser.$(radio("Claude model", "Opus 5.5")).click();
  await browser.$(radio("Reasoning effort", "High")).click();
  await browser.$(sidebarRow("Bot B")).click();

  await browser.$(composer("Bot B")).waitForDisplayed();
  await assertBShowsItsOwn(browser);
  await browser.pause(2_000);
  await assertBLogClean(browser);
  // Still no error on B once the saves have settled.
  assert.equal((await popState(browser)) === null, true);
  assert.equal(await browser.execute(() => /Couldn't save/.test(document.body.textContent || "")), false);

  const after = rows(dataDir);
  assert.equal(after["Bot B"].config, before["Bot B"].config);
  const a = JSON.parse(after["Bot A"].config);
  assert.equal(a.provider, "claude");
  assert.equal(a.model, "claude-opus-5-5");
  assert.equal(a.effort, "high");
  assert.equal(rest(after["Bot A"].config), rest(before["Bot A"].config));

  await browser.$(sidebarRow("Bot A")).click();
  await browser.$(composer("Bot A")).waitForDisplayed();
  await chipReads(browser, A_PICKED);
});
