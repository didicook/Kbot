// Launches the e2e build of the app (`npm run build:e2e`) and connects to the
// WebDriver server that the `e2e` cargo feature embeds in it.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { remote } from "webdriverio";

const APP = join(
  import.meta.dirname,
  "../src-tauri/target/debug",
  process.platform === "win32" ? "kbot.exe" : "kbot",
);
const PORT = 4455;

/** Stands in for Claude Code; see the file for the env vars it reads. */
export const FAKE_CLAUDE = join(import.meta.dirname, "fake-claude.ts");

/** Stands in for the Codex CLI (`codex`, via KBOT_CODEX_BIN); see the file for the env vars it reads. */
export const FAKE_CODEX = join(import.meta.dirname, "fake-codex.ts");

/** Stands in for the Antigravity CLI (`agy`); see the file for the env vars it reads. */
export const FAKE_AGY = join(import.meta.dirname, "fake-agy.ts");

/**
 * A summarizer reply (fake-claude's FAKE_CLAUDE_MEMORY) that changes nothing:
 * an empty summary keeps the current one and no ops leave the facts, so only
 * the watermark moves (no version bump, no revision). Clear History saves
 * memory first (TASK-006), so suites that clear a chat but don't test memory
 * use it.
 */
export const NOOP_SUMMARIZER = { mode: "ok", ops: { summary: "", add: [], update: [], remove: [] } };

/** Writes `NOOP_SUMMARIZER` into `dataDir` and returns the env that points fake-claude at it. */
export function noopSummarizer(dataDir: string): Record<string, string> {
  const file = join(dataDir, "fake-memory-noop.json");
  writeFileSync(file, JSON.stringify(NOOP_SUMMARIZER));
  return { FAKE_CLAUDE_MEMORY: file };
}

/**
 * Starts the app with its database in `dataDir` and opens a WebDriver session
 * to its window. Claude Code is replaced by `fake-claude.ts`; `env` adds or
 * overrides variables (e.g. FAKE_CLAUDE_STATE). Antigravity's `agy` is replaced
 * by `fake-agy.ts`.
 */
