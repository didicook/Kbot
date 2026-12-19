// Unit tests for the Gmail Permissions tab's texts and rules (TASK-024,
// plan A2 / B9), and that the README documents them. Run with
// `npm run test:unit`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  DEFAULT_PERMISSION,
  GMAIL_TOOL_ROWS,
  isGmailTool,
  loadError,
  PERMISSION_OPTIONS,
  PERMISSIONS_FOOTER,
  PERMISSIONS_INTRO,
  permissionLabel,
  saveError,
  unknownTool,
  withDefaults,
} from "../src/lib/gmailPermissions.ts";

// The Rust tool names, in `mcp_server::TOOLS` order.
const RUST_TOOLS = ["gmail_search_threads", "gmail_get_thread", "gmail_get_message", "gmail_list_labels"];

describe("Gmail permissions tab (TASK-024 A2)", () => {
  test("rows: TOOLS order, names and descriptions verbatim", () => {
    assert.deepEqual(
      GMAIL_TOOL_ROWS.map((r) => r.tool),
      RUST_TOOLS,
    );
    assert.deepEqual(
      GMAIL_TOOL_ROWS.map((r) => [r.name, r.description]),
      [
        ["Search threads", "Find emails with a Gmail search. Sees subjects, senders and a short preview."],
        ["Get thread", "Read every email in a conversation."],
        ["Get message", "Read one email."],
        ["List labels", "See the names of your Gmail labels."],
      ],
    );
    // The Rust source lists the same tools in the same order.
    const rust = readFileSync(new URL("../src-tauri/src/mcp_server.rs", import.meta.url), "utf8");
    const line = rust.split("\n").find((l) => l.startsWith("pub const TOOLS:"));
    assert.ok(line, "pub const TOOLS in mcp_server.rs");
    assert.deepEqual(
      [...line.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]),
      RUST_TOOLS,
    );
  });

  test("options in order with exact labels; intro and footer exact", () => {
    assert.deepEqual(PERMISSION_OPTIONS, [
      { value: "allow", label: "Always allow" },
      { value: "ask", label: "Needs approval" },
      { value: "block", label: "Blocked" },
    ]);
    assert.equal(DEFAULT_PERMISSION, "allow");
    assert.equal(PERMISSIONS_INTRO, "Choose what bots can do with Gmail.");
    assert.equal(
      PERMISSIONS_FOOTER,
      "Applies when a bot uses Gmail in chat or a job. Emails you add to a job in its settings are always included.",
    );
    assert.equal(permissionLabel("Get thread"), "Get thread permission");
  });

  test("withDefaults: one valid entry per row, unknown keys dropped", () => {
    const all = (p: string) => Object.fromEntries(RUST_TOOLS.map((t) => [t, p]));
    assert.deepEqual(withDefaults({}), all("allow"));
    assert.deepEqual(withDefaults({ gmail_get_thread: "ask", gmail_send_message: "allow", other: 1 }), {
      ...all("allow"),
      gmail_get_thread: "ask",
    });
    // An invalid value means the default.
    assert.deepEqual(withDefaults({ gmail_list_labels: "never", gmail_get_message: null }), all("allow"));
    assert.deepEqual(withDefaults(all("block")), all("block"));
    assert.deepEqual(Object.keys(withDefaults({ zzz: "ask" })), RUST_TOOLS);
  });

  test("error texts", () => {
    assert.equal(saveError("disk full"), "Couldn't save: disk full");
    assert.equal(loadError("disk full"), "Couldn't load permissions: disk full");
    assert.equal(unknownTool("gmail_send_message"), "Unknown Gmail tool: gmail_send_message");
    assert.ok(isGmailTool("gmail_get_thread"));
    assert.ok(!isGmailTool("gmail_send_message"));
    assert.ok(!isGmailTool(""));
  });

  test("the README documents every text of the tab and the card", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    const texts = [
      PERMISSIONS_INTRO,
      PERMISSIONS_FOOTER,
      ...GMAIL_TOOL_ROWS.flatMap((r) => [r.name, r.description]),
      ...PERMISSION_OPTIONS.map((o) => o.label),
      saveError("…"),
      loadError("…"),
      // The card and the bot's answers (Rust `mcp_server`, checked there too).
      "Search Gmail",
      "Read Gmail thread",
      "Read an email",
      "List Gmail labels",
      "All mail",
      "The user blocked this Gmail tool.",
      "The user denied this.",
      "The user didn't answer in time.",
      "The run ended before the user answered.",
      "Couldn't ask the user for approval.",
      "Not answered in time.",
      "Not answered in time: the run ended.",
    ];
    const missing = texts.filter((t) => !readme.includes(t));
    assert.deepEqual(missing, []);
  });
});
