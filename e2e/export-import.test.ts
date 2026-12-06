// Export and import against the real app's Rust commands and SQLite. WebDriver
// can't answer the native save and open dialogs (and the page won't let them be
// stubbed), so the tests run the commands the UI calls once a path is picked.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, createBot, launch, sidebarRow } from "./app.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** Runs a Rust command from the page. */
function invoke<T>(browser: Browser, cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return browser.executeAsync(
    (cmd, args, done) => {
      // biome-ignore lint: the Tauri global has no types here.
      (window as any).__TAURI_INTERNALS__
        .invoke(cmd, args)
        .then((v: unknown) => done({ v }), (e: unknown) => done({ e: String(e) }));
    },
    cmd,
    args,
  ).then((r) => {
    const res = r as { v?: T; e?: string };
    if (res.e !== undefined) throw new Error(res.e);
    return res.v as T;
  });
}

const rows = async (browser: Browser, name: string) => (await browser.$$(sidebarRow(name))).length;

/** Opens the row's context menu and returns its item labels; Escape closes it. */
async function menuItems(browser: Browser, name: string) {
  await browser.execute((xpath) => {
    const row = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null)
      .singleNodeValue as HTMLElement;
    const r = row.getBoundingClientRect();
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: r.left + 40, clientY: r.top + 20 }),
    );
  }, sidebarRow(name));
  await browser.$('[role="menu"]').waitForDisplayed();
  const items = await browser.execute(() =>
    [...document.querySelectorAll('[role="menu"] button')].map((b) => (b.textContent ?? "").trim()),
  );
  await browser.keys("Escape");
  await browser.$('[role="menu"]').waitForExist({ reverse: true });
  return items;
}

test("an exported bot comes back with its settings after import", async () => {
  const file = join(dataDir, "Share Bot.json");
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    await createBot(browser, "Share Bot", "bot05");
    const [bot] = await invoke<{ id: string; config: Record<string, unknown> }[]>(browser, "list_bots");
    await invoke(browser, "update_bot_config", {
      botId: bot.id,
      config: { ...bot.config, description: "Writes the weekly notes", instructions: "Be brief.", webAccess: true },
    });

    assert.ok((await menuItems(browser, "Share Bot")).includes("Export…"), "bot menu has Export…");
    assert.equal(await invoke(browser, "export_file_name", { id: bot.id }), "Share Bot.json");
    await invoke(browser, "export_bot", { botId: bot.id, path: file });
    const exported = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(exported.format, "kbot");
    assert.equal(exported.version, 1);
    assert.equal(exported.kind, "agent");
    assert.equal(exported.agent.name, "Share Bot");
    assert.equal(exported.agent.config.instructions, "Be brief.");
    assert.equal(exported.agent.config.webAccess, true);

    // The preview the confirm dialog shows; nothing is made until import.
    const preview = await invoke<{ kind: string; name: string; agents: { about: string; webAccess: boolean }[] }>(
      browser,
      "preview_import",
      { path: file },
    );
    assert.equal(preview.kind, "agent");
    assert.equal(preview.name, "Share Bot");
    assert.equal(preview.agents[0].about, "Writes the weekly notes");
    assert.equal(preview.agents[0].webAccess, true);
    assert.equal(await rows(browser, "Share Bot"), 1, "nothing made by the preview");

    await invoke(browser, "import_file", { path: file });
    const after = await invoke<{ config: { description: string; instructions: string; webAccess: boolean } }[]>(browser, "list_bots");
    assert.deepEqual(
      after.map((b) => [b.config.description, b.config.instructions, b.config.webAccess]),
      [["Writes the weekly notes", "Be brief.", true], ["Writes the weekly notes", "Be brief.", true]],
    );
    await browser.waitUntil(async () => (await rows(browser, "Share Bot")) === 2, { timeout: 5_000 });
  } finally {
    await session.close();
  }

  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    const bots = db.prepare("SELECT id, name, icon FROM bots ORDER BY rowid").all();
    assert.equal(bots.length, 2);
    assert.notEqual(bots[0].id, bots[1].id);
    assert.deepEqual(bots.map((b) => [b.name, b.icon]), [["Share Bot", "bot05"], ["Share Bot", "bot05"]]);
  } finally {
    db.close();
  }
});

test("an exported team comes back with its orchestrator, members and roles", async () => {
  const file = join(dataDir, "Docs Team.json");
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    await invoke(browser, "create_team", {
      team: {
        name: "Docs Team",
        purpose: "Keeps the docs current",
        color: "#16B364",
        leadName: "Docs Lead",
        leadImage: "bot01",
        instructions: "Split the work.",
        mode: "auto",
        members: [
          { key: "w", botId: null, name: "Writer", image: "bot02", role: "Writes drafts" },
          { key: "r", botId: null, name: "Reviewer", image: "bot03", role: "Checks drafts" },
        ],
        flow: { nodes: [], skipUnneeded: false },
      },
    });
    const [team] = await invoke<{ id: string }[]>(browser, "list_teams");
    await invoke(browser, "export_team", { teamId: team.id, path: file });

    const exported = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(exported.kind, "team");
    assert.equal(exported.team.name, "Docs Team");
    assert.equal(exported.team.lead.name, "Docs Lead");
    assert.deepEqual(
      exported.team.members.map((m: { role: string; agent: { name: string } }) => [m.agent.name, m.role]).sort(),
      [["Reviewer", "Checks drafts"], ["Writer", "Writes drafts"]],
    );

    const preview = await invoke<{ kind: string; agents: { name: string }[] }>(browser, "preview_import", { path: file });
    assert.equal(preview.kind, "team");
    assert.deepEqual(preview.agents.map((a) => a.name).sort(), ["Docs Lead", "Reviewer", "Writer"]);

    await invoke(browser, "import_file", { path: file });
    const teams = await invoke<{ name: string; purpose: string; color: string; members: { role: string }[] }[]>(
      browser,
      "list_teams",
    );
    assert.equal(teams.length, 2);
    for (const t of teams) {
      assert.equal(t.name, "Docs Team");
      assert.equal(t.purpose, "Keeps the docs current");
      assert.equal(t.color, "#16B364");
    }
    await browser.waitUntil(async () => (await rows(browser, "Writer")) === 2, { timeout: 5_000 });
  } finally {
    await session.close();
  }
});

test("a file that isn't a Kbot export is refused", async () => {
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    const file = join(dataDir, "package.json");
    writeFileSync(file, '{"name":"not kbot"}');
    await assert.rejects(invoke(browser, "preview_import", { path: file }));
    assert.deepEqual(await invoke(browser, "list_bots"), []);
  } finally {
    await session.close();
  }
});
