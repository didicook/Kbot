// The README documents every message of the Gmail connector (TASK-025 D-7,
// TASK-019 B7 12–13): each export of src/lib/connectors.ts (except the
// rules below) must appear in README.md, and the two help links' anchors
// must exist. It also checks the CLI "stopped without an answer" line of
// scheduled jobs and chats (TASK-021). Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import * as messages from "../src/lib/connectors.ts";
import { HELP_URLS } from "../src/lib/connectorsView.ts";

/** Exports that are rules, not messages. */
const NOT_MESSAGES = new Set(["GMAIL_SCOPE", "MAX_CLIENT_FILE", "parseGoogleClient"]);

// README with every whitespace run (line breaks included) collapsed to one space.
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");

describe("README documents the Gmail messages", () => {
  test("every message of connectors.ts is in README.md", () => {
    const missing: string[] = [];
    let checked = 0;
    for (const [name, value] of Object.entries(messages)) {
      if (NOT_MESSAGES.has(name)) continue;
      // A function's variable part is written "…" in the README.
      const text = typeof value === "function" ? (value as (part: string) => string)("…") : value;
      assert.equal(typeof text, "string", `${name} is neither a text nor a text function`);
      checked++;
      if (!readme.includes(text as string)) missing.push(name);
    }
    assert.deepEqual(missing, [], `not in README.md: ${missing.join(", ")}`);
    assert.ok(checked >= 20, `only ${checked} messages checked`);
  });

  // TASK-021 review r2 finding 1 (plan A9 AC-10): the Rust-made line for a
  // CLI that exits without finishing its turn, for every provider, and the
  // isolation hint `failure_text` adds to it. The texts are read from the
  // Rust sources, so changing them there without the README fails here.
  test('every provider\'s "stopped without an answer" line is in README.md', () => {
    const rust = (file: string) => readFileSync(new URL(`../src-tauri/src/${file}`, import.meta.url), "utf8");
    const agent = rust("agent.rs");
    const line = agent.match(/format!\("\{\} (stopped without an answer\.)", provider\.cli\(\)\)/)?.[1];
    assert.equal(line, "stopped without an answer.", "agent.rs no longer makes the line this test knows");
    const cliFn = rust("models.rs").match(/pub fn cli\(self\)[^{]*\{([\s\S]*?)\n {4}\}/)?.[1] ?? "";
    const clis = [...cliFn.matchAll(/Provider::\w+ => "([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(clis, ["Claude Code", "Codex", "Antigravity"], "Provider::cli names");
    const hint = agent
      .match(/"\{text\}\. (This bot uses your own \{\} setup\. Turn off [^"]+)"/)?.[1]
      ?.replace(/\\u\{([0-9a-f]+)\}/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
    assert.ok(hint, "agent.rs failure_text hint not found");
    const missing = clis.map((cli) => `${cli} ${line}`).filter((text) => !readme.includes(text));
    assert.deepEqual(missing, [], `not in README.md: ${missing.join(" | ")}`);
    const example = hint.replace("{}", clis[0]);
    assert.ok(readme.includes(example), `isolation hint not in README.md: ${example}`);
  });

  test("the help links' anchors exist", () => {
    const anchor = (url: string) => url.slice(url.indexOf("#") + 1);
    assert.equal(anchor(HELP_URLS.setup), "connect-gmail");
    assert.equal(anchor(HELP_URLS.publish), "publish-your-app");
    const headings = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n");
    assert.ok(headings.includes("## Connect Gmail"), "## Connect Gmail");
    assert.ok(headings.includes("### Publish your app"), "### Publish your app");
  });
});
