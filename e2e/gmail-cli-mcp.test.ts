// Gmail per bot, passed to Claude Code and Codex (TASK-023), end to end: the
// cases of `.pipeline/TASK-023/e2e-cases.md` against the e2e build, the fake
// Google (`fake-google.ts`) and fake CLIs that act as real MCP clients of
// Kbot's Gmail tools server: a chat message `gmail: <query>` makes
// fake-claude / fake-codex search, open the first thread and answer
// `Gmail answer: <subject>`, or `No Gmail tools.` when the run got no server.
// So a pass covers switch → run → CLI arguments/env → Kbot's server → reader
// → fake Google → the bot's answer in the chat.
//
// P1: G23-1..G23-11 (G23-7a/b, 8a/d, 9a/b, 10a/b each run as one test, as
// the case review asked). P2: G23-12, G23-13a/b, G23-14a/b, G23-15, G23-16,
// G23-17. G23-18 (browser mock) and M-1/M-2 (real CLIs) are not here.
//
// One connected app ("shared") holds most cases. It is launched with
// HOME=<tmp> (a seeded `.claude.json` with the user's own MCP server),
// CODEX_HOME=<tmp>/.codex (a seeded `config.toml`), KBOT_MCP_TOKEN=leak-check
// in Kbot's own environment (G23-5b) and the fake CLIs logging their
// arguments and `KBOT_MCP_TOKEN`; G23-6 checks the user files last. Cases that
// need Gmail not connected, a sign-in that expired, or another launch get
// their own app after the shared one closed (the WebDriver port is shared).
// With `KBOT_E2E_FACTS=<dir>` each case writes its checks there.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { type Browser, FAKE_CODEX, button, contextMenu, createBot, launch, send, sidebarRow, waitForText } from "./app.ts";
import { type FakeGoogle, GOOGLE_CLIENT, startFakeGoogle } from "./fake-google.ts";
import { post } from "./mcp-client.ts";

const CLIENT = readFileSync(GOOGLE_CLIENT, "utf8");

// ---- contract texts (plan A2, A4) ----
const HINT = "Search and read your email";
const NOT_SET_UP = "Set up Gmail in Kbot Settings first";
const NOT_ON_AGY = "Not available on Antigravity yet";
const LINE_OFF = "Gmail is off: connect it again in Kbot Settings › Connectors.";
const LINE_UNAVAILABLE = "Gmail tools aren't available: restart Kbot to use Gmail.";
// ---- the fake CLIs' answers ----
const SENDER = "news@example.org";
/** The newest fixture thread (t2), which the fake search lists first. */
const SUBJECT = "Weekly digest";
const ASK = `gmail: from:${SENDER}`;
const ANSWER = `Gmail answer: ${SUBJECT}`;
const NO_TOOLS = "No Gmail tools.";
const SECRET = /^[A-Za-z0-9_-]{43}$/;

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
type Bot = { id: string; name: string; config: Config };
type Msg = { id: string; type: string; text?: string; job?: boolean };

/** Creates a bot without the UI and finishes its setup, so nothing runs on its own. */
async function newBot(b: Browser, name: string, config: Partial<Config> = {}): Promise<Bot> {
  const bot = await invoke<Bot>(b, "create_bot", { name, image: "bot01" });
  await invoke(b, "skip_setup", { botId: bot.id });
  if (Object.keys(config).length) await saveConfig(b, bot.id, config);
  return botById(b, bot.id);
}
const botById = async (b: Browser, id: string) => (await invoke<Bot[]>(b, "list_bots")).find((x) => x.id === id) as Bot;
const stored = async (b: Browser, id: string) => (await botById(b, id)).config.connectors?.gmail;
/** Saves the bot's config with `patch` applied (what a Save sends). */
async function saveConfig(b: Browser, botId: string, patch: Partial<Config>) {
  const bot = await botById(b, botId);
  await invoke(b, "update_bot_config", { botId, config: { ...bot.config, ...patch } });
}
const messages = (b: Browser, botId: string) => invoke<Msg[]>(b, "get_messages", { botId });
const lines = (ms: Msg[], text: string) => ms.filter((m) => m.type === "system" && m.text === text).length;
const gmailLines = (ms: Msg[]) => ms.filter((m) => m.type === "system" && /Gmail/.test(m.text ?? ""));

/** Waits until `botId` has no run going and at least one agent message after the first `from` messages. */
async function waitReply(b: Browser, botId: string, from: number, timeout = 20_000) {
  await b.waitUntil(
    async () => {
      const running = await invoke<string[]>(b, "running_bots");
      const ms = await messages(b, botId);
      return !running.includes(botId) && ms.slice(from).some((m) => m.type === "agent");
    },
    { timeout, timeoutMsg: `no reply from ${botId}` },
  );
  return (await messages(b, botId)).slice(from);
}

/** Opens the bot's chat in the sidebar, sends `text` through the composer and waits for the run to end; returns the new messages. */
async function chat(b: Browser, bot: Bot, text: string) {
  const from = (await messages(b, bot.id)).length;
  await openChat(b, bot.name);
  await send(b, bot.name, text);
  return waitReply(b, bot.id, from);
}
async function openChat(b: Browser, name: string) {
  await b.$(sidebarRow(name)).click();
  await b.$(`textarea[placeholder="Message ${name}"]`).waitForDisplayed({ timeout: 10_000 });
}
const reply = (ms: Msg[]) => ms.filter((m) => m.type === "agent").at(-1)?.text;

/** JSON-lines file reader. */
const jsonl = <T>(file: string): T[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : [];
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
/** A chat run's arguments (`-p` without `--json-schema`). */
const isChatRun = (a: string[]) => a[0] === "-p" && !a.includes("--json-schema");
const systemPromptNames = (a: string[], name: string) => (at(a, "--system-prompt") ?? "").includes(name);
type McpConfig = { mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }> };
const mcpConfig = (a: string[]): McpConfig | null => {
  const v = at(a, "--mcp-config");
  return v === undefined ? null : (JSON.parse(v) as McpConfig);
};
const claudeSecret = (a: string[]) => mcpConfig(a)?.mcpServers.kbot_gmail?.headers.Authorization.replace(/^Bearer /, "") ?? null;
/** The `-c` values of a Codex call that mention `mcp_servers`. */
const codexMcpArgs = (a: string[]) => a.filter((v, i) => a[i - 1] === "-c" && v.startsWith("mcp_servers"));
type CodexCall = { args: string[]; env: { KBOT_MCP_TOKEN: string | null }; prompt: string | null };
type GmailRun = { cli: string; query: string; tools: string[]; reply: string };

const gmailRequests = (fake: FakeGoogle) => fake.requests.filter((r) => r.path.startsWith("/gmail/v1/"));

// ---- Edit dialog / settings panel ----
const EDIT = '//*[@role="dialog"][starts-with(@aria-label, "Edit ")]';
const tab = (name: string) => `${EDIT}//button[@role="tab"][contains(., "${name}")]`;
const editRow = (label: string) => `${EDIT}//label[.//span[normalize-space()="${label}"] or starts-with(normalize-space(), "${label}")]`;
const editGmail = `${EDIT}//label[.//span[normalize-space()="Gmail"]]`;
const editGmailSwitch = `${editGmail}//button[@role="switch"]`;
const radio = (group: string, label: string) => `//*[@role="radiogroup"][@aria-label="${group}"]/*[@role="radio"][contains(., "${label}")]`;
const aside = (name: string) => `//aside[@aria-label="${name} settings"]`;
const panelGmail = (name: string) => `${aside(name)}//label[.//span[normalize-space()="Gmail"]]`;

