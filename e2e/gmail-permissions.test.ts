// Per-tool permissions for Gmail (TASK-024), end to end: the cases of
// `.pipeline/TASK-024/e2e-cases.md` against the e2e build, the fake Google
// (`fake-google.ts`) and the fake CLIs, which act as real MCP clients of
// Kbot's Gmail tools server: a chat message `gmail: <query>` makes
// fake-claude / fake-codex search, then `gmail_get_thread` the first thread,
// and reply `Gmail answer: <subject>`, or `Gmail error: <text>` on a tool
// error. A tool set to Needs approval holds the fake CLI's `tools/call` until
// the card in the chat is answered, as with a real CLI.
//
// P1: E-1 (Permissions tab, persistence over closing Settings and a
// restart), E-2 (Approve), E-3 (Deny), E-4 (Blocked), E-5 (Stop while
// pending), E-6 (Codex), E-15 (the CLI hangs up while a card waits, fix r1:
// Not answered in time, a late Approve reads nothing). P2: E-8 (search card),
// E-9 (Run now on a job).
// Covered elsewhere: E-7 (no tab without a client) = connectors-settings
// TC-04; E-11 (Always allow unchanged) and R-1 = gmail-cli-mcp,
// gmail-mcp, permissions and connectors-settings as they are. Unit only:
// E-12, E-13 (the 4-minute wait), E-14.
//
// "The tool didn't run" is read from the fake Google's request log: a
// `GET /threads/{id}` with `format=metadata` is the card's subject lookup
// (allowed before an answer), one with `format=full` and no `fields` is the
// full read of `gmail_get_thread`; the search's per-thread reads carry
// `fields`.
//
// One connected app holds E-2..E-9 (a new bot per case, so each chat has one
// card); E-1 gets its own app, launched twice on one data dir, after it
// closed (the WebDriver port is shared). With `KBOT_E2E_FACTS=<dir>` each
// case writes its checks and screenshots there.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { type Browser, FAKE_CODEX, launch, send, sidebarRow } from "./app.ts";
import { type FakeGoogle, type FakeRequest, GOOGLE_CLIENT, startFakeGoogle } from "./fake-google.ts";
import { McpClient, toolCall } from "./mcp-client.ts";

const CLIENT = readFileSync(GOOGLE_CLIENT, "utf8");

// ---- contract texts (plan A2, A3, A4) ----
const INTRO = "Choose what bots can do with Gmail.";
const FOOTER = "Applies when a bot uses Gmail in chat or a job. Emails you add to a job in its settings are always included.";
const ROWS = [
  { tool: "gmail_search_threads", name: "Search threads", description: "Find emails with a Gmail search. Sees subjects, senders and a short preview." },
  { tool: "gmail_get_thread", name: "Get thread", description: "Read every email in a conversation." },
  { tool: "gmail_get_message", name: "Get message", description: "Read one email." },
  { tool: "gmail_list_labels", name: "List labels", description: "See the names of your Gmail labels." },
];
const OPTIONS = ["Always allow", "Needs approval", "Blocked"];
const BLOCKED = "The user blocked this Gmail tool.";
const DENIED = "The user denied this.";
const RUN_ENDED_CARD = "Not answered in time: the run ended.";
// ---- the fake CLIs ----
const SENDER = "news@example.org";
const QUERY = `from:${SENDER}`;
/** The newest fixture thread (t2), which the fake search lists first. */
const THREAD = "t2";
const SUBJECT = "Weekly digest";
const ASK = `gmail: ${QUERY}`;
const ANSWER = `Gmail answer: ${SUBJECT}`;

type Perm = "allow" | "ask" | "block";

/** One case's checks: each is recorded; `done()` fails with every failed one (and files them under `KBOT_E2E_FACTS`). */
class TC {
  checks: { step: string; ok: boolean; detail?: unknown }[] = [];
  outputs: Record<string, unknown> = {};
  name: string;
  constructor(name: string) {
    this.name = name;
  }
  check(step: string, ok: boolean, detail?: unknown) {
    this.checks.push({ step, ok, detail });
  }
  eq(step: string, got: unknown, want: unknown) {
    this.check(step, isDeepStrictEqual(got, want), { got, want });
  }
  keep(key: string, value: unknown) {
    this.outputs[key] = value;
  }
  /** A screenshot under `KBOT_E2E_FACTS` (Step 5 evidence); nothing otherwise. */
  async shot(b: Browser, label: string) {
    const facts = process.env.KBOT_E2E_FACTS;
    if (!facts) return;
    mkdirSync(facts, { recursive: true });
    await b.saveScreenshot(join(facts, `${this.name}-${label}.png`));
  }
  done() {
    const facts = process.env.KBOT_E2E_FACTS;
    if (facts) {
      mkdirSync(facts, { recursive: true });
      writeFileSync(join(facts, `${this.name}.json`), JSON.stringify({ checks: this.checks, outputs: this.outputs }, null, 2));
    }
    const failed = this.checks.filter((c) => !c.ok);
    assert.equal(failed.length, 0, failed.map((f) => `${f.step}: ${JSON.stringify(f.detail)}`).join("\n"));
  }
}

type W = { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: object) => Promise<unknown> } };

/** Awaited invoke: `{ ok }` (null for no value) or `{ err }` with the rejection text. */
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

/** Like `call`, but throws on a rejection. */
async function invoke<T>(b: Browser, cmd: string, args: object = {}): Promise<T> {
  const r = await call(b, cmd, args);
  if (r.err !== undefined) throw new Error(`${cmd}: ${r.err}`);
  return r.ok as T;
}

