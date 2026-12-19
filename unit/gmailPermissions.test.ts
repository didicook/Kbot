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
  isSaving,
  loadedPermissions,
  loadError,
  PERMISSION_OPTIONS,
  PERMISSIONS_FOOTER,
  PERMISSIONS_INTRO,
  permissionLabel,
  saveError,
  savePermission,
  shownPermissions,
  type PermissionsState,
  unknownTool,
  withDefaults,
} from "../src/lib/gmailPermissions.ts";
import type { ToolPermission } from "../src/lib/types.ts";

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

  // Base sync with TASK-021: the texts are also read from their sources, so
  // changing one there without the README fails here.
  test("the README has the texts as the sources write them", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const mcp = source("src-tauri/src/mcp_server.rs");
    const rustConst = (name: string) => mcp.match(new RegExp(`pub const ${name}: &str = "([^"]+)";`))?.[1];
    const consts = ["BLOCKED", "DENIED", "NO_ANSWER", "RUN_ENDED", "NO_CARD", "ALL_MAIL"].map((name) => {
      const text = rustConst(name);
      assert.ok(text, `mcp_server.rs has no ${name}`);
      return text;
    });
    assert.ok(consts.includes("Couldn't ask the user for approval."));
    const cardNames = [...mcp.matchAll(/"gmail_\w+" => "([^"]+)",/g)].map((m) => m[1]);
    assert.deepEqual(cardNames, ["Search Gmail", "Read Gmail thread", "Read an email", "List Gmail labels"]);
    assert.ok(mcp.includes('format!("{} wants to use {card_name}.", bot.name)'), "the job's notification text");
    const card = source("src/components/messages/PermissionCard.tsx");
    const status = (key: string) => card.match(new RegExp(`${key}: "([^"]+)"`))?.[1];
    const statuses = [status("expired"), status("timedOut")];
    assert.deepEqual(statuses, ["Not answered in time: the run ended.", "Not answered in time."]);
    assert.ok(card.includes("May I use <span"), "the card's question");
    const texts = [
      ...consts,
      ...cardNames,
      ...(statuses as string[]),
      "{bot name} wants to use {card name}.",
      "May I use **Read Gmail thread**?",
    ];
    const missing = texts.filter((t) => !readme.includes(t));
    assert.deepEqual(missing, []);
  });
});

// Step 7 fix r1 (code review r1, Major): overlapping saves of different rows.
// The backend is a map; each save is a promise the test settles by hand, in
// any order, the way the component's functional setState applies them.
describe("Gmail permission saves overlap (Step 7 fix r1)", () => {
  type Pending = {
    tool: string;
    permission: ToolPermission;
    resolve: () => void;
    reject: (e: Error) => void;
  };

  const panel = () => {
    const backend: Record<string, ToolPermission> = withDefaults({});
    let state: PermissionsState = loadedPermissions(backend);
    const calls: Pending[] = [];
    const update = (fn: (s: PermissionsState) => PermissionsState) => {
      state = fn(state);
    };
    const save = (tool: string, permission: ToolPermission) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        calls.push({
          tool,
          permission,
          // Like Rust: the write happens, then the whole map comes back.
          resolve: () => {
            backend[tool] = permission;
            resolve({ ...backend });
          },
          reject,
        });
      });
    const change = (tool: string, permission: ToolPermission) =>
      savePermission(update, save, (e) => (e as Error).message, tool, permission);
    return { backend, calls, change, state: () => state, shown: () => shownPermissions(state) };
  };

  test("both fail, in request order: every row shows the backend's value (Kenny's repro)", async () => {
    const p = panel();
    const first = p.change("gmail_get_thread", "block");
    const second = p.change("gmail_list_labels", "block");
    assert.equal(p.shown().gmail_get_thread, "block");
    assert.equal(p.shown().gmail_list_labels, "block");
    assert.ok(isSaving(p.state(), "gmail_get_thread"));
    assert.ok(isSaving(p.state(), "gmail_list_labels"));
    assert.ok(!isSaving(p.state(), "gmail_search_threads"));
    p.calls[0].reject(new Error("disk is full"));
    await first;
    assert.equal(p.shown().gmail_get_thread, "allow", "its own change is undone");
    assert.equal(p.shown().gmail_list_labels, "block", "the other change is still in flight");
    assert.ok(!isSaving(p.state(), "gmail_get_thread"));
    assert.ok(isSaving(p.state(), "gmail_list_labels"));
    p.calls[1].reject(new Error("disk is full"));
    await second;
    assert.deepEqual(p.shown(), p.backend);
    assert.deepEqual(p.state().pending, {});
    assert.equal(p.state().error, saveError("disk is full"));
  });

  test("both fail, in reverse order", async () => {
    const p = panel();
    const first = p.change("gmail_get_thread", "block");
    const second = p.change("gmail_list_labels", "ask");
    p.calls[1].reject(new Error("b"));
    await second;
    assert.equal(p.shown().gmail_get_thread, "block");
    assert.equal(p.shown().gmail_list_labels, "allow");
    p.calls[0].reject(new Error("a"));
    await first;
    assert.deepEqual(p.shown(), p.backend);
    assert.equal(p.state().error, saveError("a"));
  });

  test("one fails, the other is saved: only the failed row goes back", async () => {
    const p = panel();
    const first = p.change("gmail_get_thread", "block");
    const second = p.change("gmail_list_labels", "ask");
    p.calls[0].reject(new Error("disk is full"));
    await first;
    p.calls[1].resolve();
    await second;
    assert.equal(p.backend.gmail_get_thread, "allow");
    assert.equal(p.backend.gmail_list_labels, "ask");
    assert.deepEqual(p.shown(), p.backend);
    assert.equal(p.state().error, undefined, "a later save clears the error, as before");
  });

  test("the first is saved after the second failed: its answer never brings back the other's change", async () => {
    const p = panel();
    const first = p.change("gmail_get_thread", "block");
    const second = p.change("gmail_list_labels", "ask");
    p.calls[1].reject(new Error("x"));
    await second;
    p.calls[0].resolve();
    await first;
    assert.deepEqual(p.shown(), { ...withDefaults({}), gmail_get_thread: "block" });
    assert.deepEqual(p.shown(), p.backend);
  });

  test("both saved, answers out of order: an older answer doesn't undo a newer save", async () => {
    const p = panel();
    const first = p.change("gmail_get_thread", "block");
    const second = p.change("gmail_list_labels", "ask");
    // The first write lands, its answer is late; the second lands and answers.
    p.calls[0].resolve();
    const lateFirst = first;
    p.calls[1].resolve();
    await second;
    await lateFirst;
    assert.deepEqual(p.shown(), p.backend);
    assert.deepEqual(p.shown(), { ...withDefaults({}), gmail_get_thread: "block", gmail_list_labels: "ask" });
    assert.deepEqual(p.state().pending, {});
  });

  test("a saved change takes the backend's value for its tool", async () => {
    const p = panel();
    const done = p.change("gmail_search_threads", "ask");
    p.calls[0].resolve();
    await done;
    assert.deepEqual(p.state().saved, p.backend);
    assert.equal(p.state().error, undefined);
  });
});
