// Unit tests for the Gmail switch's hint and disabled state (TASK-023 plan
// A2.2, U13). Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GMAIL_HINT, GMAIL_NOT_ON_ANTIGRAVITY, GMAIL_NOT_SET_UP, gmailSwitch } from "../src/lib/gmailSwitch.ts";
import type { Connector, ConnectorStatus, Provider } from "../src/lib/types.ts";

const row = (status: ConnectorStatus): Connector => ({
  id: "gmail",
  projectId: "my-kbot-123",
  clientId: "1234567890-abcdefg.apps.googleusercontent.com",
  account: status === "client_only" ? null : "test@example.com",
  scopes: null,
  status,
  connectedAt: null,
});

/** Every connector state the switch can see; only `connected` counts. */
const STATES: [string, Connector[] | undefined, boolean][] = [
  ["still loading", undefined, false],
  ["no client", [], false],
  ["client only", [row("client_only")], false],
  ["sign-in expired", [row("reconnect")], false],
  ["connected", [row("connected")], true],
];

describe("gmailSwitch", () => {
  test("the exact texts", () => {
    assert.equal(GMAIL_HINT, "Search and read your email");
    assert.equal(GMAIL_NOT_SET_UP, "Set up Gmail in Kbot Settings first");
    assert.equal(GMAIL_NOT_ON_ANTIGRAVITY, "Not available on Antigravity yet");
  });

  for (const provider of ["claude", "codex", undefined] as (Provider | undefined)[]) {
    for (const [name, connectors, connected] of STATES) {
      test(`${provider ?? "provider loading"}, ${name}`, () => {
        if (connected) {
          assert.deepEqual(gmailSwitch(provider, connectors, false), { hint: GMAIL_HINT, disabled: false });
          assert.deepEqual(gmailSwitch(provider, connectors, true), { hint: GMAIL_HINT, disabled: false });
        } else {
          assert.deepEqual(gmailSwitch(provider, connectors, false), { hint: GMAIL_NOT_SET_UP, disabled: true });
          // A switch that is on can always be turned off.
          assert.deepEqual(gmailSwitch(provider, connectors, true), { hint: GMAIL_NOT_SET_UP, disabled: false });
        }
      });
    }
  }

  test("Antigravity beats not connected, and is never usable", () => {
    for (const [, connectors] of STATES) {
      assert.deepEqual(gmailSwitch("antigravity", connectors, false), { hint: GMAIL_NOT_ON_ANTIGRAVITY, disabled: true });
      assert.deepEqual(gmailSwitch("antigravity", connectors, true), { hint: GMAIL_NOT_ON_ANTIGRAVITY, disabled: false });
    }
  });

  test("another connector's row doesn't count", () => {
    const other = { ...row("connected"), id: "outlook" };
    assert.deepEqual(gmailSwitch("claude", [other], false), { hint: GMAIL_NOT_SET_UP, disabled: true });
  });
});