async function openEdit(b: Browser, name: string) {
  await contextMenu(b, name, "Edit");
  await b.$(EDIT).waitForDisplayed();
  await b.$(tab("Agent Info")).click();
  await b.$(editGmailSwitch).waitForDisplayed();
}
async function closeEdit(b: Browser, save: boolean) {
  await b.$(`${EDIT}//button[normalize-space()="${save ? "Save" : "Cancel"}"]`).click();
  await b.$(EDIT).waitForExist({ reverse: true });
}
/** The Edit dialog's Gmail row as the user sees it. */
async function editView(b: Browser) {
  return (await b.execute((xpath: string) => {
    const label = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue as HTMLElement | null;
    if (!label) return null;
    const sw = label.querySelector('button[role="switch"]') as HTMLButtonElement;
    const spans = [...label.querySelectorAll("span span")] as HTMLElement[];
    const name = spans.find((s) => s.textContent === "Gmail") ?? null;
    const hint = name?.nextElementSibling as HTMLElement | null;
    // The row above: the previous bordered row's label text.
    const row = label.parentElement as HTMLElement;
    const prev = row.previousElementSibling as HTMLElement | null;
    return {
      checked: sw.getAttribute("aria-checked"),
      disabled: sw.disabled,
      ariaDisabled: sw.getAttribute("aria-disabled"),
      switchOpacity: getComputedStyle(sw).opacity,
      labelOpacity: name ? getComputedStyle(name).opacity : null,
      hint: hint?.textContent ?? null,
      rowAbove: prev?.innerText.replace(/\s+/g, " ").trim() ?? null,
    };
  }, editGmail)) as {
    checked: string;
    disabled: boolean;
    ariaDisabled: string;
    switchOpacity: string;
    labelOpacity: string | null;
    hint: string | null;
    rowAbove: string | null;
  } | null;
}
async function openPanel(b: Browser, name: string) {
  await openChat(b, name);
  if (!(await b.$(aside(name)).isExisting())) await b.$('header button[title="Settings"]').click();
  await b.$(aside(name)).waitForDisplayed();
  await b.$(panelGmail(name)).waitForDisplayed();
}
async function closePanel(b: Browser, name: string) {
  if (await b.$(aside(name)).isExisting()) await b.$('header button[title="Settings"]').click();
  await b.$(aside(name)).waitForExist({ reverse: true });
}
/** The settings panel's Gmail checkbox as the user sees it. */
async function panelView(b: Browser, name: string) {
  return (await b.execute((xpath: string) => {
    const label = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue as HTMLElement | null;
    if (!label) return null;
    const box = label.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const name = label.querySelector("span") as HTMLElement;
    const hint = label.nextElementSibling as HTMLElement | null;
    // Above it: the MCP servers & tools hint line, then its checkbox.
    const mcpHint = label.previousElementSibling as HTMLElement | null;
    const mcp = mcpHint?.previousElementSibling as HTMLElement | null;
    return {
      checked: box.checked,
      disabled: box.disabled,
      labelOpacity: getComputedStyle(name).opacity,
      hint: hint?.tagName === "P" ? hint.textContent : null,
      above: mcp?.innerText.replace(/\s+/g, " ").trim() ?? null,
      aboveIsCheckbox: !!mcp?.querySelector('input[type="checkbox"]'),
    };
  }, panelGmail(name))) as {
    checked: boolean;
    disabled: boolean;
    labelOpacity: string;
    hint: string | null;
    above: string | null;
    aboveIsCheckbox: boolean;
  } | null;
}

