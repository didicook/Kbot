// Unit tests for the memory rules mirrored from memory.rs (TASK-003), used by
// the browser mock and later the Memory tab. Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BLOCK_HEADER,
  blockChars,
  chars,
  cleanFact,
  cleanSummary,
  ITEM_LENGTH,
  memoryBlock,
  PIN_LIMIT,
  redact,
  sortItems,
  SUMMARY_LENGTH,
  tooMany,
  unknownItem,
} from "../src/lib/memory.ts";
import { EMPTY_CONFIG, MEMORY_CHANGED, MEMORY_LIMITS, type MemoryItem, memoryTokens } from "../src/lib/types.ts";

const item = (id: string, pinned: boolean, source: "auto" | "user", importance: 1 | 2 | 3, updatedAt: number, text = id): MemoryItem => ({
  id,
  kind: "fact",
  text,
  source,
  pinned,
  importance,
  createdAt: 0,
  updatedAt,
});

describe("memory texts and limits", () => {
  test("error texts match memory.rs", () => {
    assert.equal(ITEM_LENGTH, "A memory can be 1–300 characters.");
    assert.equal(PIN_LIMIT, "You can pin up to 20 memories.");
    assert.equal(SUMMARY_LENGTH, "The summary can be up to 2,400 characters.");
    assert.equal(MEMORY_CHANGED, "Memory changed while you were editing. Your edit was not saved.");
    assert.equal(tooMany("Scout"), "Scout remembers 60 things at most. Remove or merge some first.");
    assert.equal(unknownItem("x"), "unknown memory x");
    assert.deepEqual(MEMORY_LIMITS, { item: 300, summary: 2400, items: 60, pinned: 20, block: 6000 });
    assert.equal(memoryTokens(3720), 1240);
    assert.equal(memoryTokens(1), 1);
  });

  test("memory is on in EMPTY_CONFIG", () => {
    assert.equal(EMPTY_CONFIG.memory, true);
  });

  test("fact length counts code points, after whitespace clean-up", () => {
    assert.throws(() => cleanFact(""), { message: ITEM_LENGTH });
    assert.throws(() => cleanFact("  \n\t "), { message: ITEM_LENGTH });
    assert.throws(() => cleanFact("a".repeat(301)), { message: ITEM_LENGTH });
    assert.equal(cleanFact("a".repeat(300)).length, 300);
    // 300 emoji are 600 UTF-16 units but 300 characters.
    assert.equal(chars(cleanFact("😀".repeat(300))), 300);
    assert.throws(() => cleanFact("😀".repeat(301)), { message: ITEM_LENGTH });
    assert.equal(chars(cleanFact("ế".repeat(300))), 300);
    assert.equal(cleanFact("  Answer\n\nin   Vietnamese \t"), "Answer in Vietnamese");
  });

  test("summary keeps line breaks and allows 2,400", () => {
    assert.equal(cleanSummary("x".repeat(2400)).length, 2400);
    assert.throws(() => cleanSummary("x".repeat(2401)), { message: SUMMARY_LENGTH });
    assert.equal(cleanSummary(""), "");
    assert.equal(cleanSummary("  line one\nline two  \n"), "line one\nline two");
  });
});

