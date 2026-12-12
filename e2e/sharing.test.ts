// Sharing: an agent or team is exported to a .json file and imported back as
// new bots. The save/open dialogs are native, so the test calls the commands
// behind them (the paths they would return) and checks the file, the
// database and the sidebar.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Browser, launch, sidebarRow } from "./app.ts";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const query = (sql: string, ...params: string[]) => {
  const db = new DatabaseSync(join(dataDir, "kbot.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, string>[];
  } finally {
    db.close();
  }
};

/** Calls a Tauri command from the window; resolves {error} when it fails. */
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

test("an agent is exported to a file and imported as a new bot with its settings and tags", async () => {
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    const bot = await invoke<{ id: string; config: Record<string, unknown> }>(browser, "create_bot", { name: "Planner", image: "bot01" });
    await invoke(browser, "skip_setup", { botId: bot.id });
    await invoke(browser, "update_bot_config", {
      botId: bot.id,
      config: {
        ...bot.config,
        description: "Plans the week",
        instructions: "Make a plan every Monday.",
        webAccess: true,
        effort: "high",
        workspaceFolders: [dataDir, "/no/such/folder"],
        schedule: { time: "09:00", days: ["mon"], everyMinutes: null, date: null, monthly: false },
      },
    });
    await invoke(browser, "create_tag", { name: "Work", botId: bot.id });

    const path = join(dataDir, "Planner.kbot-agent.json");
    await invoke(browser, "export_bot", { botId: bot.id, path });
    const file = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(file.format, "kbot");
    assert.equal(file.version, 1);
    assert.equal(file.kind, "agent");
    assert.equal(file.agent.name, "Planner");
    assert.equal(file.agent.config.description, "Plans the week");
    assert.equal(file.agent.config.instructions, "Make a plan every Monday.");
    assert.equal(file.agent.config.webAccess, true);
    assert.deepEqual(file.agent.tags.map((t: { name: string }) => t.name), ["Work"]);
    assert.equal(JSON.stringify(file).includes(bot.id), false, "ids stay out of shared files");

    // Someone renames it before importing; it's plain JSON.
    file.agent.name = "Planner Copy";
    writeFileSync(path, JSON.stringify(file));
    const preview = await invoke<{ file: unknown; missingFolders: string[] }>(browser, "read_import", { path });
    assert.deepEqual(preview.missingFolders, ["/no/such/folder"]);
    const result = await invoke<{ id: string; botIds: string[]; teamId: string | null }>(browser, "import_kbot", { file: preview.file });
    assert.equal(result.teamId, null);
    await browser.$(sidebarRow("Planner Copy")).waitForDisplayed({ timeout: 5_000 });

    const [copy] = query("SELECT id, config, setup_state FROM bots WHERE name = 'Planner Copy'");
    assert.equal(copy.id, result.id);
    const config = JSON.parse(copy.config);
    assert.equal(config.instructions, "Make a plan every Monday.");
    assert.equal(config.effort, "high");
    assert.deepEqual(config.workspaceFolders, [dataDir], "folders not on this computer are left out");
    // The tag of the same name is reused, not made twice.
    assert.equal(query("SELECT id FROM tags").length, 1);
    assert.equal(query("SELECT bot_id FROM bot_tags").length, 2);

    // A file that isn't one is refused before anything is made.
    const bad = join(dataDir, "bad.json");
    writeFileSync(bad, JSON.stringify({ hello: "world" }));
    await assert.rejects(invoke(browser, "read_import", { path: bad }), /isn't a Kbot agent or team file/);
    writeFileSync(bad, JSON.stringify({ ...file, version: 99 }));
    await assert.rejects(invoke(browser, "read_import", { path: bad }), /newer version of Kbot/);
    assert.equal(query("SELECT id FROM bots").length, 2);
  } finally {
    await session.close();
  }
});

test("a team is exported with its orchestrator, members, roles and flow, and imported as a new team", async () => {
  const session = await launch(dataDir);
  try {
    const { browser } = session;
    const node = (id: string, memberId: string, step: number, after: string[], task: string) => ({
      id,
      memberId,
      step,
      after,
      task,
      runs: 1,
      stopEarly: true,
      gets: "results",
      onFail: "ask",
    });
    const team = await invoke<{ id: string }>(browser, "create_team", {
      team: {
        name: "Newsroom",
        purpose: "Writes the weekly newsletter",
        color: "#7C3AED",
        leadName: "Editor",
        leadImage: "bot01",
        instructions: "Keep it short.",
        mode: "flow",
        members: [
          { key: "w", botId: null, name: "Writer", image: "bot02", role: "Writes drafts" },
          { key: "c", botId: null, name: "Checker", image: "bot03", role: "Checks facts" },
        ],
        flow: { nodes: [node("n1", "w", 0, [], "Draft it"), node("n2", "c", 1, ["n1"], "Check it")], skipUnneeded: false },
      },
    });
    // Bots made from a team start with web search and MCP servers & tools on.
    const made = query("SELECT name, config FROM bots WHERE team_id = ? ORDER BY name", team.id);
    assert.deepEqual(
      made.map((b) => b.name),
      ["Checker", "Editor", "Writer"],
    );
    for (const b of made) {
      const config = JSON.parse(b.config);
      assert.equal(config.webAccess, true, `${b.name} searches the web`);
      assert.equal(config.extendedTools, true, `${b.name} uses the user's tools`);
    }

    const path = join(dataDir, "Newsroom.kbot-team.json");
    await invoke(browser, "export_team", { teamId: team.id, path });
    const file = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(file.kind, "team");
    assert.equal(file.team.name, "Newsroom");
    assert.equal(file.team.lead.name, "Editor");
    assert.equal(file.team.lead.config.instructions, "Keep it short.");
    assert.deepEqual(
      file.team.members.map((m: { role: string; agent: { name: string } }) => [m.agent.name, m.role]),
      [
        ["Writer", "Writes drafts"],
        ["Checker", "Checks facts"],
      ],
    );
    const keys = file.team.members.map((m: { key: string }) => m.key);
    assert.deepEqual(file.team.flow.nodes.map((n: { memberId: string }) => n.memberId), keys);

    file.team.name = "Newsroom 2";
    writeFileSync(path, JSON.stringify(file));
    const preview = await invoke<{ file: unknown }>(browser, "read_import", { path });
    const result = await invoke<{ id: string; botIds: string[]; teamId: string }>(browser, "import_kbot", { file: preview.file });
    assert.equal(result.teamId, result.id);
    assert.equal(result.botIds.length, 3);
    await browser.$('//p[normalize-space()="Newsroom 2"]').waitForDisplayed({ timeout: 5_000 });

    const [row] = query("SELECT lead_id, mode, flow FROM teams WHERE name = 'Newsroom 2'");
    assert.equal(row.lead_id, result.botIds[0]);
    assert.equal(row.mode, "flow");
    const members = query("SELECT id, name, team_role FROM bots WHERE team_id = ? AND id != ? ORDER BY name DESC", result.id, row.lead_id);
    assert.deepEqual(
      members.map((m) => [m.name, m.team_role]),
      [
        ["Writer", "Writes drafts"],
        ["Checker", "Checks facts"],
      ],
    );
    // The flow points at the new members, not the old ones.
    const flow = JSON.parse(row.flow);
    const byName = Object.fromEntries(members.map((m) => [m.name, m.id]));
    assert.deepEqual(flow.nodes.map((n: { memberId: string }) => n.memberId), [byName.Writer, byName.Checker]);
    assert.equal(query("SELECT id FROM teams").length, 2);
  } finally {
    await session.close();
  }
});
