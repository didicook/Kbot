// The AI chip in the team chat (TASK-002): the P1 cases of `e2e-cases.md`
// (TC-002-01 … TC-002-04), run on the desktop build with fake-claude.
//
// The chip is bound to the team's orchestrator (`team.leadId`): it shows the
// lead's AI, and a pick there saves to the lead's own config, which the next
// team plan runs on. Each case launches its own app in a new data folder and
// makes the team with `create_team` (lead "Lead", member "Member", neither
// with its own AI choice, so both follow Kbot Settings: Claude · Sonnet 5.5 ·
// Medium).
//
// The lead has no own chat in the UI (selecting it opens the team chat), so
// TC-002-02 checks the lead's chat through `send_message` / `get_messages`
// and the args of its turns in FAKE_CLAUDE_LOG. A planning call is the `-p`
// call whose `--json-schema` contains "tasks"; stock fake-claude answers it
// with the onboarding shape, so a plan posts nothing and TC-002-04 asserts
// the logged args only (A.7).
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Browser, launch, sidebarRow } from "./app.ts";

const TEAM = "QA Team";
const LEAD = "Lead";
const MEMBER = "Member";
const chip = 'button[aria-label^="AI:"]';
const teamBox = `textarea[placeholder="Message ${TEAM} · type @ to ask one member"]`;
const popover = `[role="dialog"][aria-label="AI for ${LEAD} (orchestrator)"]`;
const radio = (group: string, label: string) =>
  `//*[@role="radiogroup"][@aria-label="${group}"]/*[@role="radio"][contains(normalize-space(), "${label}")]`;
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const schemaOf = (args: string[]) => at(args, "--json-schema") ?? "";

/** Calls a Tauri command from the window; rejects with the command's error. */
async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
  const out = (await browser.execute(
    (cmd: string, args: object) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((value) => ({ value }))
        .catch((e) => ({ error: String(e) })),
    cmd,
    args,
  )) as { value?: T; error?: string };
  if (out.error !== undefined) throw new Error(out.error);
  return out.value as T;
}

