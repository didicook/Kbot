// Memory rules (TASK-003), mirrored from src-tauri/src/memory.rs for the
// browser mock and, later, the Memory tab's counters (TASK-006). Lengths are
// Unicode code points (`[...text].length`), like Rust's `chars().count()` and
// SQLite's `length()`; `.length` counts UTF-16 units and would disagree on emoji.

import { MEMORY_LIMITS, type Memory, type MemoryItem } from "./types.ts";

export const ITEM_LENGTH = "A memory can be 1–300 characters.";
export const PIN_LIMIT = "You can pin up to 20 memories.";
export const SUMMARY_LENGTH = "The summary can be up to 2,400 characters.";
/** R2: the bot already remembers 60 facts. */
export const tooMany = (botName: string) => `${botName} remembers 60 things at most. Remove or merge some first.`;
export const unknownItem = (itemId: string) => `unknown memory ${itemId}`;

/** Length in code points. */
export const chars = (text: string) => [...text].length;

const REDACTED = "[redacted]";

/** R10: replaces credentials with `[redacted]`; a labeled secret keeps its label. */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{30,}/g, REDACTED)
    .replace(/\b(password|passwd|pwd|api[ _-]?key)(\s*[:=]\s*)\S+/gi, `$1$2${REDACTED}`);
}

/** R8 + R1: redact, collapse whitespace, trim; 1–300 chars or throws `ITEM_LENGTH`. */
export function cleanFact(text: string): string {
  const clean = redact(text).split(/\s+/).filter(Boolean).join(" ");
  const n = chars(clean);
  if (n < 1 || n > MEMORY_LIMITS.item) throw new Error(ITEM_LENGTH);
  return clean;
}

/** R8 + R4: redact, trim (line breaks kept); ≤ 2,400 chars or throws `SUMMARY_LENGTH`. */
export function cleanSummary(text: string): string {
  const clean = redact(text).trim();
  if (chars(clean) > MEMORY_LIMITS.summary) throw new Error(SUMMARY_LENGTH);
  return clean;
}

/** R14: pinned, then user facts, then auto by importance 3 → 1; newest first in each group; id breaks ties. */
export function sortItems<T extends MemoryItem>(items: T[]): T[] {
  const key = (i: MemoryItem) => [i.pinned ? 0 : 1, i.source === "user" ? 0 : 1, -i.importance, -i.updatedAt];
  return items.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let n = 0; n < ka.length; n++) if (ka[n] !== kb[n]) return ka[n] - kb[n];
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export const BLOCK_HEADER =
  "# Memory\nWhat you remember from earlier conversations with this user. It can be out of date: if the user says otherwise, the user is right.\n";

/**
 * R15: the `# Memory` system-prompt section, filled in `items` order (sort
 * first) within 6,000 chars; a fact that doesn't fit is skipped. `""` when
 * there is no summary and no fact.
 */
export function memoryBlock(summary: string, items: readonly Pick<MemoryItem, "kind" | "text">[]): string {
  let out = BLOCK_HEADER;
  if (summary) out += `\n## Summary\n${summary}\n`;
  let len = chars(out);
  let facts = 0;
  const factsHeader = summary ? "## Facts\n" : "\n## Facts\n";
  for (const item of items) {
    const line = `- (${item.kind}) ${item.text}\n`;
    const header = facts === 0 ? factsHeader : "";
    const need = chars(header) + chars(line);
    if (len + need > MEMORY_LIMITS.block) continue;
    out += header + line;
    len += need;
    facts++;
  }
  return !summary && facts === 0 ? "" : out;
}

/** `Memory.blockChars` for a summary and sorted active facts. */
export const blockChars = (memory: Pick<Memory, "summary" | "items">) => chars(memoryBlock(memory.summary, memory.items));
