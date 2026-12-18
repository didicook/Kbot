// The README documents every message of the Gmail connector (TASK-025 D-7,
// TASK-019 B7 12–13): each export of src/lib/connectors.ts (except the
// rules below) must appear in README.md, and the two help links' anchors
// must exist. Run with `npm run test:unit`.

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

  test("the help links' anchors exist", () => {
    const anchor = (url: string) => url.slice(url.indexOf("#") + 1);
    assert.equal(anchor(HELP_URLS.setup), "connect-gmail");
    assert.equal(anchor(HELP_URLS.publish), "publish-your-app");
    const headings = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n");
    assert.ok(headings.includes("## Connect Gmail"), "## Connect Gmail");
    assert.ok(headings.includes("### Publish your app"), "### Publish your app");
  });
});
