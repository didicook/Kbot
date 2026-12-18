// Settings › Connectors screen (TASK-019): the `[NOW]` desktop cases of
// `e2e-cases.md` (P1: TC-01, 02, 04, 06, 07, 08, 10, 11, 12, 14, 17, 19, 20,
// 21, 22, 23, 25, 28; P2: TC-15), run on the desktop build.
//
// - Each case launches its own app in a new data dir.
// - The file dialog: the e2e build reads `KBOT_E2E_PICK_FILE` instead of
//   opening it (e2e_faults.rs). Each app points it at `<dataDir>/pick.json`;
//   a test writes the fixture to pick there, or deletes it for a cancelled
//   dialog.
// - Opened addresses (README links, the Google sign-in) are appended to
//   `<dataDir>/opened-urls.txt` instead of opening a browser.
// - "Sign-in expired" is seeded for the TASK-019 cases: launch, import a
//   client, quit, set the row to `reconnect` with `node:sqlite`, relaunch. No
//   `gmail:token` is ever seeded: startup would revoke it.
// - Without the fake, the local sign-in address (`redirect_uri`) is answered
//   with Node `fetch`. Safety: no request ever carries the real `state`
//   together with a `code` (that would reach real Google).
// - Each case records every check and fails at the end with all failed ones.
//   With `KBOT_E2E_FACTS=<dir>` each case also writes its checks (and the
//   E2E-003 cases their screenshots) there.
//
// The end of the file runs against the fake Google (`fake-google.ts`,
// E2E-003): its cases TC-1 … TC-5 and TASK-019's `[E2E-003]` cases TC-40 …
// TC-46 (TC-40 = E2E-003 TC-1, TC-44 = E2E-003 TC-2). `[MOCK]` cases
// (TC-50 … TC-55) are browser-mock checks walked by hand.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { type Browser, launch } from "./app.ts";
import { type FakeGoogle, GOOGLE_CLIENT, GOOGLE_CLIENT_OTHER, GOOGLE_CLIENT_WEB, startFakeGoogle } from "./fake-google.ts";

const SECRET = "SECRET-XYZ-123";
const GOOGLE = {
  auth_uri: "https://accounts.google.com/o/oauth2/auth",
  token_uri: "https://oauth2.googleapis.com/token",
  auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
  redirect_uris: ["http://localhost"],
};
/** Client files the file dialog can "pick". */
const FILES: Record<string, string> = {
  // The fake Google knows these clients (E2E-003).
  "google-client.json": readFileSync(GOOGLE_CLIENT, "utf8"),
  "google-client-other.json": readFileSync(GOOGLE_CLIENT_OTHER, "utf8"),
  "google-client-web.json": readFileSync(GOOGLE_CLIENT_WEB, "utf8"),
  "desktop.json": JSON.stringify({
    installed: { client_id: "desk-id.apps.googleusercontent.com", project_id: "my-kbot-123", ...GOOGLE, client_secret: SECRET },
  }),
  "desktop-other.json": JSON.stringify({
    installed: { client_id: "other-id.apps.googleusercontent.com", project_id: "other-proj-456", ...GOOGLE, client_secret: "SECRET-OTHER-456" },
  }),
  "web.json": JSON.stringify({
    web: {
      client_id: "web-id.apps.googleusercontent.com",
      project_id: "my-kbot-123",
      auth_uri: GOOGLE.auth_uri,
      token_uri: GOOGLE.token_uri,
      client_secret: "SECRET-WEB-789",
      redirect_uris: ["https://example.com/callback"],
    },
  }),
  "garbage.json": "this is not json {{{\n",
  "no-secret.json": JSON.stringify({
    installed: { client_id: "nosec-id.apps.googleusercontent.com", project_id: "my-kbot-123", ...GOOGLE },
  }),
  // A valid Desktop client padded past the 64 KiB limit.
  "big.json": JSON.stringify({
    installed: {
      client_id: "big-id.apps.googleusercontent.com",
      project_id: "my-kbot-123",
      ...GOOGLE,
      client_secret: "SECRET-BIG-000",
      padding: "x".repeat(70_000),
    },
  }),
};
const fx = (name: string) => FILES[name];

const SETUP = "Gmail needs your own Google client. It takes about 10 minutes, once.";
const E_NOT_CLIENT = "This isn't a Google client file. Download the JSON of a Desktop app client.";
const E_WEB = "This is a Web application client. Create a Desktop app client instead.";
const E_CANCELLED = "Connection cancelled";
const E_TIMEOUT = "Google didn't answer in time. Try again.";
const E_MISMATCH = "Couldn't connect: the sign-in didn't match. Try again.";
const E_DENIED =
  "Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README.";
const HINT = "Expires every 7 days? Publish your app in Google Cloud. See the README.";
const OVERVIEW = [
  "What Kbot can do with Gmail",
  "Search your email and read messages and threads.",
  "Give a scheduled job the emails it needs before it runs.",
  "Let a bot search and read your email while you chat.",
  "Read-only",
  "Kbot can only read. It can't send, forward, delete or change email.",
  "Where to turn it on",
  "Gmail is off for every bot and job until you turn it on: in the bot's settings for chat, in the job's settings for scheduled jobs.",
];
const DISC_MSG = "Bots and jobs can't read your email until you connect again. Your Google client stays.";
const CHANGE_MSG = "Changing the client disconnects Gmail. Continue?";

/** One case's checks: each is recorded; `done()` fails with every failed one. */
class TC {
  /** Files the checks under `KBOT_E2E_FACTS` when that is set. */
  name: string;
  constructor(name = "") {
    this.name = name;
  }
  checks: { step: string; ok: boolean; detail?: unknown }[] = [];
  check(step: string, ok: boolean, detail?: unknown) {
    this.checks.push({ step, ok, detail });
  }
  eq(step: string, got: unknown, want: unknown) {
    this.check(step, isDeepStrictEqual(got, want), { got, want });
  }
  done() {
    const facts = process.env.KBOT_E2E_FACTS;
    if (facts && this.name) {
      mkdirSync(facts, { recursive: true });
      writeFileSync(join(facts, `${this.name}.json`), JSON.stringify(this.checks, null, 2));
    }
    const failed = this.checks.filter((c) => !c.ok);
    assert.equal(failed.length, 0, failed.map((f) => `${f.step}: ${JSON.stringify(f.detail)}`).join("\n"));
  }
}

// ---------- app ----------
type W = {
  __TAURI_INTERNALS__: {
    invoke: (cmd: string, args?: object) => Promise<unknown>;
    transformCallback: (cb: (e: { payload: unknown }) => void) => number;
  };
  __qa: { console: string[] };
};

/** Collects console errors and uncaught errors from the page, for the "no console errors" checks. */
async function hook(b: Browser) {
  await b.execute(() => {
    const w = window as unknown as W;
    w.__qa = { console: [] };
    const orig = console.error.bind(console);
    console.error = (...a: unknown[]) => {
      w.__qa.console.push(a.map(String).join(" "));
      orig(...a);
    };
    window.addEventListener("error", (e) => w.__qa.console.push(`error: ${e.message}`));
    window.addEventListener("unhandledrejection", (e) => w.__qa.console.push(`unhandledrejection: ${String(e.reason)}`));
  });
}

