// Migration 0012 drops the unused `bots.memory_from` column (TASK-017): the
// desktop cases of `e2e-cases.md` (P1: TC-1, TC-2, TC-3, TC-4, TC-6; P2: TC-5,
// TC-7), run on the desktop build.
//
// - FX-FRESH is an empty data dir. FX-0011 (`seed0011`, migration-fixtures.ts)
//   is a `kbot.db` at migration 0011 with QA Alpha (memory_from set, pinned,
//   tag qa-tag, Memory and MCP servers & tools on, 2 messages, the first an
//   onboarding one) and QA Beta (memory_from NULL, both switches off).
// - Each case launches its own app in a new data dir. The seeding connection
//   is closed before launch; the DB is read (read-only) after the app quits.
// - TC-4 "shown as pinned": the desktop sidebar has no pinned marker and
//   sorts by latest activity only, so `pinned` is checked on what the UI
//   receives (`list_bots`).
// - TC-8, TC-9 and TC-10 are Rust unit tests / code checks
//   (store::tests::migration_0010_marks_what_memory_from_left_out,
//   migrate::tests::applies_all_migrations_once,
//   store::tests::migration_0012_drops_memory_from_on_an_upgraded_db).
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type Browser, contextMenu, createBot, launch, send, sidebarRow, waitForRunEnd, waitForText } from "./app.ts";
import { FX, appliedMigrations, columns, dataSnapshot, seed0011, withDb } from "./migration-fixtures.ts";

// Every migration on this branch; 0013 (connectors, TASK-018) and 0014
// (bots.gmail_after, TASK-021) run after 0012 on the same launch.
const ALL_VERSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

const NEW = 'button[aria-label="New"]';
const dialog = '//*[@role="dialog"][starts-with(@aria-label, "Edit ")]';
const tab = (name: string) => `${dialog}//button[@role="tab"][contains(., "${name}")]`;
const toolsSwitch = `${dialog}//label[contains(normalize-space(), "MCP servers & tools")]//button[@role="switch"]`;
const memorySwitch = `${dialog}//*[@role="tabpanel"][@aria-label="Memory"]//button[@role="switch"]`;
const log = '//*[@role="log"][@aria-label="Messages"]';

interface Bot {
  id: string;
  name: string;
  pinned: boolean;
  config: { memory?: boolean; extendedTools?: boolean };
}
interface Message {
  type: string;
  text: string;
}