type Config = Record<string, unknown> & { connectors?: { gmail?: boolean }; extendedTools?: boolean; provider?: string | null };
type Bot = { id: string; name: string; config: Config; unread: boolean; preview: string };
type Msg = {
  id: string;
  type: string;
  text?: string;
  job?: boolean;
  tool?: string;
  summary?: string | null;
  detail?: string | null;
  status?: string;
  origin?: string;
  request_id?: string;
  questions?: unknown[];
};

const botById = async (b: Browser, id: string) => (await invoke<Bot[]>(b, "list_bots")).find((x) => x.id === id) as Bot;
/** Creates a bot without the UI and finishes its setup, so nothing runs on its own. */
async function newBot(b: Browser, name: string, config: Partial<Config>): Promise<Bot> {
  const bot = await invoke<Bot>(b, "create_bot", { name, image: "bot01" });
  await invoke(b, "skip_setup", { botId: bot.id });
  const cur = await botById(b, bot.id);
  await invoke(b, "update_bot_config", { botId: bot.id, config: { ...cur.config, ...config } });
  return botById(b, bot.id);
}
const messages = (b: Browser, botId: string) => invoke<Msg[]>(b, "get_messages", { botId });
const running = async (b: Browser, botId: string) => (await invoke<string[]>(b, "running_bots")).includes(botId);
const agentTexts = (ms: Msg[]) => ms.filter((m) => m.type === "agent").map((m) => m.text);

/** Saves every Gmail tool's permission: `perms` for the ones named, Always allow for the rest. */
async function setPerms(b: Browser, perms: Partial<Record<string, Perm>>) {
  for (const { tool } of ROWS) await invoke(b, "set_gmail_permission", { tool, permission: perms[tool] ?? "allow" });
  return invoke<Record<string, Perm>>(b, "gmail_permissions");
}

async function openChat(b: Browser, name: string) {
  await b.$(sidebarRow(name)).click();
  await b.$(`textarea[placeholder="Message ${name}"]`).waitForDisplayed({ timeout: 10_000 });
}
/** Opens the bot's chat and sends `text` through the composer; returns the message count before it. */
async function ask(b: Browser, bot: Bot, text = ASK) {
  const from = (await messages(b, bot.id)).length;
  await openChat(b, bot.name);
  await send(b, bot.name, text);
  return from;
}
/** Waits for the first permission card after `from` in the bot's chat (stored) and for its buttons on screen. */
async function waitCard(b: Browser, botId: string, from: number): Promise<Msg> {
  let card: Msg | undefined;
  await b.waitUntil(
    async () => {
      card = (await messages(b, botId)).slice(from).find((m) => m.type === "permission");
      return !!card;
    },
    { timeout: 20_000, timeoutMsg: `no permission card for ${botId}` },
  );
  return card as Msg;
}
/** Waits until the bot's run has ended and an agent message came after `from`. */
async function waitReply(b: Browser, botId: string, from: number, timeout = 20_000) {
  await b.waitUntil(async () => !(await running(b, botId)) && (await messages(b, botId)).slice(from).some((m) => m.type === "agent"), {
    timeout,
    timeoutMsg: `no reply from ${botId}`,
  });
  return (await messages(b, botId)).slice(from);
}
const CARD = '//*[@data-testid="permission-card"]';
const cardButton = (label: string) => `${CARD}//button[normalize-space()="${label}"]`;
const cardStatus = (text: string) => `${CARD}//p[normalize-space()="${text}"]`;