/** F-DESK: a fresh app with FAKE_CLAUDE_LOG on, {Team} made, its team chat open. */
async function open() {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
  const log = join(dataDir, "claude-calls.jsonl");
  const prompts = join(dataDir, "claude-prompts.jsonl");
  const session = await launch(dataDir, { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_PROMPTS: prompts });
  const { browser } = session;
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
    const teamRow = `//nav//*[@role="button" or self::button][.//p[normalize-space()="${TEAM}"]]`;
    await browser.$(teamRow).waitForDisplayed({ timeout: 10_000 });
    await browser.$(teamRow).click();
    await browser.$(teamBox).waitForDisplayed({ timeout: 10_000 });
    const query = (sql: string, ...params: string[]) => {
      const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
      try {
        return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string>[];
      } finally {
        db.close();
      }
    };
    const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const calls = () => read(log) as string[][];
    return {
      browser,
      team,
      memberId: team.members[0],
      query,
      config: (botId: string) => query("SELECT config FROM bots WHERE id = ?", botId)[0].config,
      calls,
      /** The lead's planning calls, oldest first. */
      planCalls: () => calls().filter((a) => a[0] === "-p" && schemaOf(a).includes('"tasks"')),
      /** {args, prompt} of the planning calls, oldest first. */
      planPrompts: () => (read(prompts) as { args: string[]; prompt: string }[]).filter((p) => schemaOf(p.args).includes('"tasks"')),
      async close() {
        await session.close();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
}
type Ctx = Awaited<ReturnType<typeof open>>;

/** Waits until the chip reads `label` (its accessible name is "AI: <label>"). */
async function chipReads(browser: Browser, label: string) {
  await browser.waitUntil(async () => (await browser.$(chip).getAttribute("aria-label")) === `AI: ${label}`, {
    timeout: 5_000,
    timeoutMsg: `chip never read "${label}" (last: ${await browser.$(chip).getAttribute("aria-label")})`,
  });
}

async function openPopover(browser: Browser) {
  await browser.$(chip).click();
  await browser.$(popover).waitForDisplayed({ timeout: 5_000 });
}

/** The checked options' first lines in a radio group. */
const checked = (browser: Browser, group: string) =>
  browser.execute(
    (g: string) =>
      [...document.querySelectorAll(`[role="radiogroup"][aria-label="${g}"] [role="radio"][aria-checked="true"]`)].map((r) =>
        (r as HTMLElement).innerText.split("\n")[0].trim(),
      ),
    group,
  ) as Promise<string[]>;

const source = (browser: Browser) => browser.$('[data-testid="ai-source"]').getText();

/** Opens the popover and picks Opus 5.5, then High; the popover stays open after each pick. */
async function pickOpusHigh(browser: Browser) {
  await openPopover(browser);
  await browser.$(radio("Claude model", "Opus 5.5")).click();
  await chipReads(browser, "Claude · Opus 5.5 Medium");
  assert.equal(await browser.$(popover).isDisplayed(), true, "the popover stays open after Opus 5.5");
  await browser.$(radio("Reasoning effort", "High")).click();
  await chipReads(browser, "Claude · Opus 5.5 High");
  assert.equal(await browser.$(popover).isDisplayed(), true, "the popover stays open after High");
}

/** Sends `text` in the team chat and waits for the team run to end (Stop gone, Send back) after its planning call. */
async function sendAndWaitForPlan(c: Ctx, text: string) {
  const before = c.planCalls().length;
  await c.browser.$(teamBox).setValue(text);
  await c.browser.$('button[aria-label="Send"]').click();
  await c.browser.waitUntil(async () => c.planCalls().length > before, { timeout: 15_000, timeoutMsg: `no planning call for "${text}"` });
  await c.browser.$('button[aria-label="Stop"]').waitForExist({ reverse: true, timeout: 30_000 });
  await c.browser.$('button[aria-label="Send"]').waitForExist({ timeout: 5_000 });
}

/** Waits until the bot's own chat has a message containing `text`. */
async function waitForMessage(browser: Browser, botId: string, text: string) {
  await browser.waitUntil(async () => JSON.stringify(await invoke<unknown[]>(browser, "get_messages", { botId })).includes(text), {
    timeout: 15_000,
    timeoutMsg: `no "${text}" in ${botId}'s chat`,
  });
}

test("TC-002-01: the team chat chip shows the lead's AI and the orchestrator popover header", async () => {
  const c = await open();
  try {
    const { browser } = c;
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");
    assert.equal(await browser.$(chip).getAttribute("title"), "Claude · Sonnet 5.5 Medium");
    // On the toolbar row, right before Send.
    const row = (await browser.execute((sel: string) => {
      const c = document.querySelector(sel)!;
      const form = c.closest("form")!;
      const send = form.querySelector('button[aria-label="Send"]')!;
      const a = c.getBoundingClientRect();
      const s = send.getBoundingClientRect();
      return {
        buttons: [...form.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.innerText.trim()),
        before: a.right <= s.left,
        sameRow: Math.abs(a.top + a.height / 2 - (s.top + s.height / 2)) < 6,
      };
    }, chip)) as { buttons: string[]; before: boolean; sameRow: boolean };
    assert.equal(row.buttons[row.buttons.indexOf("AI: Claude · Sonnet 5.5 Medium") + 1], "Send");
    assert.ok(row.before && row.sameRow, "the chip sits right before Send on the same row");

    await openPopover(browser);
    const header = await browser.execute((sel: string) => (document.querySelector(sel)!.querySelector("p") as HTMLElement).innerText, popover);
    assert.equal(header, `AI for ${LEAD} (orchestrator)`);
    assert.equal(await source(browser), "Same as Kbot Settings");
    assert.deepEqual(await checked(browser, "Claude model"), ["Sonnet 5.5"]);
    assert.deepEqual(await checked(browser, "Reasoning effort"), ["Medium"]);
  } finally {
    await c.close();
  }
});

test("TC-002-02: Opus 5.5 · High picked in the team chat changes the lead's AI everywhere and keeps its conversation", async () => {
  const c = await open();
  try {
    const { browser } = c;
    const lead = c.team.leadId;
    const ownTurns = () => c.calls().filter((a) => a[0] === "-p" && !a.includes("--json-schema"));

    // The lead's own chat, seeded through the backend (it has no own chat in the UI).
    await invoke(browser, "send_message", { botId: lead, text: "hello lead" });
    await waitForMessage(browser, lead, "Fake reply to: hello lead");
    await browser.waitUntil(async () => !(await invoke<string[]>(browser, "running_bots")).includes(lead), { timeout: 10_000 });
    const [seed] = ownTurns();
    assert.deepEqual([at(seed, "--model"), at(seed, "--effort")], ["claude-sonnet-5-5", "medium"]);
    const before = await invoke<unknown[]>(browser, "get_messages", { botId: lead });

    await pickOpusHigh(browser);
    assert.equal(await source(browser), "This bot's own choice");

    // {Other}, then {Lead} in the sidebar: the team chat, with the new chip.
    await browser.keys("Escape");
    await browser.$(popover).waitForExist({ reverse: true });
    await browser.$(sidebarRow(MEMBER)).click();
    await browser.$(`textarea[placeholder="Message ${MEMBER}"]`).waitForDisplayed({ timeout: 5_000 });
    await browser.$(sidebarRow(LEAD)).click();
    await browser.$(teamBox).waitForDisplayed({ timeout: 5_000 });
    await chipReads(browser, "Claude · Opus 5.5 High");

    // More settings… → the lead's Edit › AI Provider.
    await openPopover(browser);
    await browser.$('//*[@role="dialog"]//button[normalize-space()="More settings…"]').click();
    await browser.$(`[role="dialog"][aria-label="Edit ${LEAD}"]`).waitForDisplayed({ timeout: 5_000 });
    const edit = (await browser.execute((name: string) => {
      const d = document.querySelector(`[role="dialog"][aria-label="Edit ${name}"]`)!;
      return {
        tab: [...d.querySelectorAll('[role="tab"][aria-selected="true"]')].map((t) => (t as HTMLElement).innerText.trim()),
        checked: [...d.querySelectorAll('[role="radio"][aria-checked="true"]')].map((r) => (r as HTMLElement).innerText.split("\n")[0].trim()),
      };
    }, LEAD)) as { tab: string[]; checked: string[] };
    assert.deepEqual(edit.tab, ["AI Provider"]);
    assert.deepEqual(edit.checked, ["Claude", "Opus 5.5", "High"]);

    // The lead's conversation is kept, and its next turn runs on Opus/High in the same session.
    assert.deepEqual(await invoke<unknown[]>(browser, "get_messages", { botId: lead }), before);
    await invoke(browser, "send_message", { botId: lead, text: "hello again" });
    await waitForMessage(browser, lead, "Fake reply to: hello again");
    const turns = ownTurns();
    assert.equal(turns.length, 2);
    assert.deepEqual([at(turns[1], "--model"), at(turns[1], "--effort")], ["claude-opus-5-5", "high"]);
    const session = at(turns[0], "--session-id") ?? at(turns[0], "--resume");
    assert.ok(session, "the first turn names its session");
    assert.equal(at(turns[1], "--resume"), session, "the next turn resumes the same conversation");
    assert.deepEqual((await invoke<unknown[]>(browser, "get_messages", { botId: lead })).slice(0, before.length), before);
  } finally {
    await c.close();
  }
});

test("TC-002-03: the pick is saved to the lead only; the member's config and chip are untouched", async () => {
  const c = await open();
  try {
    const { browser } = c;
    const memberBefore = c.config(c.memberId);
    const teamBefore = c.query("SELECT id, name, lead_id FROM teams");
    const membersBefore = c.query("SELECT id FROM bots WHERE team_id = ? AND id != ? ORDER BY id", c.team.id, c.team.leadId);

    await pickOpusHigh(browser);
    await browser.keys("Escape");
    await browser.waitUntil(async () => JSON.parse(c.config(c.team.leadId)).effort === "high", { timeout: 5_000 });

    const lead = JSON.parse(c.config(c.team.leadId));
    assert.equal(lead.model, "claude-opus-5-5");
    assert.equal(lead.effort, "high");
    assert.equal(c.config(c.memberId), memberBefore, "the member's config is byte-for-byte the same");
    assert.deepEqual(c.query("SELECT id, name, lead_id FROM teams"), teamBefore);
    assert.equal(teamBefore[0].lead_id, c.team.leadId);
    assert.deepEqual(c.query("SELECT id FROM bots WHERE team_id = ? AND id != ? ORDER BY id", c.team.id, c.team.leadId), membersBefore);

    await browser.$(sidebarRow(MEMBER)).click();
    await browser.$(`textarea[placeholder="Message ${MEMBER}"]`).waitForDisplayed({ timeout: 5_000 });
    await chipReads(browser, "Claude · Sonnet 5.5 Medium");
  } finally {
    await c.close();
  }
});

test("TC-002-04: the next team plan runs with the lead's new model and effort", async () => {
  const c = await open();
  try {
    const { browser } = c;
    await sendAndWaitForPlan(c, "plan task one");
    let plans = c.planCalls();
    assert.equal(plans.length, 1, "one planning call for the first request");
    assert.deepEqual([at(plans[0], "--model"), at(plans[0], "--effort")], ["claude-sonnet-5-5", "medium"]);

    await pickOpusHigh(browser);
    await browser.keys("Escape");
    await browser.$(popover).waitForExist({ reverse: true });

    await sendAndWaitForPlan(c, "plan task two");
    plans = c.planCalls();
    assert.equal(plans.length, 2);
    assert.deepEqual([at(plans[0], "--model"), at(plans[0], "--effort")], ["claude-sonnet-5-5", "medium"]);
    assert.deepEqual([at(plans[1], "--model"), at(plans[1], "--effort")], ["claude-opus-5-5", "high"]);
    // The second planning call is the one for "plan task two".
    const prompts = c.planPrompts();
    assert.ok(!prompts[0].prompt.includes("plan task two") && prompts[1].prompt.includes("plan task two"));
  } finally {
    await c.close();
  }
});