/** A new data dir for this case, removed when it ends. */
function dataDirFor(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kbot-e2e-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Launches on `dataDir` and waits for the main window (sidebar New button). */
async function open(dataDir: string, env: Record<string, string> = {}) {
  const session = await launch(dataDir, env);
  try {
    await session.browser.$(NEW).waitForDisplayed({ timeout: 15_000 });
    assert.equal(await migrationErrorShown(session.browser), false, 'no "database migration failed" error');
  } catch (e) {
    await session.close();
    throw e;
  }
  return session;
}

const migrationErrorShown = (browser: Browser): Promise<boolean> =>
  browser.execute(() => /migration failed/i.test(document.body.innerText));

async function invoke<T>(browser: Browser, cmd: string, args: object = {}): Promise<T> {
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

/** The QA bots in the sidebar, top to bottom. */
const sidebarNames = (browser: Browser): Promise<string[]> =>
  browser.execute(() =>
    [...document.querySelectorAll("nav button")]
      .map((b) => b.querySelector("p")?.textContent?.trim() ?? "")
      .filter((n) => n.startsWith("QA ")),
  );

/** The tag pills on a bot's sidebar row. */
const rowTags = (browser: Browser, name: string): Promise<string[]> =>
  browser.execute((xpath: string) => {
    const row = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue as HTMLElement | null;
    return row ? [...row.querySelectorAll('ul[aria-label="Tags"] li')].map((l) => l.textContent?.trim() ?? "") : ["<no row>"];
  }, sidebarRow(name));

/** Opens Edit for `name`, reads both switches, and cancels. */
async function switches(browser: Browser, name: string) {
  await contextMenu(browser, name, "Edit");
  await browser.$(dialog).waitForDisplayed();
  await browser.$(tab("Agent Info")).click();
  const tools = await browser.$(toolsSwitch).getAttribute("aria-checked");
  await browser.$(tab("Memory")).click();
  await browser.$(memorySwitch).waitForDisplayed();
  const memory = await browser.$(memorySwitch).getAttribute("aria-checked");
  await browser.$(`${dialog}//button[normalize-space()="Cancel"]`).click();
  await browser.$(dialog).waitForExist({ reverse: true });
  return { memory, tools };
}

const migrationRows = (dataDir: string) =>
  withDb(dataDir, (db) => db.prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").all());

test("TC-1: first launch on an empty data dir creates a schema without memory_from", async (t) => {
  const dataDir = dataDirFor(t);
  assert.equal(existsSync(join(dataDir, "kbot.db")), false, "Given: no kbot.db");

  const session = await open(dataDir);
  await session.close();

  assert.equal(existsSync(join(dataDir, "kbot.db")), true, "kbot.db exists");
  withDb(dataDir, (db) => {
    assert.ok(!columns(db, "bots").includes("memory_from"), `bots columns: ${columns(db, "bots")}`);
    const applied = appliedMigrations(db);
    assert.deepEqual(
      applied.map(([v]) => v),
      ALL_VERSIONS,
      "versions 1..13 once each",
    );
    assert.deepEqual(
      applied.find(([v]) => v === 12),
      [12, "drop_memory_from"],
    );
  });
});

test("TC-2: upgrading a 0011 database drops memory_from and records version 12", async (t) => {
  const dataDir = dataDirFor(t);
  seed0011(dataDir);
  withDb(dataDir, (db) => {
    assert.ok(columns(db, "bots").includes("memory_from"), "Given: memory_from present");
    assert.deepEqual(db.prepare("SELECT name, memory_from FROM bots ORDER BY name").all().map((r) => [r.name, r.memory_from]), [
      [FX.alpha.name, FX.memoryFrom],
      [FX.beta.name, null],
    ]);
    assert.deepEqual(
      appliedMigrations(db).map(([v]) => v),
      ALL_VERSIONS.slice(0, 11),
      "Given: MAX(version) = 11",
    );
  });

  const session = await open(dataDir);
  await session.close();

  withDb(dataDir, (db) => {
    assert.ok(!columns(db, "bots").includes("memory_from"), `bots columns: ${columns(db, "bots")}`);
    const applied = appliedMigrations(db);
    assert.equal(applied.length, ALL_VERSIONS.length);
    assert.deepEqual(
      applied.find(([v]) => v === 12),
      [12, "drop_memory_from"],
    );
  });
});

test("TC-3: upgrading a 0011 database keeps every other bot and message value", async (t) => {
  const dataDir = dataDirFor(t);
  seed0011(dataDir);
  const before = withDb(dataDir, dataSnapshot);

  const session = await open(dataDir);
  // No interaction; give startup work (badge restore, scheduler tick) a moment.
  await session.browser.pause(1_500);
  await session.close();

  const after = withDb(dataDir, dataSnapshot);
  // 0014 (TASK-021) adds bots.gmail_after: NULL (never searched) for every existing bot.
  assert.deepEqual(
    after.bots.map((b: { gmail_after?: unknown }) => b.gmail_after),
    before.bots.map(() => null),
    "gmail_after added, NULL",
  );
  assert.deepEqual(
    after.bots.map(({ gmail_after: _, ...rest }: Record<string, unknown>) => rest),
    before.bots,
    "bots rows (every column but memory_from and the new gmail_after)",
  );
  assert.equal(after.bots.length, 2);
  assert.deepEqual(after.tags, before.tags, "tag rows");
  const tagsOf = (id: string) => after.tags.filter((r: { bot_id: string }) => r.bot_id === id).map((r: { name: string }) => r.name);
  assert.deepEqual(tagsOf(FX.alpha.id), [FX.tag.name]);
  assert.deepEqual(tagsOf(FX.beta.id), []);
  assert.deepEqual(after.messages, before.messages, "messages rows incl. onboarding");
  assert.deepEqual(
    after.messages.map((m: { id: string; onboarding: number }) => [m.id, m.onboarding]),
    [
      ["qa-alpha-m1", 1],
      ["qa-alpha-m2", 0],
    ],
  );
});

test("TC-4: seeded bots load in the sidebar with their settings after upgrade", async (t) => {
  const dataDir = dataDirFor(t);
  seed0011(dataDir);

  const session = await open(dataDir);
  try {
    const { browser } = session;
    await browser.$(sidebarRow(FX.alpha.name)).waitForDisplayed();
    await browser.$(sidebarRow(FX.beta.name)).waitForDisplayed();
    const names = await sidebarNames(browser);
    assert.ok(names.includes(FX.alpha.name) && names.includes(FX.beta.name), `sidebar: ${names}`);
    // Pinned as the UI receives it (the sidebar shows no pinned marker).
    const bots = await invoke<Bot[]>(browser, "list_bots");
    assert.deepEqual(
      bots
        .filter((b) => b.name.startsWith("QA "))
        .map((b) => [b.name, b.pinned])
        .sort(),
      [
        [FX.alpha.name, true],
        [FX.beta.name, false],
      ],
    );
    assert.deepEqual(await rowTags(browser, FX.alpha.name), [FX.tag.name]);
    assert.deepEqual(await rowTags(browser, FX.beta.name), []);

    assert.deepEqual(await switches(browser, FX.alpha.name), { memory: "true", tools: "true" }, "QA Alpha Edit");
    assert.deepEqual(await switches(browser, FX.beta.name), { memory: "false", tools: "false" }, "QA Beta Edit");

    await browser.$(sidebarRow(FX.alpha.name)).click();
    await browser.$(log).waitForDisplayed();
    await waitForText(browser, FX.alpha.answer);
    const text = await browser.$(log).getText();
    const q = text.indexOf(FX.alpha.question);
    assert.ok(q >= 0 && text.indexOf(FX.alpha.answer) > q, `chat shows question then answer: ${text.slice(0, 300)}`);
    const messages = await invoke<Message[]>(browser, "get_messages", { botId: FX.alpha.id });
    assert.deepEqual(
      messages.map((m) => [m.type, m.text]),
      [
        ["user", FX.alpha.question],
        ["agent", FX.alpha.answer],
      ],
    );
  } finally {
    await session.close();
  }
});

test("TC-5: relaunching an upgraded database does not re-run the drop", async (t) => {
  const dataDir = dataDirFor(t);
  seed0011(dataDir);

  let session = await open(dataDir);
  await session.close();
  const first = migrationRows(dataDir);
  assert.equal(first.length, ALL_VERSIONS.length);

  session = await open(dataDir);
  try {
    await session.browser.$(sidebarRow(FX.alpha.name)).waitForDisplayed();
    await session.browser.$(sidebarRow(FX.beta.name)).waitForDisplayed();
  } finally {
    await session.close();
  }
  const second = migrationRows(dataDir);
  assert.equal(second.filter((r) => r.version === 12).length, 1, "version 12 once");
  // Same rows, incl. version 12's applied_at: 0012 did not run again.
  assert.deepEqual(second, first);
});

test("TC-6: create a bot and change Memory / MCP toggles on an upgraded database; values survive relaunch", async (t) => {
  const dataDir = dataDirFor(t);
  seed0011(dataDir);

  let session = await open(dataDir);
  try {
    const { browser } = session;
    await createBot(browser, "QA Gamma");
    await waitForText(browser, "Hi, I'm QA Gamma!");

    await contextMenu(browser, FX.beta.name, "Edit");
    await browser.$(dialog).waitForDisplayed();
    await browser.$(tab("Agent Info")).click();
    await browser.$(toolsSwitch).click();
    await browser.$(tab("Memory")).click();
    await browser.$(memorySwitch).waitForDisplayed();
    await browser.$(memorySwitch).click();
    assert.equal(await browser.$(memorySwitch).getAttribute("aria-checked"), "true", "Memory ON before Save");
    await browser.$(`${dialog}//button[normalize-space()="Save"]`).click();
    await browser.$(dialog).waitForExist({ reverse: true });
    const beta = (await invoke<Bot[]>(browser, "list_bots")).find((b) => b.name === FX.beta.name);
    assert.deepEqual([beta?.config.memory, beta?.config.extendedTools], [true, true], "QA Beta saved");
  } finally {
    await session.close();
  }

  session = await open(dataDir);
  try {
    const { browser } = session;
    for (const name of [FX.alpha.name, FX.beta.name, "QA Gamma"]) await browser.$(sidebarRow(name)).waitForDisplayed();
    assert.deepEqual(await switches(browser, FX.beta.name), { memory: "true", tools: "true" }, "QA Beta Edit after relaunch");
    assert.deepEqual(await switches(browser, FX.alpha.name), { memory: "true", tools: "true" }, "QA Alpha Edit after relaunch (untouched)");
  } finally {
    await session.close();
  }

  withDb(dataDir, (db) => {
    const rows = db
      .prepare("SELECT name, config FROM bots ORDER BY name")
      .all()
      .map((r) => {
        const config = JSON.parse(String(r.config));
        return [r.name, config.memory, config.extendedTools];
      });
    assert.deepEqual(rows.slice(0, 2), [
      [FX.alpha.name, true, true],
      [FX.beta.name, true, true],
    ]);
    assert.equal(rows[2]?.[0], "QA Gamma");
    assert.ok(!columns(db, "bots").includes("memory_from"));
  });
});

test("TC-7: chatting with a seeded bot works after upgrade", async (t) => {
  const dataDir = dataDirFor(t);
  seed0011(dataDir);
  const calls = join(dataDir, "claude-calls.jsonl");

  const session = await open(dataDir, { FAKE_CLAUDE_LOG: calls });
  try {
    const { browser } = session;
    await browser.$(sidebarRow(FX.alpha.name)).click();
    await waitForText(browser, FX.alpha.answer);
    await send(browser, FX.alpha.name, "TASK-017 ping");
    await waitForText(browser, "Fake reply to: TASK-017 ping", 20_000);
    await waitForRunEnd(browser, 20_000);

    const messages = await invoke<Message[]>(browser, "get_messages", { botId: FX.alpha.id });
    assert.equal(messages.length, 4, JSON.stringify(messages.map((m) => [m.type, m.text])));
    assert.deepEqual(
      messages.slice(0, 3).map((m) => [m.type, m.text]),
      [
        ["user", FX.alpha.question],
        ["agent", FX.alpha.answer],
        ["user", "TASK-017 ping"],
      ],
    );
    assert.equal(messages[3].type, "agent");
    assert.ok(messages[3].text.startsWith("Fake reply to: TASK-017 ping"), messages[3].text);

    const text = await browser.$(log).getText();
    const answer = text.indexOf(FX.alpha.answer);
    const ping = text.indexOf("TASK-017 ping");
    assert.ok(answer >= 0 && ping > answer && text.indexOf("Fake reply to: TASK-017 ping") > ping, "UI order: seeded answer, ping, reply");
    const alerts = await browser.execute(() => document.querySelectorAll('[role="alert"]').length);
    assert.equal(alerts, 0, "no error banner");
  } finally {
    await session.close();
  }
  const chats = readFileSync(calls, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[])
    .filter((a) => a[0] === "-p" && !a.includes("--json-schema"));
  assert.equal(chats.length, 1, "one chat turn");
});