async function open(env: Record<string, string> = {}, dir?: string) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), "kbot-e2e-connectors-"));
  const pick = join(dataDir, "pick.json");
  const s = await launch(dataDir, { KBOT_E2E_PICK_FILE: pick, ...env });
  // The page is blank until React mounts; the Settings shortcut listener comes with it.
  await s.browser.waitUntil(async () => ((await s.browser.execute(() => document.body.innerText.trim().length)) as number) > 0, {
    timeout: 15_000,
  });
  await hook(s.browser);
  return {
    dataDir,
    pick,
    b: s.browser,
    setPick(name: string | null) {
      if (name === null) rmSync(pick, { force: true });
      else writeFileSync(pick, fx(name));
    },
    async quit() {
      await s.close();
    },
    async close() {
      await s.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
type App = Awaited<ReturnType<typeof open>>;

async function call(b: Browser, cmd: string, args: object = {}): Promise<{ ok?: unknown; err?: string }> {
  return (await b.execute(
    async (cmd, args) => {
      try {
        return { ok: (await (window as unknown as W).__TAURI_INTERNALS__.invoke(cmd, args)) ?? null };
      } catch (e) {
        return { err: typeof e === "string" ? e : JSON.stringify(e) };
      }
    },
    cmd,
    args,
  )) as { ok?: unknown; err?: string };
}

/** Gmail "Sign-in expired" with the my-kbot-123 client: launch, import desktop.json, quit, set the row to
 * `reconnect` (no `gmail:token`, so nothing is revoked at startup), relaunch on the same data dir. */
async function seeded(t: TC): Promise<App> {
  const dir = mkdtempSync(join(tmpdir(), "kbot-e2e-connectors-"));
  const first = await open({}, dir);
  const imp = await call(first.b, "import_google_client", { json: fx("desktop.json") });
  t.check("seed: import_google_client succeeded", "ok" in imp, imp);
  await first.quit();
  const db = new DatabaseSync(join(dir, "kbot.db"));
  db.exec(
    "UPDATE connectors SET status='reconnect', account='test@example.com', scopes='https://www.googleapis.com/auth/gmail.readonly', connected_at=1766000000000 WHERE id='gmail'",
  );
  const row = db.prepare("SELECT id, project_id, client_id, account, status FROM connectors").all().map((r) => ({ ...r }));
  db.close();
  const kc = keychain(dir);
  t.eq("seed: keychain.json holds gmail:client only (no gmail:token)", kc && Object.keys(kc), ["gmail:client"]);
  t.eq("seed: connectors row", row, [
    { id: "gmail", project_id: "my-kbot-123", client_id: "desk-id.apps.googleusercontent.com", account: "test@example.com", status: "reconnect" },
  ]);
  return open({}, dir);
}

const keychain = (dir: string): Record<string, string> | null => {
  const f = join(dir, "keychain.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
};
const urls = (dir: string): string[] => {
  const f = join(dir, "opened-urls.txt");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
};
async function waitUrls(dir: string, n: number, timeout = 5_000) {
  const end = Date.now() + timeout;
  while (urls(dir).length < n) {
    if (Date.now() > end) return urls(dir);
    await new Promise((r) => setTimeout(r, 50));
  }
  return urls(dir);
}

// ---------- UI ----------
const SETTINGS = '//*[@role="dialog"][@aria-label="Settings"]';
const btn = (label: string) => `${SETTINGS}//button[normalize-space()="${label}"]`;
const dlgBtn = (label: string) => `//*[@role="alertdialog"]//button[normalize-space()="${label}"]`;
const tab = (name: string) => `${SETTINGS}//*[@role="tab"][normalize-space()="${name}"]`;

async function click(b: Browser, xpath: string) {
  const el = b.$(xpath);
  await el.waitForDisplayed({ timeout: 5_000 });
  await el.click();
}

async function openSettings(b: Browser, via: "shortcut" | "menu" = "shortcut") {
  if (via === "menu") {
    // The native Kbot › Settings… item sends `kbot://open-settings` (App.tsx); WebDriver can't click the macOS menu bar.
    await b.execute(async () => {
      await (window as unknown as W).__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "kbot://open-settings", payload: null });
    });
  } else {
    await b.keys(["Control", ","]);
  }
  await b.$(SETTINGS).waitForDisplayed({ timeout: 5_000 });
}
async function openConnectors(b: Browser, via: "shortcut" | "menu" = "shortcut") {
  await openSettings(b, via);
  await click(b, tab("Connectors"));
  await b.$(`${SETTINGS}//input[@aria-label="Filter connectors"]`).waitForDisplayed({ timeout: 5_000 });
}
async function openGmail(b: Browser) {
  await click(b, `${SETTINGS}//button[@aria-label="Gmail"]`);
  await b.$('[data-testid="gmail-status"]').waitForDisplayed({ timeout: 5_000 });
}
async function back(b: Browser) {
  await click(b, `${SETTINGS}//button[@id="settings-tab-title"]`);
  await b.$(`${SETTINGS}//input[@aria-label="Filter connectors"]`).waitForDisplayed({ timeout: 5_000 });
}
async function closeSettings(b: Browser) {
  await click(b, '//*[@aria-label="Close settings"]');
  await b.$(SETTINGS).waitForExist({ reverse: true, timeout: 5_000 });
}

type View = {
  settingsOpen: boolean;
  tabs?: { text: string; selected: string | null }[];
  title?: { tag: string; text: string };
  closeButton?: boolean;
  filter?: { value: string; placeholder: string } | null;
  sections?: { label: string; header: string; rows: { name: string; state: string; lines: string[]; status: string }[] }[];
  panelText?: string;
  detail?: {
    header: string[];
    statusText: string;
    buttons: { text: string; disabled: boolean }[];
    spinner: boolean;
    gmailTabs: { text: string; selected: string | null }[];
    overview: string[];
  } | null;
  errors?: { text: string; color: string; red: boolean; under: string | null; gap: number | null; inDialog: boolean }[];
  confirm?: { title: string; message: string; buttons: string[] } | null;
  bodyHasSecret?: boolean;
  console?: string[];
};

async function view(b: Browser): Promise<View> {
  const v = (await b.execute((secret) => {
    const vis = (el: Element | null | undefined) => !!el && el.getClientRects().length > 0;
    const txt = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    const w = window as unknown as W;
    const bodyHasSecret = document.documentElement.outerHTML.includes(secret) || document.body.innerText.includes(secret);
    const dlg = document.querySelector('[role="dialog"][aria-label="Settings"]');
    if (!dlg) return { settingsOpen: false, bodyHasSecret, console: w.__qa?.console ?? [] };
    const tabs = [...dlg.querySelectorAll('nav[role="tablist"] [role="tab"]')].map((t) => ({ text: txt(t), selected: t.getAttribute("aria-selected") }));
    const titleEl = dlg.querySelector("#settings-tab-title");
    const filterEl = dlg.querySelector('input[aria-label="Filter connectors"]') as HTMLInputElement | null;
    const sections = [...dlg.querySelectorAll("section[aria-label]")].map((s) => ({
      label: s.getAttribute("aria-label") ?? "",
      header: txt(s.firstElementChild),
      rows: [...s.querySelectorAll("button[aria-label]")].map((r) => ({
        name: r.getAttribute("aria-label") ?? "",
        state: (r as HTMLElement).dataset.status ?? "",
        lines: [...r.querySelectorAll(":scope > span:nth-child(2) > span")].map(txt),
        status: txt(r.querySelector(":scope > span:last-child")),
      })),
    }));
    const panel = dlg.querySelector('[role="tabpanel"][aria-labelledby="settings-tab-title"]') as HTMLElement | null;
    const status = dlg.querySelector('[data-testid="gmail-status"]') as HTMLElement | null;
    let detail = null;
    if (status) {
      const header = [...(panel?.querySelectorAll("h3, h3 + p") ?? [])].map(txt);
      const ov = dlg.querySelector("#gmail-panel-overview") as HTMLElement | null;
      detail = {
        header,
        statusText: status.innerText.replace(/\n+/g, " | ").trim(),
        buttons: [...status.querySelectorAll("button")].filter(vis).map((x) => ({ text: txt(x), disabled: (x as HTMLButtonElement).disabled })),
        spinner: !!status.querySelector(".animate-spin"),
        gmailTabs: [...dlg.querySelectorAll('[role="tablist"][aria-label="Gmail"] [role="tab"]')].map((t) => ({ text: txt(t), selected: t.getAttribute("aria-selected") })),
        overview: ov ? [...ov.querySelectorAll("h4, li, p")].map(txt) : [],
      };
    }
    // Error lines: <p class="text-danger"> that are not the "Sign-in expired" status.
    const ad = document.querySelector('[role="alertdialog"]');
    const allButtons = [...document.querySelectorAll("button")].filter(vis);
    const errors = [...document.querySelectorAll("p.text-danger")]
      .filter((p) => vis(p) && txt(p) !== "Sign-in expired")
      .map((p) => {
        const r = p.getBoundingClientRect();
        const color = getComputedStyle(p).color;
        const m = color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
        let under: string | null = null;
        let gap: number | null = null;
        for (const x of allButtons) {
          const br = x.getBoundingClientRect();
          const overlapX = br.left < r.right && br.right > r.left;
          if (!overlapX || br.bottom > r.top + 1) continue;
          const g = r.top - br.bottom;
          if (gap === null || g < gap) {
            gap = g;
            under = txt(x);
          }
        }
        return { text: txt(p), color, red: m[0] > 150 && m[0] > m[1] + 60 && m[0] > m[2] + 60, under, gap: gap === null ? null : Math.round(gap), inDialog: !!ad?.contains(p) };
      });
    const confirm = ad
      ? {
          title: txt(ad.querySelector("#confirm-title")),
          message: txt(ad.querySelector("#confirm-title")?.nextElementSibling),
          buttons: [...ad.querySelectorAll("button")].filter(vis).map(txt),
        }
      : null;
    return {
      settingsOpen: true,
      tabs,
      title: titleEl ? { tag: titleEl.tagName, text: txt(titleEl) } : undefined,
      closeButton: vis(dlg.querySelector('[aria-label="Close settings"]')),
      filter: filterEl ? { value: filterEl.value, placeholder: filterEl.placeholder } : null,
      sections,
      panelText: panel?.innerText.replace(/\n+/g, " | ").trim(),
      detail,
      errors,
      confirm,
      bodyHasSecret,
      console: w.__qa?.console ?? [],
    };
  }, SECRET)) as View;
  return v;
}

async function waitView(b: Browser, pred: (v: View) => boolean, timeout = 5_000): Promise<View> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await view(b);
    if (pred(v)) return v;
    if (Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const btnTexts = (v: View) => (v.detail?.buttons ?? []).map((x) => x.text);
const hasBtn = (v: View, t: string) => btnTexts(v).includes(t);
const st = (v: View) => v.detail?.statusText ?? "";
const rowOf = (v: View) => {
  for (const s of v.sections ?? []) for (const r of s.rows) if (r.name === "Gmail") return { section: s.label, header: s.header, ...r };
  return null;
};
const sectionLabels = (v: View) => (v.sections ?? []).map((s) => s.label);
const isWaiting = (v: View) => st(v).includes("Finish in your browser…");

async function setFilter(b: Browser, value: string) {
  const el = b.$(`${SETTINGS}//input[@aria-label="Filter connectors"]`);
  await el.clearValue();
  if (value) await el.addValue(value);
  await b.pause(100);
}

/** Clicks Connect/Reconnect and waits for the waiting state + a new accounts.google.com URL. */
async function startSignIn(app: App, label: "Connect" | "Reconnect") {
  const before = urls(app.dataDir).length;
  await click(app.b, btn(label));
  const v = await waitView(app.b, isWaiting);
  const all = await waitUrls(app.dataDir, before + 1);
  const url = all.length > before ? all[all.length - 1] : null;
  return { v, url, before, after: all.length };
}

// =====================================================================================

test("TC-01 Connectors tab position and list with no client", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openSettings(app.b, "menu");
    let v = await view(app.b);
    t.eq("tabs in order: General, AI Providers, Connectors", v.tabs?.map((x) => x.text), ["General", "AI Providers", "Connectors"]);
    await click(app.b, tab("Connectors"));
    v = await waitView(app.b, (x) => !!x.filter);
    t.eq("Connectors tab selected", v.tabs?.find((x) => x.text === "Connectors")?.selected, "true");
    t.eq('title row reads "Connectors"', v.title, { tag: "H2", text: "Connectors" });
    t.check("close (×) button shown", v.closeButton === true);
    t.eq('filter placeholder "Filter connectors" (empty)', v.filter, { value: "", placeholder: "Filter connectors" });
    t.eq('one section "Available"', sectionLabels(v), ["Available"]);
    t.eq("Available header text", v.sections?.[0]?.header, "Available");
    t.eq("one row: Gmail / Connector · Your Google client / Not set up", v.sections?.[0]?.rows, [
      { name: "Gmail", state: "none", lines: ["Gmail", "Connector · Your Google client"], status: "Not set up" },
    ]);
    t.check('no "Active" header', !sectionLabels(v).includes("Active") && !(v.panelText ?? "").includes("Active"), v.panelText);
    t.eq("no console errors", v.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-02 Filter: case-insensitive, trimmed, no-match text, kept / reset", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    for (const [value, want] of [
      ["gm", "row"],
      [" GMAIL ", "row"],
      ["slack", "none"],
      [" slack ", "none"],
    ] as const) {
      await setFilter(app.b, value);
      const v = await view(app.b);
      if (want === "row") {
        t.eq(`filter ${JSON.stringify(value)}: Gmail row under Available`, { sections: sectionLabels(v), row: rowOf(v)?.name }, { sections: ["Available"], row: "Gmail" });
      } else {
        t.check(
          `filter ${JSON.stringify(value)}: text No connectors match "slack", no rows, no headers`,
          (v.panelText ?? "").includes('No connectors match "slack"') && (v.sections ?? []).length === 0 && !/Available|Active/.test(v.panelText ?? ""),
          v.panelText,
        );
      }
    }
    await setFilter(app.b, "gm");
    await openGmail(app.b);
    await back(app.b);
    let v = await view(app.b);
    t.eq('after Gmail › "‹ Connectors" the filter still reads "gm"', v.filter?.value, "gm");
    await closeSettings(app.b);
    await openConnectors(app.b);
    v = await view(app.b);
    t.eq("after close + reopen the filter is empty with placeholder", v.filter, { value: "", placeholder: "Filter connectors" });
    t.eq("no console errors", v.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-04 Gmail detail view — no client state, full Overview text", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    const v = await view(app.b);
    t.eq('title row: back button "‹ Connectors"', { tag: v.title?.tag, text: v.title?.text }, { tag: "BUTTON", text: "Connectors" });
    const backHasChevron = (await app.b.execute(() => !!document.querySelector("#settings-tab-title svg"))) as boolean;
    t.check("back button has the ‹ chevron icon", backHasChevron);
    t.check("close (×) button shown", v.closeButton === true);
    t.eq('header "Gmail" + "Read and search your email"', v.detail?.header, ["Gmail", "Read and search your email"]);
    t.check("status block shows the setup text", st(v).includes(SETUP), st(v));
    t.eq('"How to set it up" link and "Import client JSON…" button', btnTexts(v), ["How to set it up", "Import client JSON…"]);
    t.eq('one tab "Overview", selected; no "Permissions"', v.detail?.gmailTabs, [{ text: "Overview", selected: "true" }]);
    t.eq("Overview shows exactly the A6 text", v.detail?.overview, OVERVIEW);
    t.eq("no error text", v.errors, []);
    await back(app.b);
    const l = await view(app.b);
    t.check("list view shown again", !!l.filter && rowOf(l)?.status === "Not set up", l.panelText);
    t.eq("no console errors", l.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-06 How to set it up opens the setup README address outside Kbot", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    const handles = (await app.b.getWindowHandles()).length;
    const before = urls(app.dataDir);
    await click(app.b, btn("How to set it up"));
    const after = await waitUrls(app.dataDir, before.length + 1);
    t.eq("last line of opened-urls.txt", after[after.length - 1], "https://github.com/didicook/Kbot#connect-gmail");
    t.eq("exactly one new line", after.length - before.length, 1);
    await app.b.pause(300);
    const v = await view(app.b);
    t.check("Settings still open on the same Gmail detail view", v.settingsOpen && st(v).includes(SETUP) && v.title?.tag === "BUTTON", st(v));
    t.eq("no new window", (await app.b.getWindowHandles()).length, handles);
    t.eq("no error text", v.errors, []);
    t.eq("page URL unchanged (no navigation inside Kbot)", ((await app.b.getUrl()) as string).includes("github.com"), false);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-07 Import a valid Desktop client file → client only; secret never shown", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    app.setPick("desktop.json");
    await click(app.b, btn("Import client JSON…"));
    const v = await waitView(app.b, (x) => st(x).includes("Google client:"));
    t.check('"Google client: my-kbot-123" shown', st(v).includes("Google client: my-kbot-123"), st(v));
    t.eq('buttons "Change…" and "Connect"', btnTexts(v), ["Change…", "Connect"]);
    t.check('"Import client JSON…" and setup text gone', !hasBtn(v, "Import client JSON…") && !st(v).includes(SETUP), st(v));
    t.eq("no error text", v.errors, []);
    t.eq('"Overview" tab shown with heading', [v.detail?.gmailTabs?.[0]?.text, v.detail?.overview?.[0]], ["Overview", "What Kbot can do with Gmail"]);
    t.eq("page does not contain SECRET-XYZ-123 (detail)", v.bodyHasSecret, false);
    const kc = keychain(app.dataDir);
    t.check("control: the secret is in keychain.json (the import really carried it)", !!kc?.["gmail:client"]?.includes(SECRET), kc && Object.keys(kc));
    await back(app.b);
    const l = await view(app.b);
    t.eq('list: Gmail under Available, "Not connected"; no Active', { sections: sectionLabels(l), status: rowOf(l)?.status }, { sections: ["Available"], status: "Not connected" });
    t.eq("page does not contain SECRET-XYZ-123 (list)", l.bodyHasSecret, false);
    t.eq("no console errors", l.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-08 Import errors: exact text under the button; state unchanged; next import clears it", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    for (const [file, text] of [
      ["web.json", E_WEB],
      ["garbage.json", E_NOT_CLIENT],
      ["no-secret.json", E_NOT_CLIENT],
      ["big.json", E_NOT_CLIENT],
    ] as const) {
      app.setPick(file);
      await click(app.b, btn("Import client JSON…"));
      const v = await waitView(app.b, (x) => (x.errors ?? []).length > 0);
      const e = v.errors?.[0];
      t.eq(`${file}: exact error text`, v.errors?.map((x) => x.text), [text]);
      t.check(`${file}: error is red`, !!e?.red, e?.color);
      t.check(`${file}: error right under "Import client JSON…"`, e?.under === "Import client JSON…" && (e?.gap ?? 99) <= 12, { under: e?.under, gap: e?.gap });
      t.eq(`${file}: "Import client JSON…" enabled`, v.detail?.buttons.find((x) => x.text === "Import client JSON…")?.disabled, false);
      t.check(`${file}: setup text still shown`, st(v).includes(SETUP), st(v));
      await back(app.b);
      const l = await view(app.b);
      t.eq(`${file}: list row still "Not set up"`, rowOf(l)?.status, "Not set up");
      await openGmail(app.b);
    }
    t.eq("keychain.json has no gmail:client after the refusals", keychain(app.dataDir)?.["gmail:client"] ?? null, null);
    // An error is still shown → rewrite to desktop.json and import again.
    app.setPick("web.json");
    await click(app.b, btn("Import client JSON…"));
    const shown = await waitView(app.b, (x) => (x.errors ?? []).length > 0);
    t.eq("an error is shown before the good import", shown.errors?.map((x) => x.text), [E_WEB]);
    app.setPick("desktop.json");
    await click(app.b, btn("Import client JSON…"));
    const v = await waitView(app.b, (x) => st(x).includes("Google client:"));
    t.eq("error line gone", v.errors, []);
    t.check('"Google client: my-kbot-123" and "Connect"', st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Connect"), st(v));
    t.eq("no console errors", v.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-10 Closing the file dialog without a file changes nothing (a, b, c)", async () => {
  const t = new TC();
  // (a) and (b) on one fresh app.
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    app.setPick(null);
    await click(app.b, btn("Import client JSON…"));
    await app.b.pause(800);
    let v = await view(app.b);
    t.eq("(a) no error text", v.errors, []);
    t.check('(a) setup text + "Import client JSON…" unchanged', st(v).includes(SETUP) && hasBtn(v, "Import client JSON…"), st(v));
    t.eq("(a) Import button enabled", v.detail?.buttons.find((x) => x.text === "Import client JSON…")?.disabled, false);
    await back(app.b);
    t.eq('(a) row "Not set up"', rowOf(await view(app.b))?.status, "Not set up");
    // (b) client only.
    await openGmail(app.b);
    app.setPick("desktop.json");
    await click(app.b, btn("Import client JSON…"));
    await waitView(app.b, (x) => st(x).includes("Google client: my-kbot-123"));
    app.setPick(null);
    await click(app.b, btn("Change…"));
    await app.b.pause(800);
    v = await view(app.b);
    t.eq("(b) no confirm dialog", v.confirm, null);
    t.eq("(b) no error text", v.errors, []);
    t.check('(b) "Google client: my-kbot-123", "Connect"', st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Connect"), st(v));
    await back(app.b);
    t.eq('(b) row "Not connected"', rowOf(await view(app.b))?.status, "Not connected");
  } finally {
    await app.close();
  }
  // (c) sign-in expired, fresh seed.
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    await openGmail(s.b);
    s.setPick(null);
    await click(s.b, btn("Change…"));
    const d = await waitView(s.b, (x) => !!x.confirm);
    t.eq("(c) confirm opened", d.confirm?.title, "Change Google client?");
    await click(s.b, dlgBtn("Continue"));
    await s.b.$('//*[@role="alertdialog"]').waitForExist({ reverse: true, timeout: 5_000 });
    await s.b.pause(800);
    const v = await view(s.b);
    t.eq("(c) no error text", v.errors, []);
    t.check(
      '(c) "Sign-in expired", "Google client: my-kbot-123", "Reconnect"',
      st(v).includes("Sign-in expired") && st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Reconnect"),
      st(v),
    );
    await back(s.b);
    const l = await view(s.b);
    t.eq('(c) row "Sign-in expired" under "Active"', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Active", status: "Sign-in expired" });
    const kc = keychain(s.dataDir);
    t.check("(c) keychain still holds the my-kbot-123 client", !!kc?.["gmail:client"]?.includes(SECRET), kc && Object.keys(kc));
    t.eq("no console errors", l.console, []);
  } finally {
    await s.close();
  }
  t.done();
});

test("TC-11 Change… from client only replaces the client with no confirm", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    app.setPick("desktop.json");
    await click(app.b, btn("Import client JSON…"));
    await waitView(app.b, (x) => st(x).includes("Google client: my-kbot-123"));
    app.setPick("desktop-other.json");
    await click(app.b, btn("Change…"));
    // Watch for a confirm dialog while the change happens.
    let sawConfirm = false;
    const end = Date.now() + 3_000;
    let v = await view(app.b);
    while (Date.now() < end && !st(v).includes("other-proj-456")) {
      if (v.confirm) sawConfirm = true;
      v = await view(app.b);
    }
    t.check("no confirm dialog appeared", !sawConfirm && !v.confirm);
    t.check('"Google client: other-proj-456" with "Change…" and "Connect"', st(v).includes("Google client: other-proj-456") && hasBtn(v, "Change…") && hasBtn(v, "Connect"), st(v));
    t.eq("no error text", v.errors, []);
    await back(app.b);
    const l = await view(app.b);
    t.eq('list row under Available, "Not connected"', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Available", status: "Not connected" });
    t.eq("no console errors", l.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-12 Connect shows the waiting state outside Kbot; Cancel returns with no error", async () => {
  const t = new TC();
  const app = await open();
  try {
    await openConnectors(app.b);
    await openGmail(app.b);
    app.setPick("desktop.json");
    await click(app.b, btn("Import client JSON…"));
    await waitView(app.b, (x) => st(x).includes("Google client: my-kbot-123"));
    const handles = (await app.b.getWindowHandles()).length;
    const { v, url, before, after } = await startSignIn(app, "Connect");
    t.check('"Finish in your browser…" with a spinner', isWaiting(v) && v.detail?.spinner === true, st(v));
    t.eq('only a "Cancel" button (Connect, Change…, Disconnect hidden)', btnTexts(v), ["Cancel"]);
    t.check("opened-urls.txt has a new accounts.google.com line", after === before + 1 && !!url && new URL(url).host === "accounts.google.com", url);
    t.eq("no new Kbot window", (await app.b.getWindowHandles()).length, handles);
    await click(app.b, btn("Cancel"));
    const c = await waitView(app.b, (x) => !isWaiting(x));
    await app.b.pause(500);
    const c2 = await view(app.b);
    t.check('"Google client: my-kbot-123", "Change…", "Connect" again', st(c2).includes("Google client: my-kbot-123") && hasBtn(c2, "Change…") && hasBtn(c2, "Connect"), st(c));
    t.eq('no error text (not "Connection cancelled")', c2.errors, []);
    await back(app.b);
    const l = await view(app.b);
    t.eq('list row "Not connected" under Available', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Available", status: "Not connected" });
    t.eq("no console errors", l.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

async function importAndOpen(app: App, file = "desktop.json") {
  await openConnectors(app.b);
  await openGmail(app.b);
  app.setPick(file);
  await click(app.b, btn("Import client JSON…"));
  await waitView(app.b, (x) => st(x).includes("Google client: my-kbot-123"));
}

test("TC-14 Connect errors reachable now show their exact text; Connect works again", async () => {
  const t = new TC();
  const checkErr = (label: string, v: View, text: string) => {
    const e = v.errors?.[0];
    t.eq(`${label}: exact text`, v.errors?.map((x) => x.text), [text]);
    t.check(`${label}: red, right under "Connect"`, !!e?.red && e?.under === "Connect" && (e?.gap ?? 99) <= 12, e);
    t.eq(`${label}: "Connect" enabled`, v.detail?.buttons.find((x) => x.text === "Connect")?.disabled, false);
    t.check(`${label}: view is client only`, st(v).includes("Google client: my-kbot-123") && !isWaiting(v) && hasBtn(v, "Change…"), st(v));
  };
  // Row 1: timeout (own app with KBOT_E2E_CONNECT_TIMEOUT_MS=2000).
  const a = await open({ KBOT_E2E_CONNECT_TIMEOUT_MS: "2000" });
  try {
    await importAndOpen(a);
    const s0 = Date.now();
    const { url } = await startSignIn(a, "Connect");
    const v = await waitView(a.b, (x) => (x.errors ?? []).length > 0, 8_000);
    t.check("timeout: error shows after > 2 s", Date.now() - s0 >= 2_000, Date.now() - s0);
    checkErr("timeout", v, E_TIMEOUT);
    // Connect works again.
    const again = await startSignIn(a, "Connect");
    t.check("timeout: Connect again → error gone, waiting shown", isWaiting(again.v) && (again.v.errors ?? []).length === 0, st(again.v));
    await click(a.b, btn("Cancel"));
    await waitView(a.b, (x) => !isWaiting(x));
  } finally {
    await a.close();
  }
  // Rows 2–3: mismatch and denied on one app.
  const b = await open();
  try {
    await importAndOpen(b);
    for (const [name, text] of [
      ["mismatch", E_MISMATCH],
      ["denied", E_DENIED],
    ] as const) {
      const { url } = await startSignIn(b, "Connect");
      t.check(`${name}: a sign-in URL was opened`, !!url, url);
      const u = new URL(url ?? "about:blank");
      const redirect = u.searchParams.get("redirect_uri") ?? "";
      const state = u.searchParams.get("state") ?? "";
      const target = new URL(redirect);
      // Never the real state together with a code (plan C1).
      if (name === "mismatch") {
        target.searchParams.set("code", "x");
        target.searchParams.set("state", "wrong");
      } else {
        target.searchParams.set("error", "access_denied");
        target.searchParams.set("state", state);
      }
      assert.ok(!(target.searchParams.get("code") && target.searchParams.get("state") === state), "safety: never real state + code");
      let answered: number | string;
      try {
        answered = (await fetch(target, { signal: AbortSignal.timeout(5_000) })).status;
      } catch (e) {
        answered = String(e);
      }
      t.eq(`${name}: the local sign-in address answered`, answered, 200);
      const v = await waitView(b.b, (x) => (x.errors ?? []).length > 0);
      checkErr(name, v, text);
    }
    const again = await startSignIn(b, "Connect");
    t.check("Connect again → error gone, waiting shown", isWaiting(again.v) && (again.v.errors ?? []).length === 0, st(again.v));
    await click(b.b, btn("Cancel"));
    const c = await waitView(b.b, (x) => !isWaiting(x));
    t.eq("cleanup Cancel: no error", c.errors, []);
    t.eq("no console errors", c.console, []);
  } finally {
    await b.close();
  }
  t.done();
});

test("TC-15 Sign-in ended from outside shows Connection cancelled", async () => {
  const t = new TC();
  const app = await open();
  try {
    await importAndOpen(app);
    const { v: w } = await startSignIn(app, "Connect");
    t.check("Given: waiting", isWaiting(w), st(w));
    const r = await call(app.b, "import_google_client", { json: fx("desktop-other.json") });
    t.check("outside import_google_client succeeded", "ok" in r, r);
    const v = await waitView(app.b, (x) => !isWaiting(x) && (x.errors ?? []).length > 0 && st(x).includes("other-proj-456"));
    const e = v.errors?.[0];
    t.check("waiting state ended", !isWaiting(v), st(v));
    t.eq('"Connection cancelled" shows', v.errors?.map((x) => x.text), [E_CANCELLED]);
    t.check('red, under "Connect"', !!e?.red && e?.under === "Connect" && (e?.gap ?? 99) <= 12, e);
    t.check('view shows "Google client: other-proj-456" without reopening Settings', st(v).includes("Google client: other-proj-456"), st(v));
    t.eq("no console errors", v.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-17 Leaving the view, switching tab or closing Settings while waiting keeps the sign-in", async () => {
  const t = new TC();
  const app = await open();
  try {
    await importAndOpen(app);
    const { url } = await startSignIn(app, "Connect");
    const n = urls(app.dataDir).length;
    await back(app.b);
    await click(app.b, tab("General"));
    await click(app.b, tab("Connectors"));
    await openGmail(app.b);
    let v = await view(app.b);
    t.check('after back + General + Connectors + Gmail: "Finish in your browser…" with "Cancel"', isWaiting(v) && hasBtn(v, "Cancel"), st(v));
    await closeSettings(app.b);
    await openConnectors(app.b);
    await openGmail(app.b);
    v = await view(app.b);
    t.check('after closing + reopening Settings: still "Finish in your browser…" with "Cancel"', isWaiting(v) && hasBtn(v, "Cancel"), st(v));
    t.eq("no new sign-in URL was opened while away (same sign-in)", urls(app.dataDir).length, n);
    await click(app.b, btn("Cancel"));
    await waitView(app.b, (x) => !isWaiting(x));
    await app.b.pause(500);
    v = await view(app.b);
    t.check('"Connect" shown again', hasBtn(v, "Connect"), st(v));
    t.eq("no error text", v.errors, []);
    t.eq("no console errors", v.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-19 Open screen updates when the client is removed from outside", async () => {
  const t = new TC();
  const app = await open();
  try {
    await importAndOpen(app);
    const r = await call(app.b, "remove_google_client");
    t.check("outside remove_google_client succeeded", "ok" in r, r);
    const v = await waitView(app.b, (x) => st(x).includes(SETUP));
    t.check('without reopening: setup text + "Import client JSON…"', st(v).includes(SETUP) && hasBtn(v, "Import client JSON…"), st(v));
    await back(app.b);
    const l = await view(app.b);
    t.eq('Gmail row "Not set up" under Available', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Available", status: "Not set up" });
    t.eq("no console errors", l.console, []);
  } finally {
    await app.close();
  }
  t.done();
});

test("TC-20 Sign-in expired — list and detail display (seeded)", async () => {
  const t = new TC();
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    const l = await view(s.b);
    t.eq('list: "Active" with Gmail "Sign-in expired"; no "Available"', { sections: sectionLabels(l), header: l.sections?.[0]?.header, status: rowOf(l)?.status, state: rowOf(l)?.state }, {
      sections: ["Active"],
      header: "Active",
      status: "Sign-in expired",
      state: "reconnect",
    });
    await openGmail(s.b);
    const v = await view(s.b);
    t.check('detail: "Sign-in expired" and "Was connected as test@example.com"', st(v).includes("Sign-in expired") && st(v).includes("Was connected as test@example.com"), st(v));
    t.check("hint text exact", st(v).includes(HINT), st(v));
    const link = (await s.b.execute(() => {
      const status = document.querySelector('[data-testid="gmail-status"]');
      const b = [...(status?.querySelectorAll("button") ?? [])].find((x) => x.textContent?.trim() === "See the README.");
      return b ? { tag: b.tagName, underline: getComputedStyle(b).textDecorationLine, inHint: b.parentElement?.textContent?.replace(/\s+/g, " ").trim() } : null;
    })) as { tag: string; underline: string; inHint: string } | null;
    t.check('"See the README." is a link inside the hint', !!link && link.underline.includes("underline") && link.inHint === HINT, link);
    t.check('"Google client: my-kbot-123" with "Change…"', st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Change…"), st(v));
    t.check('buttons "Reconnect" and "Disconnect"', hasBtn(v, "Reconnect") && hasBtn(v, "Disconnect"), btnTexts(v));
    t.eq('"Overview" tab with heading', [v.detail?.gmailTabs?.[0]?.text, v.detail?.overview?.[0]], ["Overview", "What Kbot can do with Gmail"]);
    t.eq("no error text", v.errors, []);
    t.eq("no console errors", v.console, []);
  } finally {
    await s.close();
  }
  t.done();
});

test("TC-21 See the README. opens the publish README address outside Kbot (seeded)", async () => {
  const t = new TC();
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    await openGmail(s.b);
    const before = urls(s.dataDir);
    await click(s.b, btn("See the README."));
    const after = await waitUrls(s.dataDir, before.length + 1);
    t.eq("last line of opened-urls.txt", after[after.length - 1], "https://github.com/didicook/Kbot#publish-your-app");
    t.eq("exactly one new line", after.length - before.length, 1);
    await s.b.pause(300);
    const v = await view(s.b);
    t.check("Kbot stays on the same view", v.settingsOpen && st(v).includes("Sign-in expired") && hasBtn(v, "Reconnect"), st(v));
    t.eq("no error text", v.errors, []);
    t.eq("no console errors", v.console, []);
  } finally {
    await s.close();
  }
  t.done();
});

test("TC-22 Reconnect starts the sign-in; Cancel returns to sign-in expired with no error (seeded)", async () => {
  const t = new TC();
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    await openGmail(s.b);
    const { v, url, before, after } = await startSignIn(s, "Reconnect");
    t.check('"Finish in your browser…" with "Cancel"', isWaiting(v), st(v));
    t.eq("Reconnect/Change…/Disconnect hidden (only Cancel)", btnTexts(v), ["Cancel"]);
    t.check("new accounts.google.com line", after === before + 1 && !!url && new URL(url).host === "accounts.google.com", url);
    await click(s.b, btn("Cancel"));
    await waitView(s.b, (x) => !isWaiting(x));
    await s.b.pause(500);
    const c = await view(s.b);
    t.check('"Sign-in expired", hint and "Reconnect" again', st(c).includes("Sign-in expired") && st(c).includes(HINT) && hasBtn(c, "Reconnect"), st(c));
    t.eq("no error text", c.errors, []);
    t.eq("no console errors", c.console, []);
  } finally {
    await s.close();
  }
  t.done();
});

test("TC-23 Disconnect — confirm dialog, Cancel changes nothing, confirm → client only (seeded)", async () => {
  const t = new TC();
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    await openGmail(s.b);
    await click(s.b, btn("Disconnect"));
    let v = await waitView(s.b, (x) => !!x.confirm);
    t.eq("dialog title / message / buttons", v.confirm, { title: "Disconnect Gmail?", message: DISC_MSG, buttons: ["Cancel", "Disconnect"] });
    t.check("dialog is over Settings (Settings still open)", v.settingsOpen);
    await click(s.b, dlgBtn("Cancel"));
    v = await waitView(s.b, (x) => !x.confirm);
    t.check('Cancel: dialog closed, still "Sign-in expired" with "Reconnect"', !v.confirm && st(v).includes("Sign-in expired") && hasBtn(v, "Reconnect"), st(v));
    await click(s.b, btn("Disconnect"));
    await waitView(s.b, (x) => !!x.confirm);
    await click(s.b, dlgBtn("Disconnect"));
    v = await waitView(s.b, (x) => !x.confirm && st(x).includes("Connect") && !st(x).includes("Sign-in expired"));
    t.check("dialog closed", !v.confirm);
    t.check('"Google client: my-kbot-123", "Change…", "Connect"', st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Change…") && hasBtn(v, "Connect") && !hasBtn(v, "Reconnect"), st(v));
    t.eq("no error text", v.errors, []);
    await back(s.b);
    const l = await view(s.b);
    t.eq('list: Available, "Not connected"; no Active', { sections: sectionLabels(l), status: rowOf(l)?.status }, { sections: ["Available"], status: "Not connected" });
    const kc = keychain(s.dataDir);
    t.check("same client kept in keychain.json", !!kc?.["gmail:client"]?.includes(SECRET), kc && Object.keys(kc));
    t.eq("no console errors", l.console, []);
  } finally {
    await s.close();
  }
  t.done();
});

test("TC-25 Change… from sign-in expired — confirm, Cancel, invalid file, valid file (seeded)", async () => {
  const t = new TC();
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    await openGmail(s.b);
    s.setPick(null);
    await click(s.b, btn("Change…"));
    let v = await waitView(s.b, (x) => !!x.confirm);
    t.eq("dialog title / message / buttons", v.confirm, { title: "Change Google client?", message: CHANGE_MSG, buttons: ["Cancel", "Continue"] });
    await click(s.b, dlgBtn("Cancel"));
    v = await waitView(s.b, (x) => !x.confirm);
    t.check('Cancel: dialog closed, still "Sign-in expired" + "Google client: my-kbot-123"', !v.confirm && st(v).includes("Sign-in expired") && st(v).includes("Google client: my-kbot-123"), st(v));
    // Invalid file.
    s.setPick("web.json");
    await click(s.b, btn("Change…"));
    await waitView(s.b, (x) => !!x.confirm);
    await click(s.b, dlgBtn("Continue"));
    v = await waitView(s.b, (x) => !x.confirm && (x.errors ?? []).length > 0);
    const e = v.errors?.[0];
    t.check("dialog closed", !v.confirm);
    t.eq("Web-client text", v.errors?.map((x) => x.text), [E_WEB]);
    t.check('red, right under "Change…", not in the dialog', !!e?.red && e?.under === "Change…" && (e?.gap ?? 99) <= 12 && !e?.inDialog, e);
    t.eq('"Change…" enabled', v.detail?.buttons.find((x) => x.text === "Change…")?.disabled, false);
    t.check('still "Sign-in expired", "Google client: my-kbot-123", "Reconnect"', st(v).includes("Sign-in expired") && st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Reconnect"), st(v));
    await back(s.b);
    let l = await view(s.b);
    t.eq('list: still Active / "Sign-in expired"', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Active", status: "Sign-in expired" });
    // Valid file.
    s.setPick("desktop-other.json");
    await openGmail(s.b);
    await click(s.b, btn("Change…"));
    await waitView(s.b, (x) => !!x.confirm);
    await click(s.b, dlgBtn("Continue"));
    v = await waitView(s.b, (x) => !x.confirm && st(x).includes("other-proj-456"));
    t.eq("error line gone", v.errors, []);
    t.check('"Google client: other-proj-456", "Change…", "Connect"; no "Sign-in expired"', st(v).includes("Google client: other-proj-456") && hasBtn(v, "Change…") && hasBtn(v, "Connect") && !st(v).includes("Sign-in expired"), st(v));
    await back(s.b);
    l = await view(s.b);
    t.eq('list: Available / "Not connected"', { sections: sectionLabels(l), status: rowOf(l)?.status }, { sections: ["Available"], status: "Not connected" });
    t.eq("no console errors", l.console, []);
  } finally {
    await s.close();
  }
  t.done();
});

test("TC-28 Escape on a confirm dialog closes only the dialog (seeded)", async () => {
  const t = new TC();
  const s = await seeded(t);
  try {
    await openConnectors(s.b);
    await openGmail(s.b);
    for (const [label, title] of [
      ["Disconnect", "Disconnect Gmail?"],
      ["Change…", "Change Google client?"],
    ] as const) {
      await click(s.b, btn(label));
      const d = await waitView(s.b, (x) => !!x.confirm);
      t.eq(`${label}: dialog open`, d.confirm?.title, title);
      await s.b.keys("Escape");
      const v = await waitView(s.b, (x) => !x.confirm);
      t.check(`${label}: dialog closed`, !v.confirm);
      t.check(`${label}: Settings still open on the Gmail detail view`, v.settingsOpen && !!v.detail && v.title?.tag === "BUTTON");
      t.check(`${label}: state unchanged ("Sign-in expired")`, st(v).includes("Sign-in expired") && hasBtn(v, "Reconnect"), st(v));
    }
    const kc = keychain(s.dataDir);
    t.check("client unchanged in keychain.json", !!kc?.["gmail:client"]?.includes(SECRET));
    t.eq("no console errors", (await view(s.b)).console, []);
  } finally {
    await s.close();
  }
  t.done();
});

// =====================================================================================
// E2E-003: against the fake Google (`fake-google.ts`). The e2e build GETs the
// sign-in URL itself, so Connect finishes with no browser; the page it ended
// on is saved to `<dataDir>/signin-page.html` (removed when a sign-in starts).

const SUCCESS_PAGE = "Kbot is connected. You can close this tab.";
const E_NO_SCOPE = "Kbot needs permission to read your email. Connect again and tick it.";
const E_API_OFF = "Turn on the Gmail API in your Google Cloud project.";
const E_INVALID_CLIENT = "Google doesn't recognize this client. Import the JSON again.";
const E_OFFLINE = "Couldn't reach Google. Check your connection and try again.";
const RECONNECT = "Google no longer accepts Kbot's sign-in. Connect Gmail again in Kbot Settings › Connectors.";
/** The error page's text for a connect error (Kbot's `error_text`). */
const errorPage = (message: string) => `Couldn't connect: ${message.replace(/\.$/, "")}. Go back to Kbot to try again.`;

const PAGE = "signin-page.html";
/** The text of the page the e2e "browser" ended on (tags stripped), or null if there is none. */
function signinPage(dir: string): string | null {
  const f = join(dir, PAGE);
  if (!existsSync(f)) return null;
  return readFileSync(f, "utf8")
    .replace(/<title>[^<]*<\/title>/, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
/** Waits for the sign-in page to exist (it is removed when a sign-in starts). */
async function waitPage(dir: string, timeout = 10_000): Promise<string | null> {
  const end = Date.now() + timeout;
  while (!existsSync(join(dir, PAGE)) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return signinPage(dir);
}

/** The real macOS keychain entries Kbot would use (read-only `security` lookups; no secret is printed). */
function realKeychain(): Record<string, { code: number | null; out: string }> | null {
  if (process.platform !== "darwin") return null;
  const read = (account: string) => {
    const r = spawnSync("security", ["find-generic-password", "-s", "com.keytechx.kbot", "-a", account], { encoding: "utf8" });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return { "gmail:client": read("gmail:client"), "gmail:token": read("gmail:token") };
}

async function shot(b: Browser, name: string) {
  const dir = process.env.KBOT_E2E_FACTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await b.saveScreenshot(join(dir, `${name}.png`)).catch(() => {});
}

const keys = (dir: string) => Object.keys(keychain(dir) ?? {}).sort();
const connectedAs = (v: View, account: string) => st(v).includes(`✓ Connected as ${account}`);

/** Runs `body` with a fresh fake Google and an app launched against it. */
async function withFake(body: (fake: FakeGoogle, app: App) => Promise<void>, env: Record<string, string> = {}) {
  const fake = await startFakeGoogle();
  try {
    const app = await open({ ...fake.env(), ...env });
    try {
      await body(fake, app);
    } finally {
      await app.close();
    }
  } finally {
    await fake.close();
  }
}

/** Imports google-client.json on the Gmail view, clicks Connect and waits for "✓ Connected as …". */
async function connectInUi(app: App, account = "test@example.com", label: "Connect" | "Reconnect" = "Connect") {
  await click(app.b, btn(label));
  return waitView(app.b, (x) => connectedAs(x, account), 15_000);
}

/** Connected (google-client.json, fake default), then a refused refresh: "Sign-in expired", live. */
async function toExpired(t: TC, fake: FakeGoogle, app: App) {
  fake.set({ accessExpiresIn: 0 });
  await importAndOpen(app, "google-client.json");
  const c = await connectInUi(app);
  t.check('setup: "✓ Connected as test@example.com"', connectedAs(c, "test@example.com"), st(c));
  t.eq("setup: keychain.json holds gmail:client and gmail:token", keys(app.dataDir), ["gmail:client", "gmail:token"]);
  fake.set({ refresh: "invalid_grant" });
  const before = fake.count("/token", "refresh_token");
  const r = await call(app.b, "e2e_gmail_access_token");
  const v = await waitView(app.b, (x) => st(x).includes("Sign-in expired"));
  return { r, v, refreshes: fake.count("/token", "refresh_token") - before };
}

test("E2E-003 TC-1 Import the fixture client and connect against the fake (AC-1; TASK-019 TC-40)", async () => {
  const t = new TC("E2E-003-TC-1");
  const real = realKeychain();
  await withFake(async (fake, app) => {
    await importAndOpen(app, "google-client.json");
    const v = await connectInUi(app);
    await shot(app.b, "E2E-003-TC-1-detail");
    t.check('detail shows "✓ Connected as test@example.com"', connectedAs(v, "test@example.com"), st(v));
    t.check('a "Disconnect" button', hasBtn(v, "Disconnect"), btnTexts(v));
    await back(app.b);
    const l = await view(app.b);
    await shot(app.b, "E2E-003-TC-1-list");
    t.eq('list: Gmail under Active, "Connected"; no "Available" header', { sections: sectionLabels(l), status: rowOf(l)?.status, state: rowOf(l)?.state }, {
      sections: ["Active"],
      status: "Connected",
      state: "connected",
    });
    t.check('no "Available" text in the list', !(l.panelText ?? "").includes("Available"), l.panelText);
    t.eq("keychain.json holds gmail:client and gmail:token", keys(app.dataDir), ["gmail:client", "gmail:token"]);
    const u = urls(app.dataDir);
    t.check(`last line of opened-urls.txt starts with "${fake.url}/o/oauth2/auth?"`, !!u.at(-1)?.startsWith(`${fake.url}/o/oauth2/auth?`), u.at(-1));
    t.eq(`${PAGE} reads the success text`, await waitPage(app.dataDir), SUCCESS_PAGE);
    t.eq("the fake got one sign-in, one code exchange and one profile read", {
      auth: fake.count("/o/oauth2/auth"),
      exchange: fake.count("/token", "authorization_code"),
      profile: fake.count("/gmail/v1/users/me/profile"),
      total: fake.requests.length,
    }, { auth: 1, exchange: 1, profile: 1, total: 3 });
    t.eq("no console errors", l.console, []);
  });
  if (real) t.eq("the real keychain entries read the same as before launch", realKeychain(), real);
  t.done();
});

test("E2E-003 TC-2 A refused refresh turns the open screen to Sign-in expired (AC-2; TASK-019 TC-44)", async () => {
  const t = new TC("E2E-003-TC-2");
  await withFake(async (fake, app) => {
    const { r, v, refreshes } = await toExpired(t, fake, app);
    await shot(app.b, "E2E-003-TC-2-detail");
    t.eq("e2e_gmail_access_token rejects with the reconnect text", r, { err: RECONNECT });
    t.check('without reopening Settings: "Sign-in expired" and "Was connected as test@example.com"', st(v).includes("Sign-in expired") && st(v).includes("Was connected as test@example.com"), st(v));
    t.check("the publish hint", st(v).includes(HINT), st(v));
    t.check('a "Reconnect" button', hasBtn(v, "Reconnect"), btnTexts(v));
    await back(app.b);
    const l = await view(app.b);
    await shot(app.b, "E2E-003-TC-2-list");
    t.eq('list row "Sign-in expired" (under Active)', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Active", status: "Sign-in expired" });
    t.eq("keychain.json keeps gmail:client, no gmail:token", keys(app.dataDir), ["gmail:client"]);
    t.eq("the fake got exactly one refresh_token request for the call", refreshes, 1);
    t.eq("no console errors", l.console, []);
  });
  t.done();
});

test("E2E-003 TC-3 Each failure switch shows its exact message; Connect works after reset (AC-4)", async () => {
  const t = new TC("E2E-003-TC-3");
  await withFake(async (fake, app) => {
    await importAndOpen(app, "google-client.json");
    const rows = [
      ["consent deny", { consent: "deny" }, E_DENIED],
      ["scope none", { scope: "none" }, E_NO_SCOPE],
      ["gmail disabled", { gmail: "disabled" }, E_API_OFF],
      ["gmail 429", { gmail: "429" }, "Google returned an error: RESOURCE_EXHAUSTED"],
    ] as const;
    for (const [name, sw, text] of rows) {
      fake.reset();
      fake.set(sw);
      await click(app.b, btn("Connect"));
      const v = await waitView(app.b, (x) => (x.errors ?? []).length > 0 && !isWaiting(x), 15_000);
      await shot(app.b, `E2E-003-TC-3-${name.replace(" ", "-")}`);
      const e = v.errors?.[0];
      t.eq(`${name}: exact text`, v.errors?.map((x) => x.text), [text]);
      t.check(`${name}: red, right under "Connect"`, !!e?.red && e?.under === "Connect" && (e?.gap ?? 99) <= 12, e);
      const page = await waitPage(app.dataDir);
      t.check(`${name}: ${PAGE} starts with "Couldn't connect:" (not the success text)`, !!page?.startsWith("Couldn't connect:") && page !== SUCCESS_PAGE, page);
      t.eq(`${name}: ${PAGE} is the error page for that text`, page, errorPage(text));
      t.eq(`${name}: nothing saved (keychain.json has gmail:client only)`, keys(app.dataDir), ["gmail:client"]);
      t.check(`${name}: still "Google client: my-kbot-123" with "Connect"`, st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Connect"), st(v));
    }
    fake.reset();
    const ok = await connectInUi(app);
    t.check('after fake.reset(): Connect → "✓ Connected as test@example.com"', connectedAs(ok, "test@example.com"), st(ok));
    t.eq("after reset: error line gone", ok.errors, []);
    t.eq("no console errors", ok.console, []);
  });
  t.done();
});

test("E2E-003 TC-4 Without the override variables Connect still goes to accounts.google.com (AC-5, R3)", async () => {
  const t = new TC("E2E-003-TC-4");
  const app = await open();
  try {
    await importAndOpen(app);
    const { url } = await startSignIn(app, "Connect");
    t.check('the sign-in line starts with "https://accounts.google.com/"', !!url?.startsWith("https://accounts.google.com/"), url);
    await click(app.b, btn("Cancel"));
    await waitView(app.b, (x) => !isWaiting(x));
    await app.b.pause(1_000);
    const v = await view(app.b);
    t.check('"Connect" shown again, no error', hasBtn(v, "Connect") && (v.errors ?? []).length === 0, v.errors);
    t.eq(`${PAGE} was never created`, existsSync(join(app.dataDir, PAGE)), false);
  } finally {
    await app.close();
  }
  t.done();
});

test("E2E-003 TC-5 An override that is not loopback http is ignored (R2)", async () => {
  const t = new TC("E2E-003-TC-5");
  await withFake(
    async (fake, app) => {
      await importAndOpen(app, "google-client.json");
      const { url } = await startSignIn(app, "Connect");
      t.check('the sign-in line starts with "https://accounts.google.com/" (not example.invalid)', !!url?.startsWith("https://accounts.google.com/"), url);
      await click(app.b, btn("Cancel"));
      await waitView(app.b, (x) => !isWaiting(x));
      await app.b.pause(1_000);
      const v = await view(app.b);
      t.eq(`${PAGE} was not created`, existsSync(join(app.dataDir, PAGE)), false);
      t.eq("the fake received no request", fake.requests.length, 0);
      t.check('"Connect" shown again with no error', hasBtn(v, "Connect") && (v.errors ?? []).length === 0, { status: st(v), errors: v.errors });
    },
    { KBOT_GOOGLE_AUTH_URL: "http://example.invalid" },
  );
  t.done();
});

test("TC-41 Disconnect from connected (fake Google)", async () => {
  const t = new TC("T019-TC-41");
  await withFake(async (fake, app) => {
    await importAndOpen(app, "google-client.json");
    const c = await connectInUi(app);
    t.check('setup: "✓ Connected as test@example.com"', connectedAs(c, "test@example.com"), st(c));
    await click(app.b, btn("Disconnect"));
    let v = await waitView(app.b, (x) => !!x.confirm);
    t.eq("dialog title / message / buttons", v.confirm, { title: "Disconnect Gmail?", message: DISC_MSG, buttons: ["Cancel", "Disconnect"] });
    await click(app.b, dlgBtn("Cancel"));
    v = await waitView(app.b, (x) => !x.confirm);
    t.check('Cancel changes nothing: still "✓ Connected as test@example.com"', connectedAs(v, "test@example.com") && hasBtn(v, "Disconnect"), st(v));
    t.eq("Cancel: no revoke", fake.count("/revoke"), 0);
    t.eq("Cancel: gmail:token kept", keys(app.dataDir), ["gmail:client", "gmail:token"]);
    await click(app.b, btn("Disconnect"));
    await waitView(app.b, (x) => !!x.confirm);
    await click(app.b, dlgBtn("Disconnect"));
    v = await waitView(app.b, (x) => !x.confirm && hasBtn(x, "Connect"));
    await shot(app.b, "T019-TC-41-detail");
    t.check('"Google client: my-kbot-123" and "Connect"', st(v).includes("Google client: my-kbot-123") && hasBtn(v, "Connect") && !st(v).includes("Connected as"), st(v));
    t.eq("no error text", v.errors, []);
    await back(app.b);
    const l = await view(app.b);
    t.eq('list: Available, "Not connected"', { sections: sectionLabels(l), status: rowOf(l)?.status }, { sections: ["Available"], status: "Not connected" });
    t.eq("the fake got one revoke", fake.count("/revoke"), 1);
    t.eq("keychain.json keeps gmail:client, no gmail:token", keys(app.dataDir), ["gmail:client"]);
    t.eq("no console errors", l.console, []);
  });
  t.done();
});

test("TC-42 Change… from connected (fake Google)", async () => {
  const t = new TC("T019-TC-42");
  await withFake(async (fake, app) => {
    await importAndOpen(app, "google-client.json");
    const c = await connectInUi(app);
    t.check('setup: "✓ Connected as test@example.com"', connectedAs(c, "test@example.com"), st(c));
    app.setPick("google-client-other.json");
    await click(app.b, btn("Change…"));
    let v = await waitView(app.b, (x) => !!x.confirm);
    t.eq("dialog title / message / buttons", v.confirm, { title: "Change Google client?", message: CHANGE_MSG, buttons: ["Cancel", "Continue"] });
    await click(app.b, dlgBtn("Continue"));
    v = await waitView(app.b, (x) => !x.confirm && st(x).includes("other-proj-456"));
    await shot(app.b, "T019-TC-42-detail");
    t.check('"Google client: other-proj-456" and "Connect"', st(v).includes("Google client: other-proj-456") && hasBtn(v, "Connect") && !st(v).includes("Connected as"), st(v));
    t.eq("no error text", v.errors, []);
    await back(app.b);
    const l = await view(app.b);
    t.eq('list: Available, "Not connected"', { sections: sectionLabels(l), status: rowOf(l)?.status }, { sections: ["Available"], status: "Not connected" });
    t.eq("the fake got one revoke", fake.count("/revoke"), 1);
    t.eq("keychain.json: gmail:client only", keys(app.dataDir), ["gmail:client"]);
    t.check("gmail:client is the other client", !!keychain(app.dataDir)?.["gmail:client"]?.includes("SECRET-B-e2e"));
    t.eq("no console errors", l.console, []);
  });
  t.done();
});

test("TC-43 Reconnect completes (fake Google)", async () => {
  const t = new TC("T019-TC-43");
  await withFake(async (fake, app) => {
    const { v: expired } = await toExpired(t, fake, app);
    t.check('setup: "Sign-in expired" live', st(expired).includes("Sign-in expired") && hasBtn(expired, "Reconnect"), st(expired));
    fake.reset();
    const v = await connectInUi(app, "test@example.com", "Reconnect");
    await shot(app.b, "T019-TC-43-detail");
    t.check('"✓ Connected as test@example.com"', connectedAs(v, "test@example.com"), st(v));
    t.eq("no error text", v.errors, []);
    await back(app.b);
    const l = await view(app.b);
    t.eq('list row "Connected"', { section: rowOf(l)?.section, status: rowOf(l)?.status }, { section: "Active", status: "Connected" });
    t.eq("gmail:token back in keychain.json", keys(app.dataDir), ["gmail:client", "gmail:token"]);
    t.eq(`${PAGE} reads the success text`, await waitPage(app.dataDir), SUCCESS_PAGE);
    t.eq("no console errors", l.console, []);
  });
  t.done();
});

test("TC-45 Connect errors needing Google's answers (fake Google)", async () => {
  const t = new TC("T019-TC-45");
  await withFake(async (fake, app) => {
    await importAndOpen(app, "google-client.json");
    const rows = [
      ["Gmail scope unticked", { scope: "none" }, E_NO_SCOPE],
      ["client rejected", { exchange: "invalid_client" }, E_INVALID_CLIENT],
      ["Gmail API off", { gmail: "disabled" }, E_API_OFF],
      ["offline", { exchange: "drop" }, E_OFFLINE],
    ] as const;
    for (const [name, sw, text] of rows) {
      fake.reset();
      fake.set(sw);
      await click(app.b, btn("Connect"));
      const v = await waitView(app.b, (x) => (x.errors ?? []).length > 0 && !isWaiting(x), 15_000);
      const e = v.errors?.[0];
      t.eq(`${name}: exact text`, v.errors?.map((x) => x.text), [text]);
      t.check(`${name}: red, right under "Connect"`, !!e?.red && e?.under === "Connect" && (e?.gap ?? 99) <= 12, e);
      t.eq(`${name}: "Connect" enabled`, v.detail?.buttons.find((x) => x.text === "Connect")?.disabled, false);
      t.eq(`${name}: nothing saved`, keys(app.dataDir), ["gmail:client"]);
    }
    fake.reset();
    const ok = await connectInUi(app);
    t.check('Connect works again → "✓ Connected as test@example.com"', connectedAs(ok, "test@example.com"), st(ok));
    t.eq("no console errors", ok.console, []);
  });
  t.done();
});

test("TC-46 Sign-in finishes while the user is elsewhere (fake Google)", async () => {
  const t = new TC("T019-TC-46");
  await withFake(async (fake, app) => {
    await importAndOpen(app, "google-client.json");
    const h = fake.hold();
    await click(app.b, btn("Connect"));
    await h.reached;
    const w = await view(app.b);
    t.check('waiting: "Finish in your browser…"', isWaiting(w), st(w));
    await back(app.b);
    await click(app.b, tab("General"));
    h.release();
    t.eq(`${PAGE} reads the success text (sign-in done while on General)`, await waitPage(app.dataDir), SUCCESS_PAGE);
    await click(app.b, tab("Connectors"));
    const l = await waitView(app.b, (x) => rowOf(x)?.status === "Connected");
    await shot(app.b, "T019-TC-46-list");
    t.eq('back on Connectors: Gmail under Active, "Connected"', { sections: sectionLabels(l), status: rowOf(l)?.status }, { sections: ["Active"], status: "Connected" });
    await openGmail(app.b);
    const v = await view(app.b);
    t.check('detail "✓ Connected as test@example.com"', connectedAs(v, "test@example.com"), st(v));
    t.eq("no console errors", v.console, []);
  });
  t.done();
});