export async function launch(dataDir: string, env: Record<string, string> = {}) {
  const app: ChildProcess = spawn(APP, {
    env: {
      ...process.env,
      KBOT_DATA_DIR: dataDir,
      TAURI_WEBDRIVER_PORT: String(PORT),
      KBOT_CLAUDE_BIN: FAKE_CLAUDE,
      // Never the user's real `agy`, even in tests that don't pick Antigravity.
      KBOT_AGY_BIN: FAKE_AGY,
      // No background memory updates (TASK-005) unless a test asks for them:
      // they would add summarizer calls and memory changes to other suites.
      KBOT_MEMORY_AUTO: "0",
      ...env,
    },
    stdio: "inherit",
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/status`)).ok) break;
    } catch {
      // Server not up yet.
    }
    if (app.exitCode !== null) throw new Error(`app exited with code ${app.exitCode}`);
    if (Date.now() > deadline) throw new Error("WebDriver server did not start; was the app built with `--features e2e`?");
    await new Promise((r) => setTimeout(r, 200));
  }
  const browser = await remote({ hostname: "127.0.0.1", port: PORT, capabilities: {}, logLevel: "warn" });
  return {
    browser,
    async close() {
      await browser.deleteSession().catch(() => {});
      app.kill();
      await once(app, "exit");
    },
  };
}

export type Browser = Awaited<ReturnType<typeof launch>>["browser"];

/**
 * Tells the app its window has focus, as when the user is looking at it.
 * The e2e build never becomes the active app (E2E-001), so the page never gets
 * OS focus: `useWindowFocused` stays false and nothing counts as "viewing".
 * Tests about what the user sees as it comes in (unread) call this first.
 */
export async function focusWindow(browser: Browser) {
  await browser.execute(() => window.dispatchEvent(new Event("focus")));
}

/**
 * Runs `requestAnimationFrame` callbacks in the hidden e2e window, as a shown
 * window would. The e2e build keeps its window out of view (E2E-001), and on
 * this macOS WebKit reports the page as hidden (`document.visibilityState`
 * "hidden"), so it never runs a frame: app code that waits for the next frame
 * (e.g. AiChip keeping focus in the popover after "Use Kbot Settings") never
 * runs. This hands those callbacks to a timer instead. Call it after `launch`;
 * a page reload undoes it. Does nothing when the page is shown.
 */
export async function runFrames(browser: Browser) {
  await browser.execute(() => {
    if (document.visibilityState !== "hidden") return;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 0);
    window.cancelAnimationFrame = (id: number) => window.clearTimeout(id);
  });
}

export const sidebarRow = (name: string) => `//nav//button[.//p[normalize-space()="${name}"]]`;

/** Right-clicks the bot in the sidebar and picks `item` from its context menu. */
export async function contextMenu(browser: Browser, name: string, item: string) {
  // The menu closes on any scroll, and the chat scrolls to its end when a
  // reply finishes; if that closed it before the click, open it again.
  for (let attempt = 1; ; attempt++) {
    // The embedded WebDriver has no real right button, so fire the event the click would.
    await browser.execute((xpath) => {
      const row = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null)
        .singleNodeValue as HTMLElement;
      const r = row.getBoundingClientRect();
      const at = { clientX: r.left + 40, clientY: r.top + 20 };
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, ...at }));
    }, sidebarRow(name));
    try {
      await browser.$(`//*[@role="menu"]//button[normalize-space()="${item}"]`).click();
      break;
    } catch (e) {
      if (attempt === 3) throw e;
      // A backstop: callers wait for the run to end first (`waitForRunEnd`),
      // so a retry here is worth noticing.
      console.warn(`contextMenu: "${item}" menu for ${name} closed before the click; retrying (attempt ${attempt + 1})`);
      await browser.pause(200);
    }
  }
  await browser.$('[role="menu"]').waitForExist({ reverse: true });
}

/** Fills in and submits the "Create New Bot" dialog. */
export async function createBot(browser: Browser, name: string, image = "bot01") {
  // "+" opens a menu: New bot or New team.
  await browser.$('button[aria-label="New"]').click();
  await browser.$('//*[@role="menu"][@aria-label="New"]//button[@role="menuitem"][contains(., "New bot")]').click();
  await browser.$('input[placeholder="Name your bot"]').setValue(name);
  await browser.$(`[aria-label="Picture"] button[aria-label="${image}"]`).click();
  await browser.$('[role="dialog"] button[type="submit"]').click();
  await browser.$(sidebarRow(name)).waitForDisplayed({ timeout: 5_000 });
}

/** The last enabled button with this exact label (older setup cards keep theirs, disabled). */
export const button = (label: string) => `(//button[normalize-space()="${label}" and not(@disabled)])[last()]`;

/** Types into the composer and sends. */
export async function send(browser: Browser, botName: string, text: string) {
  await browser.$(`textarea[placeholder="Message ${botName}"]`).setValue(text);
  await browser.$('button[aria-label="Send"]').click();
}

/**
 * Waits until the bot is done replying (Send is back, Stop gone). A reply's
 * text shows before its run ends, and the chat scrolls to its end when the
 * run ends, which closes an open sidebar context menu.
 */
export async function waitForRunEnd(browser: Browser, timeout = 10_000) {
  await browser.$('button[aria-label="Stop"]').waitForExist({ reverse: true, timeout });
  await browser.$('button[aria-label="Send"]').waitForExist({ timeout });
}

/** Waits for an element containing `text` anywhere in the window. */
export async function waitForText(browser: Browser, text: string, timeout = 10_000) {
  await browser.$(`//*[contains(text(), ${JSON.stringify(text)})]`).waitForDisplayed({ timeout });
}