describe("redact", () => {
  const cases: [string, string][] = [
    ["key sk-ant-api03-abcdefGHIJ_1234-xyz here", "key [redacted] here"],
    ["aws AKIAABCDEFGHIJKLMNOP done", "aws [redacted] done"],
    [`token ghp_${"a1".repeat(18)}`, "token [redacted]"],
    [`gho_${"b".repeat(30)} and ghs_${"C".repeat(36)}`, "[redacted] and [redacted]"],
    // TASK-014 shared table (same rows in memory.rs `redacts_secrets`).
    ["password: correct horse battery", "password: [redacted]"],
    ["wifi password: correct horse battery", "wifi password: [redacted]"],
    ["My password: hunter2!", "My password: [redacted]"],
    ["PASSWD=abc def", "PASSWD=[redacted]"],
    ["pwd = s3cret", "pwd = [redacted]"],
    ["pwd: s3cret phrase /x", "pwd: [redacted]"],
    ["api key: k1 api_key=k2 api-key:k3 ApiKey=k4", "api key: [redacted]"],
    ["api_key=k2 x", "api_key=[redacted]"],
    ["api-key:k3 y", "api-key:[redacted]"],
    ["ApiKey=k4 z", "ApiKey=[redacted]"],
    ["mật khẩu: một hai ba", "mật khẩu: [redacted]"],
    ["MẬT KHẨU=abc def", "MẬT KHẨU=[redacted]"],
    ["password: a b\nkeep this line", "password: [redacted]\nkeep this line"],
    ["password: a b\r\nnext", "password: [redacted]\r\nnext"],
    ["pwd: /home/x password: hunter2 x", "pwd: /home/x password: [redacted]"],
    ["password: /etc/secret", "password: [redacted]"],
    ["token sk-abcdefghijklmnop1234 then password: a b", "token [redacted] then password: [redacted]"],
    ["password: x sk-abcdefghijklmnop1234", "password: [redacted]"],
    ["before\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----\nafter", "before\n[redacted]\nafter"],
    ["x -----BEGIN OPENSSH PRIVATE KEY-----\nabc\nno end", "x [redacted]"],
  ];
  cases.forEach(([input, want], n) => {
    test(`${n} ${JSON.stringify(input.slice(0, 30))}`, () => {
      assert.equal(redact(input), want);
      assert.equal(redact(want), want, "idempotent");
    });
  });

  test("ordinary text is unchanged", () => {
    for (const same of [
      "uses sk-learn for models",
      "the password reset flow",
      "AKIA alone",
      "sk-short",
      "task-1234567890abcdefghij",
      "password:",
      "password:   ",
      "pwd: /home/x",
      "PWD=/Users/a/proj",
      "pwd = ~/code",
      "pwd: ~",
      "pwd:\n/home/x",
      "mypassword: x",
      "xmật khẩu: abc",
      "đmật khẩu: abc",
      "mật khẩu mới",
    ]) {
      assert.equal(redact(same), same);
    }
    assert.equal(redact("password: [redacted]"), "password: [redacted]");
    assert.equal(redact("mật khẩu: [redacted]"), "mật khẩu: [redacted]");
  });

  test("redaction counts toward the limit", () => {
    assert.throws(() => cleanFact(`${"a".repeat(285)} password: x`), { message: ITEM_LENGTH });
    assert.equal(cleanFact("my  password:\nhunter2"), "my password: [redacted]");
    assert.equal(cleanSummary("Key: sk-abcdefghijklmnopqrstuvwxyz\nok"), "Key: [redacted]\nok");
  });

  test("clean redacts the whole labeled line", () => {
    assert.equal(cleanFact("wifi password: correct horse battery"), "wifi password: [redacted]");
    assert.equal(cleanFact("pwd: /home/x"), "pwd: /home/x");
    assert.equal(cleanFact("wifi password: abc def\nrouter in the hall"), "wifi password: [redacted] router in the hall");
    // The limit is checked after redaction: 300 typed, accepted shorter.
    const long = `password: a ${"s".repeat(288)}`;
    assert.equal(chars(long), 300);
    assert.equal(cleanFact(long), "password: [redacted]");
    const over = `${"s".repeat(280)} password: abc`;
    assert.equal(chars(over), 294);
    assert.throws(() => cleanFact(over), { message: ITEM_LENGTH });
    assert.equal(cleanSummary("Plan:\npassword: a b c\nShip Friday"), "Plan:\npassword: [redacted]\nShip Friday");
  });
});

describe("order and block", () => {
  test("pinned, then user, then auto by importance; newest first", () => {
    const items = [
      item("a1", false, "auto", 1, 9),
      item("a3", false, "auto", 3, 1),
      item("u_old", false, "user", 2, 1),
      item("p", true, "auto", 1, 1),
      item("u_new", false, "user", 2, 5),
      item("a2", false, "auto", 2, 3),
      item("a1old", false, "auto", 1, 2),
    ];
    assert.deepEqual(sortItems(items).map((i) => i.id), ["p", "u_new", "u_old", "a3", "a2", "a1", "a1old"]);
    const block = memoryBlock("", items);
    assert.ok(block.startsWith(BLOCK_HEADER));
    assert.ok(!block.includes("## Summary"));
    assert.ok(block.includes("\n\n## Facts\n- (fact) p\n- (fact) u_new\n"));
  });

  test("empty memory has no block", () => {
    assert.equal(memoryBlock("", []), "");
    assert.equal(blockChars({ summary: "", items: [] }), 0);
  });

  test("summary only", () => {
    assert.equal(memoryBlock("User plans Q1.", []), `${BLOCK_HEADER}\n## Summary\nUser plans Q1.\n`);
  });

  test("a full memory stays within 6,000 and a short fact fills the gap", () => {
    const items = sortItems([
      ...Array.from({ length: 60 }, (_, n) =>
        item(`i${String(n).padStart(2, "0")}`, n < 20, n < 40 ? "user" : "auto", 2, 1000 - n, `${String(n).padStart(2, "0")}${"x".repeat(298)}`),
      ),
      item("short", false, "auto", 1, 0, "tiny"),
    ]);
    const block = memoryBlock("S".repeat(2400), items);
    assert.ok(chars(block) <= 6000);
    assert.ok(block.includes("S".repeat(2400)));
    const lines = block.split("\n").filter((l) => l.startsWith("- "));
    lines.slice(0, -1).forEach((line, n) => assert.ok(line.startsWith(`- (fact) ${String(n).padStart(2, "0")}`), line));
    assert.equal(lines.at(-1), "- (fact) tiny");
    // Emoji count once, as in Rust.
    const emoji = memoryBlock("", [item("e", false, "user", 2, 1, "😀".repeat(300))]);
    assert.equal(chars(emoji), chars(BLOCK_HEADER) + chars("\n## Facts\n") + chars(`- (fact) ${"😀".repeat(300)}\n`));
  });
});
