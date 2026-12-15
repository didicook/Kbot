// Unit tests for the Memory tab / `/remember` / Clear History helpers
// (TASK-006, plan B.6). Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatListTime } from "../src/lib/format.ts";
import {
  afterOwnWrite,
  FINISH_SETUP,
  forgetFailed,
  groupByKind,
  isFresher,
  isSavingEdit,
  keepEdited,
  KIND_LABELS,
  lastUpdatedText,
  memoryOff,
  menuPick,
  meterText,
  NOTHING_TO_UNDO,
  parseRemember,
  REMEMBER_HINT,
  remembered,
  saveMemoryError,
} from "../src/lib/memory.ts";
import type { MemoryItem, MemoryKind } from "../src/lib/types.ts";

describe("keepEdited", () => {
  const a = { id: "a" };
  const b = { id: "b" };
  const c = { id: "c" };
  test("nothing edited, or the edited fact is still there: the list as it is", () => {
    assert.deepEqual(keepEdited([a, b, c]), [a, b, c]);
    assert.deepEqual(keepEdited([a, b, c], { item: b, index: 1 }), [a, b, c]);
  });
  test("the edited fact was removed by a background change: it stays at its old place", () => {
    assert.deepEqual(keepEdited([a, c], { item: b, index: 1 }), [a, b, c]);
    assert.deepEqual(keepEdited([b, c], { item: a, index: 0 }), [a, b, c]);
    assert.deepEqual(keepEdited([], { item: a, index: 2 }), [a], "clamped to the end");
    assert.deepEqual(keepEdited([a], { item: c, index: 5 }), [a, c]);
  });
  test("doesn't change the list it was given", () => {
    const items = [a, c];
    keepEdited(items, { item: b, index: 1 });
    assert.deepEqual(items, [a, c]);
  });
});

describe("menuPick", () => {
  test("a command that takes text is typed and runs with no text (shows its hint)", () => {
    const pick = menuPick("remember", true);
    assert.deepEqual(pick, { text: "/remember ", arg: "" });
    // The composer then holds a bare `/remember `, and the empty text is what
    // `/remember` answers with REMEMBER_HINT.
    assert.deepEqual(parseRemember(pick.text), { empty: true });
    assert.equal(pick.arg, "");
  });
  test("other commands clear the composer and run as before", () => {
    for (const name of ["setup", "memory", "clear-history", "delete"]) {
      assert.deepEqual(menuPick(name, false), { text: "" });
    }
  });
});

describe("parseRemember", () => {
  test("a bare /remember is empty", () => {
    assert.deepEqual(parseRemember("/remember"), { empty: true });
    assert.deepEqual(parseRemember("/remember   "), { empty: true });
    assert.deepEqual(parseRemember("/remember \n\t "), { empty: true });
  });
  test("text after it", () => {
    assert.deepEqual(parseRemember("/remember x"), { text: "x" });
    assert.deepEqual(parseRemember("/remember My manager is Lan, report every Friday"), {
      text: "My manager is Lan, report every Friday",
    });
    assert.deepEqual(parseRemember("/remember   padded  "), { text: "padded" });
  });
  test("line breaks are part of the text", () => {
    assert.deepEqual(parseRemember("/remember\nline1\nline2"), { text: "line1\nline2" });
  });
  test("not this command", () => {
    for (const text of ["/remembers x", "/memory", "hi /remember x", " /remember x", "/Remember x", "", "remember x"]) {
      assert.equal(parseRemember(text), null, text);
    }
  });
});

describe("meterText", () => {
  const items = (n: number) => Array.from({ length: n }, () => ({}) as MemoryItem);
  test("empty memory", () => {
    assert.equal(meterText({ blockChars: 0, items: [] }), "~0 of 2,000 tokens · 0 of 60 memories");
  });
  test("tokens are ceil(chars / 3) with en-US grouping", () => {
    assert.equal(meterText({ blockChars: 3720, items: items(23) }), "~1,240 of 2,000 tokens · 23 of 60 memories");
    assert.equal(meterText({ blockChars: 1, items: items(1) }), "~1 of 2,000 tokens · 1 of 60 memories");
    assert.equal(meterText({ blockChars: 6000, items: items(60) }), "~2,000 of 2,000 tokens · 60 of 60 memories");
  });
});

describe("lastUpdatedText", () => {
  const now = new Date(2026, 11, 11, 15, 0, 0).getTime();
  const min = 60_000;
  test("never written", () => assert.equal(lastUpdatedText(null, now), "Not updated yet"));
  test("relative times", () => {
    assert.equal(lastUpdatedText(now, now), "Last updated just now");
    assert.equal(lastUpdatedText(now - 59_000, now), "Last updated just now");
    assert.equal(lastUpdatedText(now + 5_000, now), "Last updated just now", "a clock a bit ahead");
    assert.equal(lastUpdatedText(now - min, now), "Last updated 1 min ago");
    assert.equal(lastUpdatedText(now - 5 * min, now), "Last updated 5 min ago");
    assert.equal(lastUpdatedText(now - 59 * min - 59_000, now), "Last updated 59 min ago");
    assert.equal(lastUpdatedText(now - 60 * min, now), "Last updated 1 h ago");
    assert.equal(lastUpdatedText(now - 23 * 60 * min - 59 * min, now), "Last updated 23 h ago");
  });
  test("a day or more uses the list time", () => {
    const at = now - 24 * 60 * min;
    assert.equal(lastUpdatedText(at, now), `Last updated ${formatListTime(at, new Date(now))}`);
    const old = now - 30 * 24 * 60 * min;
    assert.equal(lastUpdatedText(old, now), `Last updated ${formatListTime(old, new Date(now))}`);
  });
});