/** Launches the app against `fake` in a new data dir; `client` imports google-client.json, `connect` also connects Gmail. */
async function openApp(fake: FakeGoogle, opts: { client?: boolean; connect?: boolean; env?: Record<string, string> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-cli-mcp-"));
  const logs = {
    claude: join(dataDir, "claude-calls.jsonl"),
    claudeEnv: join(dataDir, "claude-env.jsonl"),
    codex: join(dataDir, "codex-calls.jsonl"),
    agy: join(dataDir, "agy-calls.jsonl"),
    gmail: join(dataDir, "gmail-runs.jsonl"),
    /** FAKE_CLAUDE_TEAM: missing = stock answers. */
    team: join(dataDir, "fake-team.json"),
  };
  const session = await launch(dataDir, {
    ...fake.env(),
    KBOT_E2E_GMAIL_RETRY_MS: "20",
    KBOT_CODEX_BIN: FAKE_CODEX,
    CODEX_HOME: join(dataDir, "codex-home"),
    FAKE_CLAUDE_LOG: logs.claude,
    FAKE_CLAUDE_ENV_LOG: logs.claudeEnv,
    FAKE_CODEX_LOG: logs.codex,
    FAKE_AGY_LOG: logs.agy,
    FAKE_GMAIL_LOG: logs.gmail,
    FAKE_CLAUDE_TEAM: logs.team,
    ...opts.env,
  });
  const { browser } = session;
  try {
    await browser.waitUntil(async () => ((await browser.execute(() => document.body.innerText.trim().length)) as number) > 0, { timeout: 15_000 });
    if (opts.client || opts.connect) {
      const imp = await call(browser, "import_google_client", { json: CLIENT });
      assert.equal(imp.err, undefined, `Given: google-client.json imported (${imp.err})`);
    }
    if (opts.connect) {
      const con = await call(browser, "connect_gmail");
      assert.deepEqual(con, { ok: { account: "test@example.com", status: "connected" } }, "Given: Gmail connected as test@example.com");
    }
  } catch (e) {
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
  return {
    dataDir,
    browser,
    logs,
    claudeCalls: () => jsonl<string[]>(logs.claude),
    claudeEnv: () => jsonl<{ args: string[]; KBOT_MCP_TOKEN: string | null }>(logs.claudeEnv),
    codexCalls: () => jsonl<CodexCall>(logs.codex),
    gmailRuns: () => jsonl<GmailRun>(logs.gmail),
    async close() {
      await session.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
type App = Awaited<ReturnType<typeof openApp>>;

const gmailStatus = async (b: Browser) => (await invoke<{ id: string; status: string }[]>(b, "connectors")).find((c) => c.id === "gmail")?.status;

/** Every file under `dir` whose text contains one of `needles`. */
function filesContaining(dir: string, needles: string[]): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const text = readFileSync(p, "latin1");
        if (needles.some((n) => n && text.includes(n))) hits.push(p);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const fileFacts = (file: string) => ({ sha256: sha256(file), mtimeMs: statSync(file).mtimeMs, size: statSync(file).size });

// The user's own files for AC-3 (plan C1.3).
const CLAUDE_JSON = JSON.stringify(
  { numStartups: 3, mcpServers: { "user-notes": { type: "stdio", command: "/usr/local/bin/notes-mcp", args: [] } }, projects: {} },
  null,
  2,
);
const CODEX_TOML = 'model = "gpt-5.5"\n\n[mcp_servers.jira]\ncommand = "jira-mcp"\nargs = ["--readonly"]\n';

// =====================================================================================
// The shared connected app.

describe("Gmail per bot, connected (shared app)", () => {
  let fake: FakeGoogle;
  let app: App;
  let b: Browser;
  let url: string;
  let home: string;
  /** Every run secret seen in this app, for G23-6. */
  const secrets: string[] = [];
  /** G23-1's bot: Claude, isolated, Gmail on. */
  let mail: Bot;
  /** Gmail requests made by one solo `ASK` run (G23-1), for G23-3. */
  let soloGmailRequests = 0;

  before(async () => {
    fake = await startFakeGoogle();
    home = mkdtempSync(join(tmpdir(), "kbot-e2e-home-"));
    writeFileSync(join(home, ".claude.json"), CLAUDE_JSON);
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), CODEX_TOML);
    app = await openApp(fake, {
      connect: true,
      env: { HOME: home, CODEX_HOME: join(home, ".codex"), KBOT_MCP_TOKEN: "leak-check" },
    });
    b = app.browser;
    url = await invoke<string>(b, "e2e_mcp_url");
  });
  after(async () => {
    await app?.close();
    await fake?.close();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  /** The user files before any run (G23-6's baseline), taken right after launch. */
  let baseline: { claude: ReturnType<typeof fileFacts>; codex: ReturnType<typeof fileFacts> };
  test("(setup) the user's ~/.claude.json and config.toml are recorded before any run", () => {
    baseline = { claude: fileFacts(join(home, ".claude.json")), codex: fileFacts(join(home, ".codex", "config.toml")) };
    assert.ok(baseline.claude.size > 0 && baseline.codex.size > 0);
  });

  test("G23-7: the Gmail switch in Edit › Agent Info and the settings panel's Access: texts, off by default, saved both ways", async () => {
    const t = new TC("G23-7");
    const name = "Switch bot";
    await createBot(b, name);
    await waitForText(b, `Hi, I'm ${name}!`);
    await b.$(button("Skip setup")).click();
    const bot = (await invoke<Bot[]>(b, "list_bots")).find((x) => x.name === name) as Bot;
    t.eq("Given: a new bot stores Gmail off (connectors.gmail false)", bot.config.connectors?.gmail, false);

    // G23-7a: Edit › Agent Info.
    await openEdit(b, name);
    let v = await editView(b);
    t.keep("7a edit, new bot", v);
    t.eq('7a: a row labelled "Gmail" with "Search and read your email"', v?.hint, HINT);
    t.check('7a: it is right below "MCP servers & tools"', (v?.rowAbove ?? "").startsWith("MCP servers & tools"), v?.rowAbove);
    t.eq("7a: the switch is off and usable", [v?.checked, v?.disabled], ["false", false]);
    await b.$(editGmailSwitch).click();
    t.eq("7a: clicking turns it on", await b.$(editGmailSwitch).getAttribute("aria-checked"), "true");
    await closeEdit(b, true);
    await openEdit(b, name);
    v = await editView(b);
    t.keep("7a edit, reopened", v);
    t.eq("7a: reopened, the switch shows on", v?.checked, "true");
    t.eq("7a: stored connectors.gmail = true", await stored(b, bot.id), true);
    await closeEdit(b, false);

    // G23-7b: the settings panel › Access.
    await openPanel(b, name);
    let p = await panelView(b, name);
    t.keep("7b panel", p);
    t.eq('7b: a "Gmail" checkbox with the hint "Search and read your email"', p?.hint, HINT);
    t.check('7b: right below "MCP servers & tools" and its hint', (p?.above ?? "").startsWith("MCP servers & tools") && p?.aboveIsCheckbox === true, p?.above);
    t.eq("7b: it is checked (mirrors the saved value) and usable", [p?.checked, p?.disabled], [true, false]);
    await b.$(`${panelGmail(name)}//input[@type="checkbox"]`).click();
    p = await panelView(b, name);
    t.eq("7b: unchecked", p?.checked, false);
    const save = b.$(`${aside(name)}//button[normalize-space()="Save"]`);
    await save.click();
    await b.waitUntil(async () => (await stored(b, bot.id)) === false, { timeout: 5_000, timeoutMsg: "panel Save did not store gmail false" }).catch(() => {});
    t.eq("7b: stored connectors.gmail = false after the panel's Save", await stored(b, bot.id), false);
    await closePanel(b, name);
    await openEdit(b, name);
    v = await editView(b);
    t.eq("7b: Edit › Agent Info now shows the switch off", v?.checked, "false");
    await closeEdit(b, false);
    t.done();
  });

  test("G23-1: a Claude bot (isolated) with Gmail on gets --mcp-config naming only kbot_gmail and answers from email", async () => {
    const t = new TC("G23-1");
    // New bots have MCP servers & tools on (AgentConfig::for_new_bot): turn it off for an isolated bot.
    mail = await newBot(b, "Mail bot", { extendedTools: false });
    await openEdit(b, mail.name);
    await b.$(editGmailSwitch).click();
    await closeEdit(b, true);
    t.eq("Given: MCP servers & tools off, Gmail switched on and saved through Edit", [mail.config.extendedTools, await stored(b, mail.id)], [false, true]);
    fake.reset();
    const from = app.claudeCalls().length;
    const ms = await chat(b, mail, ASK);
    const runs = app.claudeCalls().slice(from).filter(isChatRun);
    t.eq("one chat run", runs.length, 1);
    const a = runs[0] ?? [];
    t.keep("args", a.map((x) => (x.length > 300 ? `${x.slice(0, 300)}…` : x)));
    t.eq('--setting-sources ""', at(a, "--setting-sources"), "");
    t.check("--strict-mcp-config", a.includes("--strict-mcp-config"));
    const cfg = mcpConfig(a);
    const secret = claudeSecret(a) ?? "";
    secrets.push(secret);
    t.keep("--mcp-config (secret masked)", cfg && JSON.parse(JSON.stringify(cfg).replace(secret, "<secret>")));
    t.eq("--mcp-config names only kbot_gmail", Object.keys(cfg?.mcpServers ?? {}), ["kbot_gmail"]);
    t.eq("kbot_gmail is the exact A3.2 JSON with url == e2e_mcp_url", cfg?.mcpServers.kbot_gmail, {
      type: "http",
      url,
      headers: { Authorization: `Bearer ${secret}` },
    });
    t.check("the Bearer secret is 43 characters", SECRET.test(secret), secret.length);
    t.check("--strict-mcp-config comes before --mcp-config", a.indexOf("--strict-mcp-config") < a.indexOf("--mcp-config"));
    t.eq(`the chat shows "${ANSWER}"`, reply(ms), ANSWER);
    await waitForText(b, ANSWER);
    t.eq("no Gmail system line", gmailLines(ms).length, 0);
    // TASK-024 E-11: every tool at its default (Always allow) runs as before, with no approval card.
    t.eq("no approval card (TASK-024: Always allow by default)", ms.filter((m) => m.type === "permission").length, 0);
    const g = app.gmailRuns().at(-1);
    t.eq("the fake CLI made tools/list, gmail_search_threads, gmail_get_thread", g?.tools, ["tools/list", "gmail_search_threads", "gmail_get_thread"]);
    const req = gmailRequests(fake);
    t.keep("fake Google requests", req.map((r) => ({ path: r.path, q: r.query.q, status: r.status })));
    t.check(`fake Google got a thread search with q "from:${SENDER}"`, req.some((r) => r.path === "/gmail/v1/users/me/threads" && r.query.q === `from:${SENDER}` && r.status === 200));
    t.check("fake Google got the thread fetch of t2", req.some((r) => r.path === "/gmail/v1/users/me/threads/t2" && r.status === 200));
    soloGmailRequests = req.length;
    t.done();
  });

  test("G23-3: a bot with Gmail off gets nothing while a bot with Gmail on runs", async () => {
    const t = new TC("G23-3");
    const plain = await newBot(b, "Plain bot", { extendedTools: false });
    t.eq("Given: bot B is isolated like A, Gmail at its default (off)", [plain.config.extendedTools, plain.config.connectors?.gmail], [false, false]);
    fake.reset();
    // Each Gmail data request waits, so A's run is still going while B's runs.
    fake.set({ gmailDelayMs: 1_500 });
    const fromA = (await messages(b, mail.id)).length;
    const fromB = (await messages(b, plain.id)).length;
    const from = app.claudeCalls().length;
    await openChat(b, mail.name);
    await send(b, mail.name, ASK);
    await b.waitUntil(async () => gmailRequests(fake).length > 0, { timeout: 10_000, timeoutMsg: "A never reached Gmail" });
    await openChat(b, plain.name);
    await send(b, plain.name, ASK);
    const msB = await waitReply(b, plain.id, fromB);
    const aStillRunning = (await invoke<string[]>(b, "running_bots")).includes(mail.id);
    t.check("A's run was still going when B's run ended", aStillRunning);
    const msA = await waitReply(b, mail.id, fromA);
    fake.set({ gmailDelayMs: 0 });
    const runs = app.claudeCalls().slice(from).filter(isChatRun);
    const runB = runs.filter((a) => systemPromptNames(a, plain.name));
    const runA = runs.filter((a) => systemPromptNames(a, mail.name));
    t.eq("one run each", [runA.length, runB.length], [1, 1]);
    t.check("B: no --mcp-config", runB.length === 1 && !runB[0].includes("--mcp-config"));
    t.check("B: still --strict-mcp-config", runB[0]?.includes("--strict-mcp-config"));
    t.check("control: A has --mcp-config", runA[0]?.includes("--mcp-config"));
    secrets.push(claudeSecret(runA[0] ?? []) ?? "");
    t.eq(`B's chat shows "${NO_TOOLS}"`, reply(msB), NO_TOOLS);
    t.eq("B's chat has no Gmail system line", gmailLines(msB).length, 0);
    t.eq(`control: A answered "${ANSWER}"`, reply(msA), ANSWER);
    const req = gmailRequests(fake);
    t.keep("fake Google requests", req.map((r) => ({ path: r.path, q: r.query.q })));
    t.eq("fake Google got only A's requests (the same as one solo run in G23-1)", req.length, soloGmailRequests);
    t.eq("the fake CLI made Gmail calls for A only (B's run made none)", app.gmailRuns().slice(-2).map((g) => g.tools.length).sort(), [0, 3]);
    t.done();
  });

  test("G23-11: each run gets a new secret; an ended run's secret gets 401", async () => {
    const t = new TC("G23-11");
    const from = app.claudeCalls().length;
    const r1 = await chat(b, mail, `${ASK} first`);
    const r2 = await chat(b, mail, `${ASK} second`);
    const runs = app.claudeCalls().slice(from).filter(isChatRun);
    const [s1, s2] = runs.map((a) => claudeSecret(a) ?? "");
    secrets.push(s1, s2);
    t.eq("two runs", runs.length, 2);
    t.check("both secrets are 43 characters", SECRET.test(s1) && SECRET.test(s2));
    t.check("the two secrets differ", s1 !== s2);
    t.eq("both runs answered from email", [reply(r1), reply(r2)], [ANSWER, ANSWER]);
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } };
    const dead = await post(url, s1, init);
    t.keep("POST with the first run's secret", { status: dead.status, body: dead.body.slice(0, 200) });
    t.eq("the first (ended) run's secret gets 401", dead.status, 401);
    t.eq("so does the second's, now ended", (await post(url, s2, init)).status, 401);
    t.done();
  });

  test("G23-17 (P2): turning Gmail off: the next run has no server and no line", async () => {
    const t = new TC("G23-17");
    await openEdit(b, mail.name);
    t.eq("Given: the switch is on", (await editView(b))?.checked, "true");
    await b.$(editGmailSwitch).click();
    await closeEdit(b, true);
    t.eq("stored off", await stored(b, mail.id), false);
    fake.reset();
    const from = app.claudeCalls().length;
    const ms = await chat(b, mail, ASK);
    const runs = app.claudeCalls().slice(from).filter(isChatRun);
    t.check("no --mcp-config", runs.length === 1 && !runs[0].includes("--mcp-config"));
    t.eq(`reply "${NO_TOOLS}"`, reply(ms), NO_TOOLS);
    t.eq("no Gmail system line", gmailLines(ms).length, 0);
    t.eq("no Gmail request", gmailRequests(fake).length, 0);
    t.done();
  });

  test("G23-2: a Claude bot with its own setup (MCP servers & tools on) gets kbot_gmail on top, without --strict-mcp-config", async () => {
    const t = new TC("G23-2");
    const own = await newBot(b, "Own setup bot", { extendedTools: true });
    await openEdit(b, own.name);
    await b.$(editGmailSwitch).click();
    await closeEdit(b, true);
    t.eq("Given: MCP servers & tools on, Gmail on", [own.config.extendedTools, await stored(b, own.id)], [true, true]);
    const from = app.claudeCalls().length;
    const ms = await chat(b, own, ASK);
    const a = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    const secret = claudeSecret(a) ?? "";
    secrets.push(secret);
    t.eq("--setting-sources user,project,local", at(a, "--setting-sources"), "user,project,local");
    t.check("--chrome", a.includes("--chrome"));
    t.check("no --strict-mcp-config", !a.includes("--strict-mcp-config"));
    t.eq("--mcp-config names kbot_gmail with Kbot's URL and the secret", mcpConfig(a)?.mcpServers, {
      kbot_gmail: { type: "http", url, headers: { Authorization: `Bearer ${secret}` } },
    });
    t.check("--chrome comes before --mcp-config", a.indexOf("--chrome") < a.indexOf("--mcp-config"));
    t.eq(`the chat shows "${ANSWER}"`, reply(ms), ANSWER);
    t.done();
  });

  test("G23-4: a Codex bot (isolated) with Gmail on gets mcp_servers={kbot_gmail=…} and the token in its environment only", async () => {
    const t = new TC("G23-4");
    const cx = await newBot(b, "Codex bot", { provider: "codex", extendedTools: false });
    await openEdit(b, cx.name);
    t.eq("Given: a Codex bot's switch is usable", (await editView(b))?.hint, HINT);
    await b.$(editGmailSwitch).click();
    await closeEdit(b, true);
    const from = app.codexCalls().length;
    const ms = await chat(b, cx, ASK);
    const runs = app.codexCalls().slice(from).filter((c) => c.args[0] === "exec");
    t.eq("one codex exec", runs.length, 1);
    const c = runs[0];
    t.keep("args", c?.args.map((x) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)));
    // TASK-024 B7: Kbot's server gets a 5-minute tool timeout, so Codex waits while the user answers a card.
    t.eq("-c mcp_servers={kbot_gmail={url=…,bearer_token_env_var=\"KBOT_MCP_TOKEN\",tool_timeout_sec=300}} and no other mcp_servers argument", codexMcpArgs(c?.args ?? []), [
      `mcp_servers={kbot_gmail={url="${url}",bearer_token_env_var="KBOT_MCP_TOKEN",tool_timeout_sec=300}}`,
    ]);
    t.check("no -c mcp_servers={}", !(c?.args ?? []).includes("mcp_servers={}"));
    const token = c?.env.KBOT_MCP_TOKEN ?? "";
    secrets.push(token);
    t.check("env KBOT_MCP_TOKEN is a 43-char secret (not Kbot's own leak-check)", SECRET.test(token), token === "leak-check" ? "leak-check" : token.length);
    t.check("the secret is in no argument", !(c?.args ?? []).some((x) => x.includes(token)));
    t.eq(`the chat shows "${ANSWER}"`, reply(ms), ANSWER);
    t.eq("the fake Codex made the MCP calls", app.gmailRuns().at(-1)?.tools, ["tools/list", "gmail_search_threads", "gmail_get_thread"]);
    t.done();
  });

  test("G23-5: Codex with its own setup gets the two dotted kbot_gmail keys; with Gmail off no server and no token even though Kbot's env has one", async () => {
    const t = new TC("G23-5");
    // G23-5a
    const own = await newBot(b, "Codex own bot", { provider: "codex", extendedTools: true });
    await openEdit(b, own.name);
    await b.$(editGmailSwitch).click();
    await closeEdit(b, true);
    let from = app.codexCalls().length;
    let ms = await chat(b, own, ASK);
    let c = app.codexCalls().slice(from).find((x) => x.args[0] === "exec");
    t.keep("5a args", c?.args.map((x) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)));
    t.eq("5a: exactly the dotted -c keys (url, token variable, TASK-024's tool_timeout_sec=300) and no other mcp_servers argument", codexMcpArgs(c?.args ?? []), [
      `mcp_servers.kbot_gmail.url="${url}"`,
      'mcp_servers.kbot_gmail.bearer_token_env_var="KBOT_MCP_TOKEN"',
      "mcp_servers.kbot_gmail.tool_timeout_sec=300",
    ]);
    const token = c?.env.KBOT_MCP_TOKEN ?? "";
    secrets.push(token);
    t.check("5a: env KBOT_MCP_TOKEN is a 43-char secret", SECRET.test(token), token === "leak-check" ? "leak-check" : token.length);
    t.check("5a: the secret is in no argument", !(c?.args ?? []).some((x) => x.includes(token)));
    t.eq(`5a: the chat shows "${ANSWER}"`, reply(ms), ANSWER);

    // G23-5b: Kbot itself runs with KBOT_MCP_TOKEN=leak-check (the shared launch).
    const off = await newBot(b, "Codex off bot", { provider: "codex", extendedTools: true });
    t.eq("5b Given: Gmail off", off.config.connectors?.gmail, false);
    from = app.codexCalls().length;
    ms = await chat(b, off, ASK);
    c = app.codexCalls().slice(from).find((x) => x.args[0] === "exec");
    t.eq("5b: no mcp_servers argument", codexMcpArgs(c?.args ?? []), []);
    t.eq("5b: no KBOT_MCP_TOKEN in its env (null, not leak-check)", c?.env.KBOT_MCP_TOKEN, null);
    t.eq(`5b: the chat shows "${NO_TOOLS}"`, reply(ms), NO_TOOLS);
    // `codex login status` never gets it either.
    const logins = app.codexCalls().filter((x) => x.args[0] === "login");
    t.check("control: codex login status ran and never got KBOT_MCP_TOKEN", logins.length > 0 && logins.every((x) => x.env.KBOT_MCP_TOKEN === null), logins.length);
    t.done();
  });

  test("G23-9: saving a changed Gmail switch starts a new CLI conversation; saving it unchanged keeps it", async () => {
    const t = new TC("G23-9");
    const bot = await newBot(b, "Session bot");
    let from = app.claudeCalls().length;
    await chat(b, bot, "hello before gmail");
    const first = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    const s0 = at(first, "--session-id");
    t.check("Given: one chat run with a new session", !!s0, first.filter((x) => x.startsWith("--")));
    // Control: an unchanged config resumes.
    from = app.claudeCalls().length;
    await chat(b, bot, "second message");
    const second = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    t.eq("control: the next run resumes that session", at(second, "--resume"), s0);

    // 9a: turn Gmail on and save.
    await openEdit(b, bot.name);
    await b.$(editGmailSwitch).click();
    await closeEdit(b, true);
    from = app.claudeCalls().length;
    const ms = await chat(b, bot, ASK);
    const a = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    const s1 = at(a, "--session-id");
    t.check("9a: the run after the change has --session-id (a new one) and no --resume", !!s1 && s1 !== s0 && !a.includes("--resume"), { s0, s1, resume: at(a, "--resume") });
    t.eq("9a: …and it has the Gmail server", reply(ms), ANSWER);
    secrets.push(claudeSecret(a) ?? "");
    const all = await messages(b, bot.id);
    t.check("9a: the earlier chat history is still in Kbot", all.some((m) => m.type === "user" && m.text === "hello before gmail"));
    await waitForText(b, "Fake reply to: hello before gmail");

    // 9b: Save with the switch unchanged. Edit's Save is disabled while nothing changed, so save the same config as Save would.
    await openEdit(b, bot.name);
    const saveDisabled = await b.$(`${EDIT}//button[normalize-space()="Save"]`).getAttribute("disabled");
    t.keep("9b: Edit's Save with no change", { disabled: saveDisabled });
    await closeEdit(b, false);
    await saveConfig(b, bot.id, {});
    from = app.claudeCalls().length;
    await chat(b, bot, "after an unchanged save");
    const c = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    t.eq("9b: the next run resumes the stored session", at(c, "--resume"), s1);
    t.check("9b: …without --session-id", !c.includes("--session-id"));
    secrets.push(claudeSecret(c) ?? "");
    t.done();
  });

  test("G23-8b: picking Antigravity in the AI Provider tab disables the switch at once, before saving", async () => {
    const t = new TC("G23-8b");
    const bot = await newBot(b, "Provider bot");
    await openEdit(b, bot.name);
    t.eq("Given: the switch is usable on Claude", (await editView(b))?.hint, HINT);
    await b.$('//button[@role="tab"][starts-with(normalize-space(), "AI Provider")]').click();
    const option = b.$(radio("AI agent", "Antigravity"));
    await option.waitForDisplayed({ timeout: 10_000 });
    await option.click();
    await b.waitUntil(async () => (await option.getAttribute("aria-checked")) === "true");
    await b.$(tab("Agent Info")).click();
    await b.$(editGmailSwitch).waitForDisplayed();
    const v = await editView(b);
    t.keep("edit view", v);
    t.eq(`the text is "${NOT_ON_AGY}"`, v?.hint, NOT_ON_AGY);
    t.eq("the switch is off and disabled", [v?.checked, v?.disabled, v?.ariaDisabled], ["false", true, "true"]);
    await b.$(editGmailSwitch).click().catch(() => {});
    t.eq("clicking leaves it off", await b.$(editGmailSwitch).getAttribute("aria-checked"), "false");
    await closeEdit(b, false);
    t.eq("nothing saved: the bot is still on Kbot Settings' provider", (await botById(b, bot.id)).config.provider ?? null, null);
    t.done();
  });

  test("G23-16 (P2): an Antigravity bot with Gmail on gets no server, secret, token or line", async () => {
    const t = new TC("G23-16");
    const bot = await newBot(b, "Agy bot", { provider: "antigravity", connectors: { gmail: true } });
    t.eq("Given: Antigravity, connectors.gmail true (via config), Gmail connected", [bot.config.provider, bot.config.connectors?.gmail, await gmailStatus(b)], ["antigravity", true, "connected"]);
    await openEdit(b, bot.name);
    const v = await editView(b);
    t.eq('Edit shows it on with "Not available on Antigravity yet" (on stays clickable)', [v?.checked, v?.hint, v?.disabled], ["true", NOT_ON_AGY, false]);
    await closeEdit(b, false);
    const agyFrom = jsonl<{ args: string[]; prompt?: string; env?: { KBOT_MCP_TOKEN: string | null } }>(app.logs.agy).length;
    const ms = await chat(b, bot, ASK);
    const calls = jsonl<{ args: string[]; prompt?: string; env?: { KBOT_MCP_TOKEN: string | null } }>(app.logs.agy).slice(agyFrom);
    const runs = calls.filter((c) => c.prompt !== undefined);
    t.keep("agy calls", calls.map((c) => ({ args: c.args.slice(0, 6), env: c.env })));
    t.check("fake-agy ran", runs.length >= 1);
    const text = JSON.stringify(calls.map((c) => c.args));
    t.check('no "kbot_gmail" and no server URL in its arguments', !text.includes("kbot_gmail") && !text.includes(url));
    t.check("no run secret in its arguments", !secrets.some((s) => s && text.includes(s)));
    t.check("no KBOT_MCP_TOKEN in its env (not even Kbot's own leak-check)", calls.every((c) => c.env?.KBOT_MCP_TOKEN === null), calls.map((c) => c.env));
    t.eq("no Gmail system line", gmailLines(ms).length, 0);
    t.done();
  });

  test("G23-13 (P2): Run now gets the Gmail server; with Gmail disconnected the line comes after the job header", async () => {
    const t = new TC("G23-13");
    const bot = await newBot(b, "Job bot", { connectors: { gmail: true }, schedule: { time: "03:17", task: ASK } });
    // 13a
    let from = app.claudeCalls().length;
    let fromMsg = (await messages(b, bot.id)).length;
    await invoke(b, "run_now", { botId: bot.id });
    let ms = await waitReply(b, bot.id, fromMsg);
    let a = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    t.keep("13a messages", ms.map((m) => ({ type: m.type, text: m.text?.slice(0, 120), job: m.job })));
    t.eq("13a: the job's run has --mcp-config naming kbot_gmail", Object.keys(mcpConfig(a)?.mcpServers ?? {}), ["kbot_gmail"]);
    secrets.push(claudeSecret(a) ?? "");
    t.eq(`13a: the job result is "${ANSWER}"`, reply(ms), ANSWER);
    // 13b: disconnect, run again.
    t.eq("13b Given: disconnect_gmail", (await call(b, "disconnect_gmail")).err, undefined);
    from = app.claudeCalls().length;
    fromMsg = (await messages(b, bot.id)).length;
    await invoke(b, "run_now", { botId: bot.id });
    ms = await waitReply(b, bot.id, fromMsg);
    a = app.claudeCalls().slice(from).filter(isChatRun)[0] ?? [];
    t.keep("13b messages", ms.map((m) => ({ type: m.type, text: m.text?.slice(0, 120), job: m.job })));
    t.check("13b: no --mcp-config", a.length > 0 && !a.includes("--mcp-config"));
    const order = ms.map((m) => (m.type === "system" && m.text === LINE_OFF ? "LINE" : m.type === "agent" ? "REPLY" : m.type === "system" ? `system:${m.text}` : m.type));
    t.keep("13b order", order);
    const line = order.indexOf("LINE");
    t.check("13b: the job header comes first, then the Gmail line, then the reply", line > 0 && order[line - 1].startsWith("system:") && order[line + 1] === "REPLY", order);
    t.eq(`13b: reply "${NO_TOOLS}"`, reply(ms), NO_TOOLS);
    // Reconnect for whatever follows.
    t.eq("reconnected", (await call(b, "connect_gmail")).ok, { account: "test@example.com", status: "connected" });
    t.done();
  });

  test("G23-14 (P2): team tasks: the member's own switch decides; the lead's plan/review calls never get Gmail", async () => {
    const t = new TC("G23-14");
    const teamFile = app.logs.team;
    const team = await invoke<{ id: string; leadId: string; members: string[] }>(b, "create_team", {
      team: {
        name: "Mail team",
        purpose: "",
        color: "#1A73F0",
        leadName: "Mail lead",
        leadImage: "bot01",
        instructions: "Plan the work.",
        mode: "auto",
        members: [
          { key: "m1", botId: null, name: "Member one", image: "bot02", role: "Reads mail" },
          { key: "m2", botId: null, name: "Member two", image: "bot03", role: "Reads mail" },
        ],
        flow: { nodes: [], skipUnneeded: false },
      },
    });
    const bots = await invoke<Bot[]>(b, "list_bots");
    const m1 = bots.find((x) => x.name === "Member one") as Bot;
    const m2 = bots.find((x) => x.name === "Member two") as Bot;
    const lead = bots.find((x) => x.id === team.leadId) as Bot;
    t.eq("Given: new team members and the lead have Gmail off", [m1.config.connectors?.gmail, m2.config.connectors?.gmail, lead.config.connectors?.gmail], [false, false, false]);
    await saveConfig(b, m1.id, { connectors: { gmail: true } });
    await saveConfig(b, lead.id, { connectors: { gmail: true } });
    writeFileSync(
      teamFile,
      JSON.stringify({
        tasks: [
          { id: "1", member: "Member one", title: "Mail one", brief: ASK, after: [] },
          { id: "2", member: "Member two", title: "Mail two", brief: ASK, after: [] },
        ],
      }),
    );
    const from = app.claudeCalls().length;
    const teamRow = `//nav//*[@role="button" or self::button][.//p[normalize-space()="Mail team"]]`;
    await b.$(teamRow).click();
    const box = 'textarea[placeholder="Message Mail team · type @ to ask one member"]';
    await b.$(box).waitForDisplayed({ timeout: 10_000 });
    await b.$(box).setValue("Check the mail");
    await b.$('button[aria-label="Send"]').click();
    await b.waitUntil(async () => app.claudeCalls().slice(from).filter((a) => (at(a, "--json-schema") ?? "").includes('"verdict"')).length >= 2, {
      timeout: 30_000,
      timeoutMsg: "no two review calls",
    });
    await b.$('button[aria-label="Stop"]').waitForExist({ reverse: true, timeout: 20_000 });
    const calls = app.claudeCalls().slice(from);
    const runs = calls.filter(isChatRun);
    const r1 = runs.filter((a) => systemPromptNames(a, "Member one"));
    const r2 = runs.filter((a) => systemPromptNames(a, "Member two"));
    t.keep("calls", calls.map((a) => ({ schema: (at(a, "--json-schema") ?? "").slice(0, 40), mcp: a.includes("--mcp-config"), sys: (at(a, "--system-prompt") ?? "").slice(0, 60) })));
    t.check("14a: Member one's task run has --mcp-config naming kbot_gmail", r1.length >= 1 && r1.every((a) => isDeepStrictEqual(Object.keys(mcpConfig(a)?.mcpServers ?? {}), ["kbot_gmail"])), r1.length);
    t.check("14a: Member two's task run has none", r2.length >= 1 && r2.every((a) => !a.includes("--mcp-config")), r2.length);
    r1.forEach((a) => secrets.push(claudeSecret(a) ?? ""));
    const leadCalls = calls.filter((a) => a.includes("--json-schema"));
    t.check("14b: every lead call with --json-schema has no --mcp-config", leadCalls.length >= 2 && leadCalls.every((a) => !a.includes("--mcp-config")), leadCalls.length);
    const teamMsgs = await messages(b, team.id);
    t.eq("14b: no Gmail line in the team chat", gmailLines(teamMsgs).length, 0);
    t.keep("team chat", teamMsgs.map((m) => ({ type: m.type, text: m.text?.slice(0, 100) })));
    t.done();
  });

  test("G23-6: the user's ~/.claude.json and config.toml are byte-identical after the Gmail runs, and no secret is written anywhere", async () => {
    const t = new TC("G23-6");
    const live = secrets.filter(Boolean);
    t.keep("secrets seen", live.length);
    t.check("Given: Claude and Codex runs with Gmail on happened (≥ 6 secrets)", live.length >= 6, live.length);
    const now = { claude: fileFacts(join(home, ".claude.json")), codex: fileFacts(join(home, ".codex", "config.toml")) };
    t.keep("before", baseline);
    t.keep("after", now);
    t.eq("~/.claude.json: same SHA-256 and mtime", now.claude, baseline.claude);
    t.eq("config.toml: same SHA-256 and mtime", now.codex, baseline.codex);
    for (const f of [join(home, ".claude.json"), join(home, ".codex", "config.toml")]) {
      const text = readFileSync(f, "utf8");
      t.check(`${f.replace(home, "~")}: no kbot_gmail, no URL, no secret`, !text.includes("kbot_gmail") && !text.includes(url) && !live.some((s) => text.includes(s)));
    }
    t.eq("no file under the bots' working folders contains a run secret", filesContaining(join(app.dataDir, "agents"), live), []);
    t.eq("no file under HOME contains a run secret or kbot_gmail", filesContaining(home, [...live, "kbot_gmail"]), []);
    // Kbot never handed KBOT_MCP_TOKEN (its own leak-check or a secret) to Claude Code.
    const env = app.claudeEnv();
    t.check("control: Claude Code ran", env.length > 5, env.length);
    t.check("no Claude Code call got KBOT_MCP_TOKEN", env.every((e) => e.KBOT_MCP_TOKEN === null), env.filter((e) => e.KBOT_MCP_TOKEN !== null).length);
    t.done();
  });
});

// =====================================================================================
// Gmail not connected (client imported, never connected): G23-8a, 8c, 8d.

test("G23-8a/c/d: not connected → set-up text and disabled in both places; an on switch can be turned off; connecting while Edit is open enables it live", async () => {
  const t = new TC("G23-8");
  const fake = await startFakeGoogle();
  const app = await openApp(fake, { client: true });
  try {
    const b = app.browser;
    t.eq("Given: Gmail is not connected (client only)", await gmailStatus(b), "client_only");
    const off = await newBot(b, "Off bot");
    // 8a: Edit › Agent Info.
    await openEdit(b, off.name);
    let v = await editView(b);
    t.keep("8a edit", v);
    t.eq(`8a Edit: "${NOT_SET_UP}"`, v?.hint, NOT_SET_UP);
    t.eq("8a Edit: off, disabled, aria-disabled", [v?.checked, v?.disabled, v?.ariaDisabled], ["false", true, "true"]);
    t.eq("8a Edit: dimmed (switch and label at opacity 0.5)", [v?.switchOpacity, v?.labelOpacity], ["0.5", "0.5"]);
    await b.$(editGmailSwitch).click().catch(() => {});
    t.eq("8a Edit: a click leaves it off", await b.$(editGmailSwitch).getAttribute("aria-checked"), "false");
    // The keyboard: a disabled button takes no focus; try it anyway.
    await b.execute((xpath: string) => {
      const el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue as HTMLElement;
      el.focus();
    }, editGmailSwitch);
    await b.keys(" ");
    await b.keys("Enter");
    if (await b.$(EDIT).isExisting()) {
      t.eq("8a Edit: Space / Enter leave it off", await b.$(editGmailSwitch).getAttribute("aria-checked"), "false");
      await closeEdit(b, false);
    } else {
      // Enter submitted nothing (no change): the dialog may have closed; reopen to read the switch.
      await openEdit(b, off.name);
      t.eq("8a Edit: Space / Enter leave it off", await b.$(editGmailSwitch).getAttribute("aria-checked"), "false");
      await closeEdit(b, false);
    }
    t.eq("8a: still stored off", await stored(b, off.id), false);
    // 8a: the settings panel.
    await openPanel(b, off.name);
    const p = await panelView(b, off.name);
    t.keep("8a panel", p);
    t.eq(`8a panel: "${NOT_SET_UP}"`, p?.hint, NOT_SET_UP);
    t.eq("8a panel: unchecked and disabled, label dimmed", [p?.checked, p?.disabled, p?.labelOpacity], [false, true, "0.5"]);
    await b.$(`${panelGmail(off.name)}//input[@type="checkbox"]`).click().catch(() => {});
    t.eq("8a panel: a click leaves it unchecked", (await panelView(b, off.name))?.checked, false);
    await closePanel(b, off.name);

    // 8c: a switch already on (via config) can be turned off, then not on again.
    const on = await newBot(b, "On bot", { connectors: { gmail: true } });
    await openEdit(b, on.name);
    v = await editView(b);
    t.keep("8c edit", v);
    t.eq(`8c: shows on with "${NOT_SET_UP}", usable`, [v?.checked, v?.hint, v?.disabled], ["true", NOT_SET_UP, false]);
    await b.$(editGmailSwitch).click();
    v = await editView(b);
    t.eq("8c: turned off, now disabled", [v?.checked, v?.disabled], ["false", true]);
    await closeEdit(b, true);
    t.eq("8c: stored connectors.gmail = false", await stored(b, on.id), false);
    await openEdit(b, on.name);
    await b.$(editGmailSwitch).click().catch(() => {});
    v = await editView(b);
    t.eq("8c: reopened, off and can't be turned back on", [v?.checked, v?.disabled], ["false", true]);
    await closeEdit(b, false);

    // 8d: connect Gmail while Edit is open (Edit is modal: connect through the backend, as Kbot Settings › Connectors does).
    await openEdit(b, off.name);
    t.eq("8d Given: Edit open with the set-up text", (await editView(b))?.hint, NOT_SET_UP);
    const con = await call(b, "connect_gmail");
    t.eq("8d: Gmail connected", con.ok, { account: "test@example.com", status: "connected" });
    t.check("8d: Edit stayed open", await b.$(EDIT).isExisting());
    await b.waitUntil(async () => (await editView(b))?.hint === HINT, { timeout: 5_000 }).catch(() => {});
    v = await editView(b);
    t.keep("8d edit", v);
    t.eq(`8d: the text is now "${HINT}" and the switch is usable`, [v?.hint, v?.disabled], [HINT, false]);
    await b.$(editGmailSwitch).click();
    t.eq("8d: the switch can now be turned on", await b.$(editGmailSwitch).getAttribute("aria-checked"), "true");
    await closeEdit(b, false);
  } finally {
    await app.close();
    await fake.close();
  }
  t.done();
});

// =====================================================================================
// Gmail on, sign-in expired, then connected, then disconnected: G23-10a/b.

test("G23-10: Gmail on but not connected → no server and one \"Gmail is off\" line; it comes back after Gmail worked and broke again", async () => {
  const t = new TC("G23-10");
  const fake = await startFakeGoogle();
  const app = await openApp(fake, { connect: true });
  try {
    const b = app.browser;
    const bot = await newBot(b, "Expired bot", { connectors: { gmail: true } });
    // Sign-in expired: the access token is stale and Google refuses the refresh.
    fake.set({ refresh: "invalid_grant" });
    fake.expireAccessTokens();
    // A Gmail read (the reader, as a run's tool would) tries the refresh and marks the connector.
    await call(b, "e2e_gmail_search", { query: "", max: 1 });
    t.eq('Given: Connectors shows "Sign-in expired" (reconnect)', await gmailStatus(b), "reconnect");

    // 10a: two messages (the chat so far holds only the skipped setup).
    const start = (await messages(b, bot.id)).length;
    const from = app.claudeCalls().length;
    await chat(b, bot, ASK);
    await chat(b, bot, `${ASK} again`);
    let runs = app.claudeCalls().slice(from).filter(isChatRun);
    t.eq("10a: two runs, neither has --mcp-config", [runs.length, runs.filter((a) => a.includes("--mcp-config")).length], [2, 0]);
    let ms = (await messages(b, bot.id)).slice(start);
    t.keep("10a messages", ms.map((m) => ({ type: m.type, text: m.text })));
    t.eq(`10a: "${LINE_OFF}" exactly once`, lines(ms, LINE_OFF), 1);
    const order = ms.map((m) => (m.type === "system" ? `system:${m.text}` : `${m.type}:${m.text}`));
    t.eq("10a: user, line, reply, user, reply", order, [
      `user:${ASK}`,
      `system:${LINE_OFF}`,
      `agent:${NO_TOOLS}`,
      `user:${ASK} again`,
      `agent:${NO_TOOLS}`,
    ]);
    await waitForText(b, LINE_OFF);

    // 10b: connect, run (attached, no line); disconnect, run (line again).
    fake.set({ refresh: "ok" });
    t.eq("10b: Gmail connected again", (await call(b, "connect_gmail")).ok, { account: "test@example.com", status: "connected" });
    let f = app.claudeCalls().length;
    let got = await chat(b, bot, ASK);
    runs = app.claudeCalls().slice(f).filter(isChatRun);
    t.check("10b: the run while connected has --mcp-config", runs.length === 1 && runs[0].includes("--mcp-config"));
    t.eq(`10b: …replies "${ANSWER}" and adds no line`, [reply(got), gmailLines(got).length], [ANSWER, 0]);
    t.eq("10b: disconnect_gmail", (await call(b, "disconnect_gmail")).err, undefined);
    f = app.claudeCalls().length;
    got = await chat(b, bot, ASK);
    runs = app.claudeCalls().slice(f).filter(isChatRun);
    t.check("10b: the run after disconnecting has no --mcp-config", runs.length === 1 && !runs[0].includes("--mcp-config"));
    t.eq("10b: …and shows the line again, just before its reply", got.map((m) => m.type === "system" ? m.text : m.type), ["user", LINE_OFF, "agent"]);
    ms = (await messages(b, bot.id)).slice(start);
    t.eq("10b: 2 lines in the chat in total", lines(ms, LINE_OFF), 2);
  } finally {
    await app.close();
    await fake.close();
  }
  t.done();
});

// =====================================================================================
// P2 cases that need their own launch.

test("G23-12 (P2): an imported bot with Gmail on, on a computer without Gmail: switch on with the set-up text, one \"Gmail is off\" line", async () => {
  const t = new TC("G23-12");
  const fake = await startFakeGoogle();
  const app = await openApp(fake);
  try {
    const b = app.browser;
    t.eq("Given: no Gmail client in Kbot (no gmail connector row)", await gmailStatus(b), undefined);
    // Make a bot file the way Export does, with connectors.gmail true.
    const src = await newBot(b, "Exported bot", { connectors: { gmail: true } });
    const file = join(app.dataDir, "bot.kbot");
    await invoke(b, "export_bot", { botId: src.id, path: file });
    const kbot = JSON.parse(readFileSync(file, "utf8"));
    t.keep("file connectors", JSON.stringify(kbot).match(/"connectors":\{[^}]*\}/)?.[0]);
    t.check("Given: the file says connectors.gmail true", /"connectors":\{"gmail":true\}/.test(JSON.stringify(kbot)));
    const imp = await invoke<{ bots?: { id: string }[] } & Record<string, unknown>>(b, "import_kbot", { file: kbot });
    t.keep("import result", imp);
    const bots = await invoke<Bot[]>(b, "list_bots");
    const imported = bots.find((x) => x.id !== src.id && x.name.startsWith("Exported bot")) as Bot;
    t.check("the bot was imported", !!imported, bots.map((x) => x.name));
    if (imported) {
      t.eq("imported with connectors.gmail true", imported.config.connectors?.gmail, true);
      await invoke(b, "skip_setup", { botId: imported.id }).catch(() => {});
      await openEdit(b, imported.name);
      const v = await editView(b);
      t.keep("edit", v);
      t.eq(`Edit shows on with "${NOT_SET_UP}"`, [v?.checked, v?.hint], ["true", NOT_SET_UP]);
      await closeEdit(b, false);
      const from = app.claudeCalls().length;
      await chat(b, imported, ASK);
      await chat(b, imported, `${ASK} again`);
      const runs = app.claudeCalls().slice(from).filter(isChatRun);
      t.check("no --mcp-config", runs.length === 2 && runs.every((a) => !a.includes("--mcp-config")), runs.length);
      const ms = await messages(b, imported.id);
      t.eq(`"${LINE_OFF}" once`, lines(ms, LINE_OFF), 1);
    }
  } finally {
    await app.close();
    await fake.close();
  }
  t.done();
});

