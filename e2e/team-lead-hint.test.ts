// The isolation hint on a team lead's failure message (TASK-016): the desktop
// cases of `e2e-cases.md` (P1: TC-1, TC-2, TC-3, TC-5, TC-6; P2: TC-4, TC-7,
// TC-8), run on the desktop build with fake-claude.
//
// - Team T: each case launches its own app in a new data folder and makes a
//   team with `create_team` (lead "Lead", member "Member"). A new lead has MCP
//   servers & tools ON. "Tools off" is `update_bot_config` with
//   `extendedTools: false` (a lead has no Edit menu); its calls then carry
//   `--strict-mcp-config`, which the cases check to prove the switch took.
// - FAKE_CLAUDE_TEAM (fake-claude.ts) drives the lead's plan / review / reply
//   calls: `fail` makes that call exit 1 with "fake-claude: bad MCP config",
//   `hold` keeps it in flight until `holdFile` exists, so Stop can land on it.
// - Team chat messages come from `get_messages` with the team's id, and the
//   DOM text of <main> shows what the user sees.
//
// TC-7: a member failure in a *planned* run marks the task Blocked and the run
// waits for the user; "Member couldn't reply. Its chat has the details." is
// posted only on the @mention path. Both paths are checked: no hint in the
// team chat on either. TC-9 … TC-12 are Rust unit tests (agent.rs, claude.rs,
// teams.rs).
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Browser, launch } from "./app.ts";

// ---------- exact texts (e2e-cases.md) ----------
const TEAM = "T";
const LEAD = "Lead";
const MEMBER = "Member";
const HINT = "This bot uses your own Claude Code setup. Turn off MCP servers & tools in Edit › Agent Info to run it isolated.";
const HINT_START = "This bot uses your own";
const ERR = "Claude Code returned no answer. fake-claude: bad MCP config";
const MEMBER_LINE = "Member couldn't reply. Its chat has the details.";
const TASKS = [{ id: "1", member: MEMBER, title: "Do it", brief: "Say hi", after: [] }];

const teamBox = `textarea[placeholder="Message ${TEAM} · type @ to ask one member"]`;
const teamRow = `//nav//*[@role="button" or self::button][.//p[normalize-space()="${TEAM}"]]`;
const stopButton = 'button[aria-label="Stop"]';
const sendButton = 'button[aria-label="Send"]';
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const count = (s: string, sub: string) => s.split(sub).length - 1;

type LeadCall = "plan" | "review" | "reply" | "chat" | "other";
/** Which lead call a `-p` run is, by its `--json-schema` (as fake-claude tells them apart). */
function kindOf(args: string[]): LeadCall {
  const schema = at(args, "--json-schema") ?? "";
  if (!schema) return "chat";
  if (schema.includes('"tasks"')) return "plan";
  if (schema.includes('"verdict"')) return "review";
  if (schema.replace(/\s/g, "").includes('"required":["reply"]')) return "reply";
  return "other";
}

interface Msg {
  type: string;
  name?: string;
  text?: string;
  tasks?: { title: string; status: string; detail?: string }[];
}

/** Calls a Tauri command from the window; rejects with the command's error. */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  // Errors come back as `failed`: an `error` key would make WebDriver retry.
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: object) => Promise<unknown> } }).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((value) => ({ value }))
        .catch((e) => ({ failed: String(e) })),
    cmd,
    args,
  )) as { value?: T; failed?: string };
  if (out.failed !== undefined) throw new Error(out.failed);
  return out.value as T;
}

type Team = { tasks?: object[]; fail?: "plan" | "reply"; hold?: "plan" | "reply" };

