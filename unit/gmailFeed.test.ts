// Unit tests for the Settings panel's Emails rules (TASK-021, plan B6.1 / T1):
// the choice a stored feed shows, the feed each choice saves, and when Save
// is allowed. Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_FEED, FEED_MAX_CHOICES, feedFor, feedMode, feedValid, GMAIL_SEARCH_HELP } from "../src/lib/gmailFeed.ts";
import { HELP_URLS } from "../src/lib/connectorsView.ts";
import { DEFAULT_SCHEDULE } from "../src/lib/types.ts";

describe("gmailFeed", () => {
  test("defaults", () => {
    assert.deepEqual(DEFAULT_FEED, { query: "is:unread", sinceLastRun: true, max: 25 });
    assert.deepEqual([...FEED_MAX_CHOICES], [10, 25, 50, 100]);
    assert.ok(FEED_MAX_CHOICES.includes(DEFAULT_FEED.max as (typeof FEED_MAX_CHOICES)[number]));
    assert.equal(GMAIL_SEARCH_HELP, "https://support.google.com/mail/answer/7190");
    assert.equal(GMAIL_SEARCH_HELP, HELP_URLS.search);
    assert.equal(DEFAULT_SCHEDULE.gmail, null, "a new job has no emails");
  });

  test("feedMode for the three stored shapes", () => {
    assert.equal(feedMode({ query: "is:unread", sinceLastRun: true, max: 25 }), "unread");
    assert.equal(feedMode({ query: "newer_than:1d", sinceLastRun: false, max: 10 }), "day");
    assert.equal(feedMode({ query: "from:alice@example.com has:attachment", sinceLastRun: false, max: 50 }), "custom");
  });

  test("feedMode for odd shapes is a custom search", () => {
    assert.equal(feedMode({ query: "is:unread", sinceLastRun: false, max: 25 }), "custom", "unread without since");
    assert.equal(feedMode({ query: "newer_than:1d", sinceLastRun: true, max: 25 }), "custom", "a day with since");
    assert.equal(feedMode({ query: "", sinceLastRun: false, max: 25 }), "custom");
    assert.equal(feedMode({ query: "", sinceLastRun: true, max: 25 }), "custom");
    assert.equal(feedMode({ query: " is:unread", sinceLastRun: true, max: 25 }), "custom", "not trimmed");
  });

  test("feedFor each mode", () => {
    assert.deepEqual(feedFor("unread", "ignored", 50), { query: "is:unread", sinceLastRun: true, max: 50 });
    assert.deepEqual(feedFor("day", "ignored", 10), { query: "newer_than:1d", sinceLastRun: false, max: 10 });
    assert.deepEqual(feedFor("custom", "from:boss ", 100), { query: "from:boss ", sinceLastRun: false, max: 100 });
    assert.deepEqual(feedFor("custom", "", 25), { query: "", sinceLastRun: false, max: 25 });
    // Round trip: each preset reads back as its choice.
    for (const mode of ["unread", "day"] as const) assert.equal(feedMode(feedFor(mode, "", 25)), mode);
    assert.equal(feedMode(feedFor("custom", "label:work", 25)), "custom");
  });

  test("feedValid", () => {
    assert.ok(feedValid(null), "no feed");
    assert.ok(feedValid(DEFAULT_FEED));
    assert.ok(feedValid(feedFor("day", "", 25)));
    assert.ok(feedValid(feedFor("custom", "from:a", 25)));
    assert.ok(!feedValid(feedFor("custom", "", 25)));
    assert.ok(!feedValid(feedFor("custom", "   ", 25)));
    assert.ok(feedValid({ query: "", sinceLastRun: true, max: 25 }), "since the last run needs no text");
    assert.ok(feedValid({ query: "x", sinceLastRun: false, max: 0 }), "max isn't checked");
  });
});