/** Every permission card on screen, as the user sees it. */
async function cardsOnScreen(b: Browser) {
  return (await b.execute(() => {
    const txt = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    return [...document.querySelectorAll('[data-testid="permission-card"]')].map((c) => ({
      title: txt(c.querySelector(":scope > p")),
      name: txt(c.querySelector(":scope > p span.font-medium")),
      nameWeight: getComputedStyle(c.querySelector(":scope > p span.font-medium") ?? c).fontWeight,
      summary: c.querySelector(":scope > p.text-subtle") ? txt(c.querySelector(":scope > p.text-subtle")) : null,
      detail: c.querySelector("pre") ? (c.querySelector("pre") as HTMLElement).textContent : null,
      detailFont: c.querySelector("pre") ? getComputedStyle(c.querySelector("pre") as HTMLElement).fontFamily : null,
      buttons: [...c.querySelectorAll("button")].map((x) => ({ text: txt(x), disabled: (x as HTMLButtonElement).disabled })),
      status: c.querySelector(":scope > p.text-hint") ? txt(c.querySelector(":scope > p.text-hint")) : null,
      error: c.querySelector(":scope > p.text-danger") ? txt(c.querySelector(":scope > p.text-danger")) : null,
      opacity: getComputedStyle(c).opacity,
    }));
  })) as {
    title: string;
    name: string;
    nameWeight: string;
    summary: string | null;
    detail: string | null;
    detailFont: string | null;
    buttons: { text: string; disabled: boolean }[];
    status: string | null;
    error: string | null;
    opacity: string;
  }[];
}
/** Working state of the bot, as the user sees it: the sidebar spinner and the composer's Stop / Send. */
async function working(b: Browser, name: string) {
  return {
    spinner: await b.$(`${sidebarRow(name)}//*[@data-testid="bot-working"]`).isExisting(),
    stop: await b.$('button[aria-label="Stop"]').isExisting(),
    send: await b.$('button[aria-label="Send"]').isExisting(),
  };
}
/** Whether the chat's element with `text` (not the sidebar preview) comes after the last permission card in the page. */
async function belowCard(b: Browser, text: string) {
  return (await b.execute((text: string) => {
    const cards = document.querySelectorAll('[data-testid="permission-card"]');
    const card = cards[cards.length - 1];
    const el = document.evaluate(
      `(//*[not(ancestor::nav)][normalize-space(text())=${JSON.stringify(text)}])[last()]`,
      document,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null,
    ).singleNodeValue as Element | null;
    if (!card || !el) return { found: false, below: false, cardBottom: null, replyTop: null };
    return {
      found: true,
      below: !!(card.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
      cardBottom: Math.round(card.getBoundingClientRect().bottom),
      replyTop: Math.round(el.getBoundingClientRect().top),
    };
  }, text)) as { found: boolean; below: boolean; cardBottom: number | null; replyTop: number | null };
}

/** Kinds of the fake Google's thread requests: `subject` (format=metadata), `full` (get_thread), `search` (the search's per-thread read). */
const threadReads = (fake: FakeGoogle) =>
  fake.requests
    .filter((r: FakeRequest) => /^\/gmail\/v1\/users\/me\/threads\/[^/]+$/.test(r.path))
    .map((r: FakeRequest) => ({
      id: r.path.split("/").at(-1),
      kind: r.query.format === "metadata" ? "subject" : r.query.fields ? "search" : "full",
      format: r.query.format,
      status: r.status,
    }));
const fullReads = (fake: FakeGoogle) => threadReads(fake).filter((r) => r.kind === "full");
const subjectReads = (fake: FakeGoogle) => threadReads(fake).filter((r) => r.kind === "subject");
const gmailPaths = (fake: FakeGoogle) => fake.requests.filter((r) => r.path.startsWith("/gmail/v1/")).map((r) => `${r.path}${r.query.format ? `?format=${r.query.format}` : ""}`);

/** JSON-lines file reader. */
const jsonl = <T>(file: string): T[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : [];
type GmailRun = { cli: string; query: string; tools: string[]; reply: string };
type CodexCall = { args: string[]; env: { KBOT_MCP_TOKEN: string | null }; prompt: string | null };
/** The `-c` values of a Codex call that mention `mcp_servers`. */
const codexMcpArgs = (a: string[]) => a.filter((v, i) => a[i - 1] === "-c" && v.startsWith("mcp_servers"));

/** Launches the app against `fake` (in `dir`, or a new data dir); `connect` imports the client and connects Gmail. */
async function openApp(fake: FakeGoogle, opts: { dir?: string; connect?: boolean } = {}) {
  const dataDir = opts.dir ?? mkdtempSync(join(tmpdir(), "kbot-e2e-gmail-perms-"));
  const logs = {
    claude: join(dataDir, "claude-calls.jsonl"),
    codex: join(dataDir, "codex-calls.jsonl"),
    gmail: join(dataDir, "gmail-runs.jsonl"),
  };
  const session = await launch(dataDir, {
    ...fake.env(),
    KBOT_E2E_GMAIL_RETRY_MS: "20",
    KBOT_CODEX_BIN: FAKE_CODEX,
    CODEX_HOME: join(dataDir, "codex-home"),
    FAKE_CLAUDE_LOG: logs.claude,
    FAKE_CODEX_LOG: logs.codex,
    FAKE_GMAIL_LOG: logs.gmail,
  });
  const { browser } = session;
  try {
    await browser.waitUntil(async () => ((await browser.execute(() => document.body.innerText.trim().length)) as number) > 0, { timeout: 15_000 });
    if (opts.connect) {
      const imp = await call(browser, "import_google_client", { json: CLIENT });
      assert.equal(imp.err, undefined, `Given: google-client.json imported (${imp.err})`);
      const con = await call(browser, "connect_gmail");
      assert.deepEqual(con, { ok: { account: "test@example.com", status: "connected" } }, "Given: Gmail connected as test@example.com");
    }
  } catch (e) {
    await session.close();
    if (!opts.dir) rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
  return {
    dataDir,
    browser,
    codexCalls: () => jsonl<CodexCall>(logs.codex),
    gmailRuns: () => jsonl<GmailRun>(logs.gmail),
    notifications: () => jsonl<{ title: string; body: string }>(join(dataDir, "notifications.jsonl")),
    /** Closes the app and keeps the data dir. */
    quit: () => session.close(),
    async close() {
      await session.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
type App = Awaited<ReturnType<typeof openApp>>;

// =====================================================================================
// Needs approval / Blocked in a bot's run: one connected app.

describe("Gmail tool permissions in bot runs (shared connected app)", () => {
  let fake: FakeGoogle;
  let app: App;
  let b: Browser;
  let url: string;

  before(async () => {
    fake = await startFakeGoogle();
    app = await openApp(fake, { connect: true });
    b = app.browser;
    url = await invoke<string>(b, "e2e_mcp_url");
  });
  after(async () => {
    // A run left waiting on a card would keep the fake CLI's request open.
    await app?.close();
    await fake?.close();
  });

  /** A new Claude bot (isolated) with Gmail on, the permissions saved and the fake Google's log cleared. */
  async function given(t: TC, name: string, perms: Partial<Record<string, Perm>>, config: Partial<Config> = {}) {
    const bot = await newBot(b, name, { extendedTools: false, connectors: { gmail: true }, ...config });
    t.eq("Given: the bot has Gmail on", bot.config.connectors?.gmail, true);
    const saved = await setPerms(b, perms);
    t.eq("Given: the saved permissions", saved, Object.fromEntries(ROWS.map((r) => [r.tool, perms[r.tool] ?? "allow"])));
    fake.reset();
    return bot;
  }

  test("E-2: Get thread = Needs approval → card with the subject, nothing read until Approve → Approved and the answer", async () => {
    const t = new TC("E-2");
    const bot = await given(t, "Approve bot", { gmail_get_thread: "ask" });
    const runsBefore = app.gmailRuns().length;
    const from = await ask(b, bot);
    const card = await waitCard(b, bot.id, from);
    await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
    t.keep("stored card", card);
    t.eq('the card: tool "Read Gmail thread", summary = the subject, no detail, pending', [card.tool, card.summary || null, card.detail || null, card.status], [
      "Read Gmail thread",
      SUBJECT,
      null,
      "pending",
    ]);
    t.eq("it is Kbot's card (origin kbot, request id kbot-…)", [card.origin, /^kbot-/.test(card.request_id ?? "")], ["kbot", true]);
    const [view] = await cardsOnScreen(b);
    t.keep("card on screen", view);
    t.eq('on screen: "May I use Read Gmail thread?" with the name in medium weight', [view?.title, view?.name, view?.nameWeight], [
      "May I use Read Gmail thread?",
      "Read Gmail thread",
      "500",
    ]);
    t.eq(`on screen: the line "${SUBJECT}" under it, no box`, [view?.summary, view?.detail], [SUBJECT, null]);
    t.eq("on screen: Approve and Deny, both usable; no status line yet", [view?.buttons, view?.status], [
      [
        { text: "Approve", disabled: false },
        { text: "Deny", disabled: false },
      ],
      null,
    ]);
    const w = await working(b, bot.name);
    t.eq("the bot still shows as working (spinner, Stop, no Send)", w, { spinner: true, stop: true, send: false });
    t.check("the bot is running", await running(b, bot.id));
    t.eq('no "Gmail answer" reply yet', agentTexts((await messages(b, bot.id)).slice(from)), []);
    t.eq("the fake CLI's Gmail log has no finished run yet", app.gmailRuns().length, runsBefore);
    t.keep("fake Google before Approve", gmailPaths(fake));
    t.eq(`fake Google: the subject lookup of ${THREAD} (format=metadata) reached it`, subjectReads(fake).map((r) => [r.id, r.status]), [[THREAD, 200]]);
    t.eq("fake Google: no full thread read (the tool did not run)", fullReads(fake), []);
    await t.shot(b, "pending");

    await b.$(cardButton("Approve")).click();
    const ms = await waitReply(b, bot.id, from);
    await b.$(cardStatus("Approved")).waitForDisplayed({ timeout: 10_000 });
    const [done] = await cardsOnScreen(b);
    t.keep("card after Approve", done);
    t.eq('after Approve: no buttons, status "Approved"', [done?.buttons, done?.status], [[], "Approved"]);
    t.eq("stored card status approved", (await messages(b, bot.id)).find((m) => m.id === card.id)?.status, "approved");
    t.eq(`the bot replies "${ANSWER}"`, agentTexts(ms), [ANSWER]);
    t.eq("the fake CLI ran search, then get_thread", app.gmailRuns().at(-1)?.tools, ["tools/list", "gmail_search_threads", "gmail_get_thread"]);
    t.eq(`fake Google: one full read of ${THREAD}, after Approve`, fullReads(fake).map((r) => [r.id, r.status]), [[THREAD, 200]]);
    const pos = await belowCard(b, ANSWER);
    t.check("the reply bubble is below the card", pos.found && pos.below, pos);
    t.eq("the bot is idle again", await working(b, bot.name), { spinner: false, stop: false, send: true });
    await t.shot(b, "approved");
    t.done();
  });

  test("E-3: Deny → card Denied, the bot gets The user denied this., no full thread read", async () => {
    const t = new TC("E-3");
    const bot = await given(t, "Deny bot", { gmail_get_thread: "ask" });
    const from = await ask(b, bot);
    const card = await waitCard(b, bot.id, from);
    await b.$(cardButton("Deny")).waitForDisplayed({ timeout: 10_000 });
    t.eq("Given: the pending card is Read Gmail thread", [card.tool, card.summary, card.status], ["Read Gmail thread", SUBJECT, "pending"]);
    await b.$(cardButton("Deny")).click();
    const ms = await waitReply(b, bot.id, from);
    await b.$(cardStatus("Denied")).waitForDisplayed({ timeout: 10_000 });
    const [done] = await cardsOnScreen(b);
    t.keep("card after Deny", done);
    t.eq('the buttons go away and the card shows "Denied"', [done?.buttons, done?.status], [[], "Denied"]);
    t.eq("stored card status denied", (await messages(b, bot.id)).find((m) => m.id === card.id)?.status, "denied");
    t.eq(`the bot replies "Gmail error: ${DENIED}"`, agentTexts(ms), [`Gmail error: ${DENIED}`]);
    t.eq("the fake CLI asked for get_thread (and got the tool error)", app.gmailRuns().at(-1)?.tools, ["tools/list", "gmail_search_threads", "gmail_get_thread"]);
    t.keep("fake Google", gmailPaths(fake));
    t.eq("fake Google: only the subject lookup of the thread", subjectReads(fake).map((r) => r.id), [THREAD]);
    t.eq("fake Google: no full thread read (the tool never ran)", fullReads(fake), []);
    t.check('no "Gmail answer" anywhere in the chat', !(await messages(b, bot.id)).some((m) => (m.text ?? "").startsWith("Gmail answer")));
    await t.shot(b, "denied");
    t.done();
  });

  test("E-4: Search threads = Blocked → no card, the bot gets The user blocked this Gmail tool., no /threads request", async () => {
    const t = new TC("E-4");
    const bot = await given(t, "Blocked bot", { gmail_search_threads: "block" });
    const from = await ask(b, bot);
    const ms = await waitReply(b, bot.id, from);
    t.keep("messages", ms.map((m) => ({ type: m.type, text: m.text, tool: m.tool })));
    t.eq("no approval card in the chat", ms.filter((m) => m.type === "permission").length, 0);
    t.eq("no card on screen", (await cardsOnScreen(b)).length, 0);
    t.eq(`the bot replies "Gmail error: ${BLOCKED}"`, agentTexts(ms), [`Gmail error: ${BLOCKED}`]);
    t.eq("the fake CLI stopped after the search", app.gmailRuns().at(-1)?.tools, ["tools/list", "gmail_search_threads"]);
    t.eq("fake Google: no /threads request at all", fake.requests.filter((r) => r.path.startsWith("/gmail/v1/users/me/threads")).length, 0);
    t.keep("fake Google", gmailPaths(fake));
    await t.shot(b, "blocked");
    t.done();
  });

  test("E-5: Stop while the card is pending → card Not answered in time: the run ended., faded, no buttons; the bot idle", async () => {
    const t = new TC("E-5");
    const bot = await given(t, "Stop bot", { gmail_get_thread: "ask" });
    const from = await ask(b, bot);
    const card = await waitCard(b, bot.id, from);
    await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
    t.eq("Given: the pending card", [card.tool, card.status], ["Read Gmail thread", "pending"]);
    await b.$('button[aria-label="Stop"]').click();
    await b.$(cardStatus(RUN_ENDED_CARD)).waitForDisplayed({ timeout: 10_000 });
    await b.waitUntil(async () => !(await running(b, bot.id)), { timeout: 10_000, timeoutMsg: "the run did not end" });
    const [done] = await cardsOnScreen(b);
    t.keep("card after Stop", done);
    t.eq(`the card shows "${RUN_ENDED_CARD}" with no buttons`, [done?.status, done?.buttons], [RUN_ENDED_CARD, []]);
    t.eq("the card is faded (opacity 0.6)", done?.opacity, "0.6");
    t.eq("stored card status expired", (await messages(b, bot.id)).find((m) => m.id === card.id)?.status, "expired");
    await b.$('button[aria-label="Send"]').waitForDisplayed({ timeout: 10_000 });
    t.eq("the bot is idle (no spinner, no Stop, Send back)", await working(b, bot.name), { spinner: false, stop: false, send: true });
    // Give a late answer time to show up.
    await new Promise((r) => setTimeout(r, 1_500));
    const ms = (await messages(b, bot.id)).slice(from);
    t.keep("messages", ms.map((m) => ({ type: m.type, text: m.text, status: m.status })));
    t.check('no "Gmail answer" reply', !ms.some((m) => (m.text ?? "").includes("Gmail answer")));
    t.eq("fake Google: no full thread read", fullReads(fake), []);
    await t.shot(b, "stopped");
    t.done();
  });

  test("E-6: a Codex bot (isolated) gets the same card; Approve → the answer below the card; mcp_servers carries tool_timeout_sec=300", async () => {
    const t = new TC("E-6");
    const bot = await given(t, "Codex approve bot", { gmail_get_thread: "ask" }, { provider: "codex" });
    const callsBefore = app.codexCalls().length;
    const from = await ask(b, bot);
    const card = await waitCard(b, bot.id, from);
    await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
    const exec = app.codexCalls().slice(callsBefore).filter((c) => c.args[0] === "exec");
    t.eq("one codex exec", exec.length, 1);
    t.keep("codex mcp args", codexMcpArgs(exec[0]?.args ?? []));
    t.eq('-c mcp_servers={kbot_gmail={url=…,bearer_token_env_var="KBOT_MCP_TOKEN",tool_timeout_sec=300}}', codexMcpArgs(exec[0]?.args ?? []), [
      `mcp_servers={kbot_gmail={url="${url}",bearer_token_env_var="KBOT_MCP_TOKEN",tool_timeout_sec=300}}`,
    ]);
    t.eq("the card in the Codex bot's chat: Read Gmail thread + the subject, pending", [card.tool, card.summary, card.status, card.origin], [
      "Read Gmail thread",
      SUBJECT,
      "pending",
      "kbot",
    ]);
    const [view] = await cardsOnScreen(b);
    t.eq("on screen: the same card as for Claude", [view?.title, view?.summary, view?.buttons.map((x) => x.text)], [
      "May I use Read Gmail thread?",
      SUBJECT,
      ["Approve", "Deny"],
    ]);
    t.eq("fake Google: no full thread read before Approve", fullReads(fake), []);
    await t.shot(b, "pending");
    await b.$(cardButton("Approve")).click();
    const ms = await waitReply(b, bot.id, from);
    await b.$(cardStatus("Approved")).waitForDisplayed({ timeout: 10_000 });
    t.eq('the card shows "Approved"', (await cardsOnScreen(b))[0]?.status, "Approved");
    t.eq(`the bot replies "${ANSWER}"`, agentTexts(ms), [ANSWER]);
    t.eq("fake Google: the full read after Approve", fullReads(fake).map((r) => r.id), [THREAD]);
    const order = (await messages(b, bot.id)).slice(from).map((m) => m.type);
    t.keep("message order", order);
    t.check("stored: the card comes before the reply", order.indexOf("permission") >= 0 && order.indexOf("permission") < order.lastIndexOf("agent"), order);
    const pos = await belowCard(b, ANSWER);
    t.check("on screen: the reply bubble is below the card (R5)", pos.found && pos.below && (pos.replyTop ?? 0) >= (pos.cardBottom ?? Infinity), pos);
    await t.shot(b, "approved");
    t.done();
  });

  test("E-8 (P2): Search threads = Needs approval → card Search Gmail with the query in the box, no Gmail request before Approve", async () => {
    const t = new TC("E-8");
    const bot = await given(t, "Search ask bot", { gmail_search_threads: "ask" });
    const from = await ask(b, bot);
    const card = await waitCard(b, bot.id, from);
    await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
    t.eq(`stored: tool "Search Gmail", detail "${QUERY}", no summary`, [card.tool, card.detail, card.summary || null], ["Search Gmail", QUERY, null]);
    const [view] = await cardsOnScreen(b);
    t.keep("card on screen", view);
    t.eq('on screen: "May I use Search Gmail?" and the query in a box, no summary line', [view?.title, view?.detail, view?.summary], [
      "May I use Search Gmail?",
      QUERY,
      null,
    ]);
    t.check("the box is monospace", /mono/i.test(view?.detailFont ?? ""), view?.detailFont);
    t.eq("fake Google: no Gmail request before Approve (a search card needs no lookup)", gmailPaths(fake), []);
    await t.shot(b, "pending");
    await b.$(cardButton("Approve")).click();
    const ms = await waitReply(b, bot.id, from);
    await b.$(cardStatus("Approved")).waitForDisplayed({ timeout: 10_000 });
    t.eq('the card shows "Approved"', (await cardsOnScreen(b))[0]?.status, "Approved");
    t.eq(`the bot goes on to reply "${ANSWER}"`, agentTexts(ms), [ANSWER]);
    t.eq("one card only (get_thread stays Always allow)", (await messages(b, bot.id)).filter((m) => m.type === "permission").length, 1);
    t.done();
  });

  test("E-9 (P2): Run now on a job bot asks the same way: unread, preview, notification; Approve → the job's answer", async () => {
    const t = new TC("E-9");
    // A job time away from now, so the real scheduler doesn't fire it during the test.
    const time = [7, 8].includes(new Date().getHours()) ? "20:00" : "08:00";
    const schedule = { time, days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], everyMinutes: null, date: null, monthly: false, task: ASK, notify: true, gmail: null };
    const bot = await given(t, "Job ask bot", { gmail_get_thread: "ask" }, { schedule });
    // Nothing on screen: the user views another chat (none), and the setup's unread mark is cleared.
    await invoke(b, "set_viewing", { botId: bot.id });
    await invoke(b, "set_viewing", { botId: null });
    t.eq("Given: the job bot is not unread", (await botById(b, bot.id)).unread, false);
    const notesBefore = app.notifications().length;
    const from = (await messages(b, bot.id)).length;
    await invoke(b, "run_now", { botId: bot.id });
    const card = await waitCard(b, bot.id, from);
    t.eq("the card: Read Gmail thread + the subject, pending", [card.tool, card.summary, card.status], ["Read Gmail thread", SUBJECT, "pending"]);
    await b.waitUntil(async () => (await botById(b, bot.id)).unread, { timeout: 5_000, timeoutMsg: "not unread" }).catch(() => {});
    const row = await botById(b, bot.id);
    t.eq("the job bot is marked unread", row.unread, true);
    t.eq('its chat list preview reads "Wants to use Read Gmail thread. Approve?"', row.preview, "Wants to use Read Gmail thread. Approve?");
    await b.waitUntil(async () => app.notifications().length > notesBefore, { timeout: 5_000 }).catch(() => {});
    const notes = app.notifications().slice(notesBefore);
    t.keep("notifications", notes);
    t.eq(`notification "${bot.name} wants to use Read Gmail thread."`, notes.map((n) => [n.title, n.body]), [[bot.name, `${bot.name} wants to use Read Gmail thread.`]]);
    t.check("the run waits (still running)", await running(b, bot.id));
    await openChat(b, bot.name);
    await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
    await t.shot(b, "pending");
    await b.$(cardButton("Approve")).click();
    const ms = await waitReply(b, bot.id, from);
    await b.$(cardStatus("Approved")).waitForDisplayed({ timeout: 10_000 });
    t.eq('the card shows "Approved"', (await cardsOnScreen(b))[0]?.status, "Approved");
    const answer = ms.filter((m) => m.type === "agent").at(-1);
    t.eq(`the job finishes with "${ANSWER}" (a job message)`, [answer?.text, answer?.job], [ANSWER, true]);
    t.done();
  });
  test("E-15 (fix r1): the CLI hangs up while the card waits → Not answered in time., no buttons; Approve refused and nothing read", async () => {
    const t = new TC("E-15");
    const bot = await given(t, "Hang-up bot", { gmail_get_thread: "ask" });
    const from = (await messages(b, bot.id)).length;
    await openChat(b, bot.name);
    // One live run of the bot, with this test as its CLI (e2e/mcp-client.ts).
    const { secret } = await invoke<{ secret: string }>(b, "e2e_mcp_start_run", { botId: bot.id, kind: "chat" });
    try {
      const mcp = await McpClient.connect(url, secret);
      const hangUp = new AbortController();
      const held = fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${secret}`,
          "MCP-Protocol-Version": mcp.protocolVersion,
        },
        body: JSON.stringify(toolCall("gmail_get_thread", { thread_id: THREAD })),
        signal: hangUp.signal,
      }).then(
        (r) => ({ status: r.status }),
        (e: Error) => ({ error: e.name }),
      );
      const card = await waitCard(b, bot.id, from);
      await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
      t.eq("Given: the pending card", [card.tool, card.summary, card.status], ["Read Gmail thread", SUBJECT, "pending"]);
      // The CLI stops waiting (as Claude Code did after 60 s without MCP_TOOL_TIMEOUT).
      hangUp.abort();
      t.eq("the CLI's request ended on its side", await held, { error: "AbortError" });
      await b.$(cardStatus("Not answered in time.")).waitForDisplayed({ timeout: 10_000 });
      const [done] = await cardsOnScreen(b);
      t.keep("card after the hang-up", done);
      t.eq('the card shows "Not answered in time." with no buttons', [done?.status, done?.buttons], ["Not answered in time.", []]);
      t.eq("stored card status timedOut", (await messages(b, bot.id)).find((m) => m.id === card.id)?.status, "timedOut");
      const late = await call(b, "answer_permission", { botId: bot.id, messageId: card.id, answer: { type: "allow" } });
      t.keep("late Approve", late);
      t.check("a late Approve (answer_permission) is refused", late.err !== undefined, late);
      t.eq("the card stays Not answered in time.", (await messages(b, bot.id)).find((m) => m.id === card.id)?.status, "timedOut");
      await new Promise((r) => setTimeout(r, 1_000));
      t.eq("fake Google: only the subject lookup, no full thread read", [subjectReads(fake).length, fullReads(fake)], [1, []]);
      await t.shot(b, "hung-up");
      // The same run still works: a call the CLI keeps waiting on gets the thread after Approve.
      // Count first: the card can be posted before a count taken after the call starts.
      const fromCards = (await messages(b, bot.id)).length;
      const second = mcp.callTool("gmail_get_thread", { thread_id: THREAD });
      const card2 = await waitCard(b, bot.id, fromCards);
      t.check("a second call posts a new card", card2.id !== card.id, card2.id);
      await b.$(cardButton("Approve")).waitForDisplayed({ timeout: 10_000 });
      await b.$(cardButton("Approve")).click();
      const r = await second;
      t.check(`the waiting call gets the thread ("${SUBJECT}")`, !r.isError && r.text.includes(SUBJECT), r.text.slice(0, 200));
      t.eq("fake Google: one full read, after the second Approve", fullReads(fake).map((x) => x.id), [THREAD]);
    } finally {
      await call(b, "e2e_mcp_end_run", { secret });
    }
    t.done();
  });
});

// =====================================================================================
// E-1: the Permissions tab, own app (launched twice on one data dir).

const SETTINGS = '//*[@role="dialog"][@aria-label="Settings"]';
const settingsTab = (name: string) => `${SETTINGS}//*[@role="tab"][normalize-space()="${name}"]`;
const gmailTab = (name: string) => `${SETTINGS}//*[@role="tablist"][@aria-label="Gmail"]//*[@role="tab"][normalize-space()="${name}"]`;
const select = (name: string) => `${SETTINGS}//select[@aria-label="${name} permission"]`;

async function click(b: Browser, xpath: string) {
  const el = b.$(xpath);
  await el.waitForDisplayed({ timeout: 5_000 });
  await el.click();
}
/** Settings (Ctrl+,) › Connectors › Gmail. */
async function openGmailDetail(b: Browser) {
  await b.keys(["Control", ","]);
  await b.$(SETTINGS).waitForDisplayed({ timeout: 5_000 });
  await click(b, settingsTab("Connectors"));
  await click(b, `${SETTINGS}//button[@aria-label="Gmail"]`);
  await b.$('[data-testid="gmail-status"]').waitForDisplayed({ timeout: 5_000 });
}
/** Picks the option shown as `label` the way a user's pick does (React listens to `change`). */
async function pick(b: Browser, xpath: string, label: string) {
  await b.execute(
    (el: HTMLSelectElement, label: string) => {
      const option = [...el.options].find((o) => o.textContent === label);
      if (!option) throw new Error(`no option ${label}`);
      el.value = option.value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    await b.$(xpath),
    label,
  );
}
async function closeSettings(b: Browser) {
  await click(b, '//*[@aria-label="Close settings"]');
  await b.$(SETTINGS).waitForExist({ reverse: true, timeout: 5_000 });
}
/** The Gmail detail's tab strip and the Permissions panel, as the user sees them. */
async function permissionsView(b: Browser) {
  return (await b.execute(() => {
    const txt = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    const dlg = document.querySelector('[role="dialog"][aria-label="Settings"]');
    const tabs = [...(dlg?.querySelectorAll('[role="tablist"][aria-label="Gmail"] [role="tab"]') ?? [])].map((x) => ({
      text: txt(x),
      selected: x.getAttribute("aria-selected"),
    }));
    const panel = dlg?.querySelector("#gmail-panel-permissions");
    if (!panel) return { tabs, panel: null };
    const ps = [...panel.querySelectorAll(":scope > div > p, :scope > p")];
    const rows = [...panel.querySelectorAll("li")].map((li) => {
      const spans = [...li.querySelectorAll("div > span")];
      const sel = li.querySelector("select") as HTMLSelectElement | null;
      return {
        name: txt(spans[0]),
        nameWeight: spans[0] ? getComputedStyle(spans[0]).fontWeight : null,
        description: txt(spans[1]),
        label: sel?.getAttribute("aria-label") ?? null,
        shown: sel ? (sel.selectedOptions[0]?.textContent ?? null) : null,
        options: sel ? [...sel.options].map((o) => o.textContent) : [],
        disabled: sel?.disabled ?? null,
      };
    });
    return {
      tabs,
      panel: {
        intro: txt(ps[0]),
        footer: txt(ps[ps.length - 1]),
        rows,
        errors: [...panel.querySelectorAll("p.text-danger")].map(txt),
        saveButton: [...(dlg?.querySelectorAll("button") ?? [])].some((x) => txt(x) === "Save"),
      },
    };
  })) as {
    tabs: { text: string; selected: string | null }[];
    panel: {
      intro: string;
      footer: string;
      rows: { name: string; nameWeight: string | null; description: string; label: string | null; shown: string | null; options: string[]; disabled: boolean | null }[];
      errors: string[];
      saveButton: boolean;
    } | null;
  };
}
const shownValues = (v: Awaited<ReturnType<typeof permissionsView>>) => v.panel?.rows.map((r) => [r.name, r.shown]);

test("E-1: the Permissions tab shows four tools, defaults and the footer; Needs approval on Get thread survives closing Settings and a restart", async () => {
  const t = new TC("E-1");
  const fake = await startFakeGoogle();
  const dir = mkdtempSync(join(tmpdir(), "kbot-e2e-gmail-perms-tab-"));
  let app: App | undefined;
  try {
    app = await openApp(fake, { dir, connect: true });
    let b = app.browser;
    t.eq("Given: no permission was ever changed (all Always allow)", await invoke(b, "gmail_permissions"), Object.fromEntries(ROWS.map((r) => [r.tool, "allow"])));

    await openGmailDetail(b);
    let v = await permissionsView(b);
    t.keep("opened", v);
    t.eq('the tab strip shows "Overview" | "Permissions", Overview selected', v.tabs, [
      { text: "Overview", selected: "true" },
      { text: "Permissions", selected: "false" },
    ]);
    await click(b, gmailTab("Permissions"));
    await b.$(select("List labels")).waitForDisplayed({ timeout: 5_000 });
    v = await permissionsView(b);
    t.keep("Permissions tab", v);
    t.eq("Permissions is selected", v.tabs.map((x) => x.selected), ["false", "true"]);
    t.eq(`the intro "${INTRO}"`, v.panel?.intro, INTRO);
    t.eq("four rows in order with the A2 names and descriptions", v.panel?.rows.map((r) => [r.name, r.description]), ROWS.map((r) => [r.name, r.description]));
    t.check("names in medium weight", (v.panel?.rows ?? []).every((r) => r.nameWeight === "500"), v.panel?.rows.map((r) => r.nameWeight));
    t.eq('each dropdown labelled "{name} permission"', v.panel?.rows.map((r) => r.label), ROWS.map((r) => `${r.name} permission`));
    t.eq('every dropdown shows "Always allow"', v.panel?.rows.map((r) => r.shown), ROWS.map(() => "Always allow"));
    t.eq("every dropdown offers Always allow, Needs approval, Blocked in order", v.panel?.rows.map((r) => r.options), ROWS.map(() => OPTIONS));
    t.eq("the footer note", v.panel?.footer, FOOTER);
    t.eq("no Save button", v.panel?.saveButton, false);
    await t.shot(b, "defaults");

    await pick(b, select("Get thread"), "Needs approval");
    await b.waitUntil(async () => (await invoke<Record<string, Perm>>(b, "gmail_permissions")).gmail_get_thread === "ask", {
      timeout: 5_000,
      timeoutMsg: "Get thread was not saved",
    });
    await b.waitUntil(async () => (await b.$(select("Get thread")).isEnabled()), { timeout: 5_000 });
    v = await permissionsView(b);
    t.eq("saved at once (no Save): get_thread = ask, the rest allow", await invoke(b, "gmail_permissions"), {
      gmail_search_threads: "allow",
      gmail_get_thread: "ask",
      gmail_get_message: "allow",
      gmail_list_labels: "allow",
    });
    t.eq("no error line", v.panel?.errors, []);
    await t.shot(b, "changed");

    await closeSettings(b);
    await openGmailDetail(b);
    v = await permissionsView(b);
    t.eq("reopened: Overview selected again", v.tabs.map((x) => [x.text, x.selected]), [
      ["Overview", "true"],
      ["Permissions", "false"],
    ]);
    await click(b, gmailTab("Permissions"));
    await b.$(select("Get thread")).waitForDisplayed({ timeout: 5_000 });
    v = await permissionsView(b);
    t.eq('after closing Settings: Get thread "Needs approval", the others "Always allow"', shownValues(v), [
      ["Search threads", "Always allow"],
      ["Get thread", "Needs approval"],
      ["Get message", "Always allow"],
      ["List labels", "Always allow"],
    ]);

    await app.quit();
    app = await openApp(fake, { dir });
    b = app.browser;
    await openGmailDetail(b);
    await click(b, gmailTab("Permissions"));
    await b.$(select("Get thread")).waitForDisplayed({ timeout: 5_000 });
    v = await permissionsView(b);
    t.keep("after restart", v);
    t.eq('after a restart: Get thread still "Needs approval"', shownValues(v), [
      ["Search threads", "Always allow"],
      ["Get thread", "Needs approval"],
      ["Get message", "Always allow"],
      ["List labels", "Always allow"],
    ]);
    await t.shot(b, "after-restart");
  } finally {
    await app?.quit();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
  t.done();
});