test("G23-15 (P2): the Gmail tools server didn't start → one restart line, no server, the bot still answers", async () => {
  const t = new TC("G23-15");
  const fake = await startFakeGoogle();
  const app = await openApp(fake, { connect: true, env: { KBOT_E2E_MCP_FAIL: "1" } });
  try {
    const b = app.browser;
    const u = await call(b, "e2e_mcp_url");
    t.keep("e2e_mcp_url", u);
    t.check("Given: the server didn't start (e2e_mcp_url has no URL)", u.ok === undefined && !!u.err, u);
    const bot = await newBot(b, "Unavailable bot", { connectors: { gmail: true } });
    const from = app.claudeCalls().length;
    const r1 = await chat(b, bot, ASK);
    const r2 = await chat(b, bot, `${ASK} again`);
    const runs = app.claudeCalls().slice(from).filter(isChatRun);
    t.check("neither run has --mcp-config", runs.length === 2 && runs.every((a) => !a.includes("--mcp-config")), runs.length);
    const ms = await messages(b, bot.id);
    t.keep("messages", ms.map((m) => ({ type: m.type, text: m.text })));
    t.eq(`"${LINE_UNAVAILABLE}" exactly once`, lines(ms, LINE_UNAVAILABLE), 1);
    t.eq("no other Gmail line", gmailLines(ms).length, 1);
    t.eq(`both messages get "${NO_TOOLS}"`, [reply(r1), reply(r2)], [NO_TOOLS, NO_TOOLS]);
  } finally {
    await app.close();
    await fake.close();
  }
  t.done();
});
