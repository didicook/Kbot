// Guard tests for TASK-009: the AI chip's state is kept per bot. The chip's
// picker hook queues saves and reads the bot it was last rendered with, so a
// chip instance must never be re-rendered with another bot. That is enforced
// with React keys; there is no DOM in the unit runner, so these tests check
// the source for the keys. Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const WHY = "so a pick queued for one bot can't save to another bot (TASK-009)";

describe("AI chip is keyed by its bot", () => {
  test("App keys the bot chat by the selected bot", () => {
    assert.match(
      src("App.tsx"),
      /<ChatView\s+key=\{selected\.id\}/,
      `<ChatView> in App.tsx must be keyed by the selected bot (key={selected.id}, first attribute) ${WHY}`,
    );
  });

  test("ChatView keys its AI chip by the bot", () => {
    assert.match(
      src("components/ChatView.tsx"),
      /<AiChip\s+key=\{bot\.id\}/,
      `<AiChip> in ChatView.tsx must be keyed by its bot (key={bot.id}, first attribute) ${WHY}`,
    );
  });

  test("TeamChatView keys the lead's AI chip by the lead", () => {
    assert.match(
      src("components/teams/TeamChatView.tsx"),
      /<AiChip\s+key=\{lead\.id\}/,
      `<AiChip> in TeamChatView.tsx must be keyed by the lead (key={lead.id}, first attribute) ${WHY}`,
    );
  });

  test("every <AiChip> call site in src/components has a key first", () => {
    const dir = new URL("../src/components/", import.meta.url);
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
    const sites: string[] = [];
    const unkeyed: string[] = [];
    for (const file of files) {
      const text = readFileSync(new URL(file, dir), "utf8");
      for (const m of text.matchAll(/<AiChip\b(?!\.)/g)) {
        const site = `${file}:${text.slice(0, m.index).split("\n").length}`;
        sites.push(site);
        if (!/^<AiChip\s+key=\{/.test(text.slice(m.index))) unkeyed.push(site);
      }
    }
    assert.deepEqual(unkeyed, [], `every <AiChip> must be keyed by its bot (key first) ${WHY}; unkeyed: ${unkeyed.join(", ")}`);
    assert.equal(sites.length, 2, `expected 2 <AiChip> call sites (ChatView, TeamChatView), found: ${sites.join(", ")}`);
  });
});