/** A fresh app with Team T made (lead tools on unless `toolsOff`), FAKE_CLAUDE_TEAM set to `team`, its chat open. */
async function open(opts: { toolsOff?: boolean; team?: Team } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const log = join(dataDir, "claude-calls.jsonl");
  const teamFile = join(dataDir, "fake-team.json");
  const holdFile = join(dataDir, "release");
  const failStart = join(dataDir, "fail-start");
  const session = await launch(dataDir, { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_TEAM: teamFile, FAKE_CLAUDE_FAIL_START_FILE: failStart });
  const { browser } = session;
  const close = async () => {
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
  try {
    const team = await invoke<{ id: string; leadId: string; members: string[] }>(browser, "create_team", {
      team: {
        name: TEAM,
        purpose: "",
        color: "#1A73F0",
        leadName: LEAD,
        leadImage: "bot01",
        instructions: "Plan the work.",
        mode: "auto",
        members: [{ key: "m", botId: null, name: MEMBER, image: "bot02", role: "Helps" }],
        flow: { nodes: [], skipUnneeded: false },
      },
    });
    const bots = await invoke<{ id: string; config: Record<string, unknown> }[]>(browser, "list_bots");
    const lead = bots.find((b) => b.id === team.leadId)!;
    if (opts.toolsOff) {
      await invoke(browser, "update_bot_config", { botId: lead.id, config: { ...lead.config, extendedTools: false } });
    } else {
      assert.equal(lead.config.extendedTools, true, "a new lead has MCP servers & tools on");
    }
    if (opts.team) writeFileSync(teamFile, JSON.stringify({ ...opts.team, holdFile }));
    await browser.$(teamRow).waitForDisplayed({ timeout: 10_000 });
    await browser.$(teamRow).click();
    await browser.$(teamBox).waitForDisplayed({ timeout: 10_000 });

    const calls = () =>
      (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []).filter(
        (a) => a[0] === "-p",
      );
    const messages = () => invoke<Msg[]>(browser, "get_messages", { botId: team.id });
    const systemLines = async () => (await messages()).filter((m) => m.type === "system").map((m) => m.text ?? "");
    const c = {
      browser,
      team,
      teamFile,
      holdFile,
      failStart,
      messages,
      systemLines,
      plans: async () => (await messages()).filter((m) => m.type === "plan"),
      leadCalls: () => calls().map((a) => ({ kind: kindOf(a), strict: a.includes("--strict-mcp-config") })),
      mainText: () => browser.execute(() => (document.querySelector("main") as HTMLElement).innerText) as Promise<string>,
      async send(text: string) {
        await browser.$(teamBox).setValue(text);
        await browser.$(sendButton).click();
      },
      async waitCall(kind: LeadCall, n = 1, timeout = 20_000) {
        await browser.waitUntil(async () => calls().filter((a) => kindOf(a) === kind).length >= n, {
          timeout,
          timeoutMsg: `no ${kind} call #${n}`,
        });
      },
      /** The run is over (no Stop, Send back) and the team chat has a system line. */
      async waitEnded(timeout = 30_000) {
        await browser.$(stopButton).waitForExist({ reverse: true, timeout });
        await browser.$(sendButton).waitForExist({ timeout: 5_000 });
      },
      async waitSystemLine() {
        await browser.waitUntil(async () => (await systemLines()).length > 0, { timeout: 10_000, timeoutMsg: "no system line" });
      },
      /** The hint is in neither the DOM nor any team chat message. */
      async assertNoHint() {
        assert.equal(count(await c.mainText(), HINT_START), 0, "no hint in the DOM");
        assert.ok(!JSON.stringify(await messages()).includes(HINT_START), "no hint in the team chat messages");
      },
      close,
    };
    return c;
  } catch (e) {
    await close();
    throw e;
  }
}
type Case = Awaited<ReturnType<typeof open>>;

async function withTeam(opts: Parameters<typeof open>[0], body: (c: Case) => Promise<void>) {
  const c = await open(opts);
  try {
    await body(c);
  } finally {
    await c.close();
  }
}

/** The composer is usable again: a new request (no hold) is sent, planned and finished. */
async function composerWorks(c: Case) {
  assert.equal(await c.browser.$(teamBox).isEnabled(), true, "composer enabled");
  writeFileSync(c.teamFile, JSON.stringify({ tasks: [] }));
  const plansBefore = c.leadCalls().filter((l) => l.kind === "plan").length;
  await c.browser.$(teamBox).setValue("Next one");
  assert.equal(await c.browser.$(sendButton).isEnabled(), true, "Send enabled");
  await c.browser.$(sendButton).click();
  await c.waitCall("plan", plansBefore + 1);
  await c.waitEnded();
  await c.browser.waitUntil(async () => (await c.messages()).some((m) => m.type === "user" && m.text === "Next one"), { timeout: 5_000 });
}

// ---------- A. Final reply failure ----------

test("TC-1: lead's final reply fails with tools on → error line ends with the hint", () =>
  withTeam({ team: { tasks: TASKS, fail: "reply" } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("reply");
    await c.waitEnded();
    await c.waitSystemLine();
    const expected = `Lead couldn't write the reply: ${ERR}. ${HINT}`;
    const lines = await c.systemLines();
    assert.deepEqual(lines, [expected]);
    assert.ok(!lines[0].includes(".."), 'no ".."');
    const main = await c.mainText();
    assert.ok(main.includes(expected), "the line is shown");
    assert.equal(count(main, HINT_START), 1, "the hint is shown once");
    const [plan] = await c.plans();
    assert.equal(plan.tasks![0].title, "Do it");
    assert.equal(plan.tasks![0].status, "done");
    assert.match(main, /Do it[\s\S]*Done/, "the card shows Done");
    assert.ok(c.leadCalls().filter((l) => l.kind !== "chat").every((l) => !l.strict), "tools on: no --strict-mcp-config");
  }));

test("TC-2: lead's final reply fails with tools off → error line has no hint", () =>
  withTeam({ toolsOff: true, team: { tasks: TASKS, fail: "reply" } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("reply");
    await c.waitEnded();
    await c.waitSystemLine();
    const expected = `Lead couldn't write the reply: ${ERR}`;
    assert.deepEqual(await c.systemLines(), [expected]);
    const main = await c.mainText();
    assert.ok(main.includes(expected), "the line is shown");
    await c.assertNoHint();
    assert.equal((await c.plans())[0].tasks![0].status, "done");
    assert.match(main, /Do it[\s\S]*Done/, "the card shows Done");
    const lead = c.leadCalls().filter((l) => l.kind === "plan" || l.kind === "reply");
    assert.ok(lead.length >= 2 && lead.every((l) => l.strict), "tools off took effect: --strict-mcp-config");
  }));

// ---------- B. Planning failure ----------

test("TC-3: lead's planning fails with tools on → error plus hint, no plan card", () =>
  withTeam({ team: { tasks: TASKS, fail: "plan" } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("plan");
    await c.waitEnded();
    await c.waitSystemLine();
    const lines = await c.systemLines();
    assert.deepEqual(lines, [`${ERR}. ${HINT}`]);
    assert.ok(!lines[0].startsWith("Lead couldn't write the reply:"));
    assert.ok(!lines[0].includes(".."), 'no ".."');
    const main = await c.mainText();
    assert.equal(count(main, HINT_START), 1, "the hint is shown once");
    assert.deepEqual(await c.plans(), [], "no plan card");
    assert.ok(!main.includes("Do it"), "no plan card in the DOM");
  }));

test("TC-4: lead's planning fails with tools off → error only, no plan card", () =>
  withTeam({ toolsOff: true, team: { tasks: TASKS, fail: "plan" } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("plan");
    await c.waitEnded();
    await c.waitSystemLine();
    assert.deepEqual(await c.systemLines(), [ERR]);
    await c.assertNoHint();
    assert.deepEqual(await c.plans(), [], "no plan card");
    assert.ok(!(await c.mainText()).includes("Do it"), "no plan card in the DOM");
    assert.ok(c.leadCalls().filter((l) => l.kind === "plan").every((l) => l.strict), "tools off took effect: --strict-mcp-config");
  }));

// ---------- C. Stop is not a failure ----------

test('TC-5: stopping the team while the lead is planning shows only "Stopped"', () =>
  withTeam({ team: { hold: "plan" } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("plan");
    await c.browser.$(stopButton).waitForDisplayed({ timeout: 5_000 });
    await c.browser.pause(300);
    await c.browser.$(stopButton).click();
    await c.waitEnded();
    await c.waitSystemLine();
    const lines = await c.systemLines();
    assert.deepEqual(lines, ["Stopped"]);
    const main = await c.mainText();
    for (const w of ["couldn't write the reply", "returned no answer", HINT_START]) {
      assert.deepEqual([...lines, main].filter((t) => t.includes(w)), [], `nothing contains "${w}"`);
    }
    assert.deepEqual(await c.plans(), [], "no plan card");
    assert.ok(!existsSync(c.holdFile), "the hold was never released: Stop ended the call");
    await composerWorks(c);
  }));

test('TC-6: stopping the team while the lead writes the final reply shows only "Stopped"', () =>
  withTeam({ team: { tasks: TASKS, hold: "reply" } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("reply");
    await c.browser.waitUntil(async () => (await c.plans())[0]?.tasks?.[0]?.status === "done", { timeout: 10_000, timeoutMsg: "task not done" });
    await c.browser.$('//main//*[normalize-space()="Done"]').waitForDisplayed({ timeout: 5_000 });
    await c.browser.pause(300);
    assert.ok(await c.browser.$(stopButton).isDisplayed(), "the lead is still writing the reply");
    await c.browser.$(stopButton).click();
    await c.waitEnded();
    await c.waitSystemLine();
    const lines = await c.systemLines();
    assert.deepEqual(lines, ["Stopped"]);
    const main = await c.mainText();
    for (const w of ["couldn't write the reply", HINT_START]) {
      assert.deepEqual([...lines, main].filter((t) => t.includes(w)), [], `nothing contains "${w}"`);
    }
    assert.ok(!existsSync(c.holdFile), "the hold was never released: Stop ended the call");
    await composerWorks(c);
  }));

// ---------- D. No regressions ----------

test("TC-7: a member's failure shows no hint in the team chat (planned run → Blocked; @mention → member line)", () =>
  withTeam({ team: { tasks: TASKS } }, async (c) => {
    // (a) Planned run whose Member chat run fails to start: the task is Blocked and the run waits.
    writeFileSync(c.failStart, "");
    await c.send("Hello team");
    await c.browser.waitUntil(async () => (await c.plans())[0]?.tasks?.[0]?.status === "blocked", {
      timeout: 15_000,
      timeoutMsg: "task never Blocked",
    });
    assert.equal((await c.plans())[0].tasks![0].detail, "Member ran into an error. Retry, skip or stop?");
    await c.browser.$('//main//button[normalize-space()="Skip"]').waitForDisplayed({ timeout: 5_000 });
    await c.assertNoHint();
    // Skip ends the run: the lead writes its reply; still no hint.
    await c.browser.$('//main//button[normalize-space()="Skip"]').click();
    await c.waitCall("reply");
    await c.waitEnded();
    await c.browser.waitUntil(async () => (await c.messages()).some((m) => m.type === "agent" && m.text === "Fake team reply."), { timeout: 10_000 });
    await c.assertNoHint();

    // (b) @mention whose Member run fails to start: the short member line, no hint.
    writeFileSync(c.failStart, "");
    await c.send("@Member hi there");
    await c.browser.waitUntil(async () => (await c.systemLines()).includes(MEMBER_LINE), { timeout: 15_000, timeoutMsg: "no member line" });
    await c.waitEnded();
    assert.ok((await c.mainText()).includes(MEMBER_LINE), "the member line is shown");
    await c.assertNoHint();
  }));

test("TC-8: a successful team run shows no hint anywhere", () =>
  withTeam({ team: { tasks: TASKS } }, async (c) => {
    await c.send("Hello team");
    await c.waitCall("reply");
    await c.waitEnded();
    await c.browser.waitUntil(async () => (await c.messages()).some((m) => m.type === "agent" && m.text === "Fake team reply."), { timeout: 10_000 });
    const main = await c.mainText();
    assert.match(main, /Lead\s*\n\s*Fake team reply\./, "shown as a message from Lead");
    const lines = await c.systemLines();
    for (const w of ["couldn't", "returned no answer", HINT_START]) {
      assert.deepEqual([...lines, main].filter((t) => t.includes(w)), [], `nothing contains "${w}"`);
    }
    assert.equal((await c.plans())[0].tasks![0].status, "done");
  }));
