// Unit tests for "Refresh long conversations" (TASK-007): the Settings
// options and the texts shared with memory.rs / models.rs. Run with
// `npm run test:unit`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ROTATE_CHOICES, ROTATE_INVALID, rotateChoice, rotated, rotateTokens } from "../src/lib/memory.ts";
import { DEFAULT_APP_SETTINGS } from "../src/lib/types.ts";

describe("refresh long conversations", () => {
  test("options are Off, 50k, 100k, 150k in that order", () => {
    assert.deepEqual(
      ROTATE_CHOICES.map((c) => [c.id, c.label, c.tokens]),
      [
        ["off", "Off", 0],
        ["50k", "50k", 50000],
        ["100k", "100k", 100000],
        ["150k", "150k", 150000],
      ],
    );
  });

  test("rotateChoice and rotateTokens round trip", () => {
    for (const c of ROTATE_CHOICES) {
      assert.equal(rotateChoice(c.tokens), c.id);
      assert.equal(rotateTokens(c.id), c.tokens);
      assert.equal(rotateTokens(rotateChoice(c.tokens)), c.tokens);
    }
  });

  test("an unknown value shows the default, 100k", () => {
    for (const v of [12345, 1, 99999, 200000, -1, Number.NaN, undefined, null]) {
      assert.equal(rotateChoice(v), "100k", String(v));
    }
  });

  test("the default setting is 100k", () => {
    assert.equal(DEFAULT_APP_SETTINGS.memoryRotateTokens, 100000);
    assert.equal(rotateChoice(DEFAULT_APP_SETTINGS.memoryRotateTokens), "100k");
  });

  test("texts match the Rust ones", () => {
    // memory::rotated and models::ROTATE_INVALID.
    assert.equal(rotated("Memo"), "Long conversation: started fresh and kept what Memo remembers.");
    assert.equal(ROTATE_INVALID, "Choose when to refresh long conversations.");
  });
});