describe("groupByKind", () => {
  const f = (id: string, kind: MemoryKind) => ({ id, kind });
  test("kind order, empty groups dropped, order inside kept", () => {
    const items = [f("t1", "task"), f("p1", "preference"), f("f2", "fact"), f("f1", "fact"), f("pr", "profile")];
    assert.deepEqual(groupByKind(items), [
      { kind: "profile", items: [f("pr", "profile")] },
      { kind: "preference", items: [f("p1", "preference")] },
      { kind: "fact", items: [f("f2", "fact"), f("f1", "fact")] },
      { kind: "task", items: [f("t1", "task")] },
    ]);
    assert.deepEqual(groupByKind([]), []);
  });
  test("labels", () => {
    assert.deepEqual(Object.values(KIND_LABELS), ["Profile", "Preferences", "Facts", "Decisions", "Tasks"]);
  });
});

describe("forgetFailed", () => {
  test("names what happened and why", () => {
    assert.equal(forgetFailed("Fake forget failed"), "Chat cleared, but couldn't forget memory: Fake forget failed");
  });
});

describe("saveMemoryError", () => {
  test("replaces the flush prefix", () => {
    assert.equal(saveMemoryError("Couldn't update memory: Fake summarizer failed"), "Couldn't save memory: Fake summarizer failed");
    assert.equal(
      saveMemoryError(new Error("Couldn't update memory: it took longer than 60 seconds.")),
      "Couldn't save memory: it took longer than 60 seconds.",
    );
  });
  test("any other text", () => {
    assert.equal(saveMemoryError("unknown bot x"), "Couldn't save memory: unknown bot x");
    assert.equal(saveMemoryError(new Error("boom")), "Couldn't save memory: boom");
  });
});

test("texts match memory.rs", () => {
  assert.equal(NOTHING_TO_UNDO, "Nothing to undo.");
  assert.equal(memoryOff("Memo"), "Memo has memory turned off. Turn it on in Edit › Memory.");
  assert.equal(remembered("a b"), "Remembered: a b");
  assert.equal(REMEMBER_HINT, "Type what to remember after /remember");
  assert.equal(FINISH_SETUP, "Finish or skip setup first.");
});

// TASK-011: no false "Memory changed" after the tab's own write.
describe("afterOwnWrite", () => {
  test("started at the write's base and nothing else changed: moves to the saved version", () => {
    assert.equal(afterOwnWrite(5, 5, 6), 6);
  });
  test("a background change landed too (+2): stays, so the save is refused", () => {
    assert.equal(afterOwnWrite(5, 5, 7), 5);
  });
  test("the edit started before an earlier change: stays", () => {
    assert.equal(afterOwnWrite(4, 5, 6), 4);
  });
  test("a no-op write (same version): stays", () => {
    assert.equal(afterOwnWrite(5, 5, 5), 5);
  });
  test("chained own writes move it each time", () => {
    let start = 5;
    start = afterOwnWrite(start, 5, 6);
    assert.equal(start, 6);
    start = afterOwnWrite(start, 6, 7);
    assert.equal(start, 7);
  });
});

// Review r1 Major: a queued edit rebased by `adopt` is still the edit being saved.
describe("isSavingEdit", () => {
  const b = { id: "b", text: "new text", kind: "fact", start: 5 };
  test("nothing is saving, or no edit is open: not saving", () => {
    assert.equal(isSavingEdit(undefined, b), false);
    assert.equal(isSavingEdit(b, undefined), false);
  });
  test("the same edit object: saving", () => {
    assert.equal(isSavingEdit(b, b), true);
  });
  test("the open edit was rebased by an own write (new object, new start): still saving, so a blur doesn't save it twice", () => {
    // What `adopt` does when another of the tab's writes lands while B's save is queued.
    const rebased = { ...b, start: afterOwnWrite(b.start, 5, 6) };
    assert.notEqual(rebased, b);
    assert.equal(rebased.start, 6);
    assert.equal(isSavingEdit(b, rebased), true);
  });
  test("the text or kind changed since the save started: a new save", () => {
    assert.equal(isSavingEdit(b, { ...b, text: "newer text" }), false);
    assert.equal(isSavingEdit(b, { ...b, kind: "preference" }), false);
  });
  test("another fact: not saving", () => {
    assert.equal(isSavingEdit(b, { ...b, id: "c" }), false);
  });
});

describe("isFresher", () => {
  test("nothing shown yet: take it", () => {
    assert.equal(isFresher(undefined, { version: 3 }), true);
  });
  test("an older reload is dropped", () => {
    assert.equal(isFresher({ version: 6 }, { version: 5 }), false);
  });
  test("the same version is taken", () => {
    assert.equal(isFresher({ version: 6 }, { version: 6 }), true);
  });
  test("a newer one is taken", () => {
    assert.equal(isFresher({ version: 6 }, { version: 7 }), true);
  });
});
