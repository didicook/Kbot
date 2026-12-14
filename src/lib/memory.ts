// Memory rules (TASK-003), mirrored from src-tauri/src/memory.rs for the
// browser mock and, later, the Memory tab's counters (TASK-006). Lengths are
// Unicode code points (`[...text].length`), like Rust's `chars().count()` and
// SQLite's `length()`; `.length` counts UTF-16 units and would disagree on emoji.

import { formatListTime } from "./format.ts";
import { MEMORY_KINDS, MEMORY_LIMITS, memoryTokens, type Memory, type MemoryItem, type MemoryKind } from "./types.ts";

export const ITEM_LENGTH = "A memory can be 1–300 characters.";
export const PIN_LIMIT = "You can pin up to 20 memories.";
export const SUMMARY_LENGTH = "The summary can be up to 2,400 characters.";
/** R2: the bot already remembers 60 facts. */
export const tooMany = (botName: string) => `${botName} remembers 60 things at most. Remove or merge some first.`;
export const unknownItem = (itemId: string) => `unknown memory ${itemId}`;

// TASK-006: Memory tab, `/remember`, Clear History. Same texts as memory.rs.

/** Undo has no step left. Same text as `memory::NOTHING_TO_UNDO`. */
export const NOTHING_TO_UNDO = "Nothing to undo.";
/** `/remember` while the bot's saved config has memory off. Same text as `memory::memory_off`. */
export const memoryOff = (botName: string) => `${botName} has memory turned off. Turn it on in Edit › Memory.`;
/** The chat note `/remember` posts. Same text as `memory::remembered`. */
export const remembered = (text: string) => `Remembered: ${text}`;
/** `/remember` with nothing after it. */
export const REMEMBER_HINT = "Type what to remember after /remember";
/** `/remember` while the bot is being set up (UI-only check). */
export const FINISH_SETUP = "Finish or skip setup first.";
/** The prefix of every `flush_memory` / compaction error. */
export const UPDATE_FAILED_PREFIX = "Couldn't update memory: ";

/**
 * `/remember <text>` in the composer (plan B.5): `{ text }` when something
 * follows `/remember` (line breaks included), `{ empty: true }` for a bare
 * `/remember`, `null` when the text isn't this command.
 */
export function parseRemember(input: string): { text: string } | { empty: true } | null {
  const m = /^\/remember(?:\s+([\s\S]*))?$/.exec(input);
  if (!m) return null;
  const text = (m[1] ?? "").trim();
  return text ? { text } : { empty: true };
}

/**
 * A "/" menu pick (Enter or click). A command that takes text (`/remember`)
 * fills the composer with `/{name} ` and runs with no text, so its hint shows
 * at once (TC-006-03); the other commands clear the composer and run.
 */
export function menuPick(name: string, takesText: boolean): { text: string; arg?: string } {
  return takesText ? { text: `/${name} `, arg: "" } : { text: "" };
}

const grouped = new Intl.NumberFormat("en-US");

/** Meter: "~1,240 of 2,000 tokens · 23 of 60 memories". */
export function meterText(m: Pick<Memory, "blockChars" | "items">): string {
  const tokens = grouped.format(memoryTokens(m.blockChars));
  const max = grouped.format(memoryTokens(MEMORY_LIMITS.block));
  return `~${tokens} of ${max} tokens · ${m.items.length} of ${MEMORY_LIMITS.items} memories`;
}

/** "Last updated just now / 5 min ago / 3 h ago / {formatListTime}", or "Not updated yet". */
export function lastUpdatedText(updatedAt: number | null, now: number = Date.now()): string {
  if (updatedAt == null) return "Not updated yet";
  const ago = Math.max(0, now - updatedAt);
  if (ago < 60_000) return "Last updated just now";
  if (ago < 3_600_000) return `Last updated ${Math.floor(ago / 60_000)} min ago`;
  if (ago < 86_400_000) return `Last updated ${Math.floor(ago / 3_600_000)} h ago`;
  return `Last updated ${formatListTime(updatedAt, new Date(now))}`;
}

/** Group headings in the Memory tab. */
export const KIND_LABELS: Record<MemoryKind, string> = {
  profile: "Profile",
  preference: "Preferences",
  fact: "Facts",
  decision: "Decisions",
  task: "Tasks",
};

/** One option per kind for a select (singular). */
export const KIND_NAMES: Record<MemoryKind, string> = {
  profile: "Profile",
  preference: "Preference",
  fact: "Fact",
  decision: "Decision",
  task: "Task",
};

/** Facts grouped by kind in `MEMORY_KINDS` order; empty groups dropped; order inside kept. */
export function groupByKind<T extends Pick<MemoryItem, "kind">>(items: readonly T[]): { kind: MemoryKind; items: T[] }[] {
  return MEMORY_KINDS.map((kind) => ({ kind, items: items.filter((i) => i.kind === kind) })).filter((g) => g.items.length);
}

/**
 * The facts to list while one is being edited. If a background change (an
 * automatic update, another window) removed the edited fact, it stays at its
 * old place, so the edit in progress isn't lost; saving it then shows the
 * conflict banner (review r1 M1).
 */
export function keepEdited<T extends { id: string }>(items: readonly T[], edited?: { item: T; index: number }): T[] {
  if (!edited || items.some((i) => i.id === edited.item.id)) return [...items];
  const at = Math.min(Math.max(edited.index, 0), items.length);
  return [...items.slice(0, at), edited.item, ...items.slice(at)];
}

/**
 * TASK-011: the start version an open edit (or summary draft, or Undo click)
 * should carry after this tab's own write took memory from `base` to `saved`.
 * It moves only when it started at `base` and nothing else changed memory
 * (`saved === base + 1`); otherwise it stays, so a background change is still
 * refused as a conflict.
 */
export const afterOwnWrite = (start: number, base: number, saved: number) =>
  start === base && saved === base + 1 ? saved : start;

/**
 * TASK-011 (review r1 Major): whether `open` is the edit whose save is already
 * queued or running, so a blur or second Enter doesn't save it again. Compared
 * by fact, text and kind, not by object: `adopt` rebases an open edit by
 * replacing it with a new object (a new start), and that is still the same
 * edit. A second save would carry the start from before that rebase and be
 * refused as a false "Memory changed".
 */
export const isSavingEdit = (
  saving: { id: string; text: string; kind: string } | undefined,
  open: { id: string; text: string; kind: string } | undefined,
) => !!saving && !!open && saving.id === open.id && saving.text === open.text && saving.kind === open.kind;

/**
 * TASK-011: freshest wins. A loaded memory replaces the shown one unless it is
 * older (a late reload); an equal version is taken (e.g. a changed `error`).
 */
export const isFresher = (shown: { version: number } | undefined, next: { version: number }) =>
  !shown || next.version >= shown.version;

/** Clear History's flush failed: "Couldn't save memory: {reason}". */
export function saveMemoryError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const reason = text.startsWith(UPDATE_FAILED_PREFIX) ? text.slice(UPDATE_FAILED_PREFIX.length) : text;
  return `Couldn't save memory: ${reason}`;
}

/** Clear History with "Also forget": the chat was cleared, then forgetting failed. */
export const forgetFailed = (reason: string) => `Chat cleared, but couldn't forget memory: ${reason}`;

/** Length in code points. */
export const chars = (text: string) => [...text].length;

const REDACTED = "[redacted]";

/**
 * R10: replaces credentials with `[redacted]`. A labeled secret (`password: x`,
 * `api key=`, `mật khẩu:`) keeps its label; its value is redacted to the end of
 * the line. `pwd` followed by a path (`/`, `~`) is not a secret.
 */
export function redact(text: string): string {
  return (
    text
      .replace(/-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g, REDACTED)
      .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED)
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED)
      .replace(/\bgh[pousr]_[A-Za-z0-9]{30,}/g, REDACTED)
      // Rust's Unicode `\b` before the label; JS `\b` is ASCII-only and would
      // see a boundary inside "đmật khẩu". Labels first, then `pwd`, so a
      // skipped `pwd: /path` can't hide a later `password:` on its line.
      .replace(/(?<![\p{Alphabetic}\p{M}\p{Nd}\p{Pc}])(password|passwd|api[ _-]?key|mật khẩu)(\s*[:=]\s*)\S[^\r\n]*/giu, `$1$2${REDACTED}`)
      .replace(/(?<![\p{Alphabetic}\p{M}\p{Nd}\p{Pc}])(pwd)(\s*[:=]\s*)[^/~\s][^\r\n]*/giu, `$1$2${REDACTED}`)
  );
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

// TASK-007: refreshing long conversations (session rotation). Same texts as
// memory.rs / models.rs.

/** The "Refresh long conversations" options in Settings › AI Providers, in order. */
export const ROTATE_CHOICES = [
  { id: "off", tokens: 0, label: "Off" },
  { id: "50k", tokens: 50000, label: "50k" },
  { id: "100k", tokens: 100000, label: "100k" },
  { id: "150k", tokens: 150000, label: "150k" },
] as const;
export type RotateChoice = (typeof ROTATE_CHOICES)[number]["id"];

/** The option for a saved `memoryRotateTokens`; anything else shows the default, 100k. */
export function rotateChoice(tokens: number | null | undefined): RotateChoice {
  return ROTATE_CHOICES.find((c) => c.tokens === tokens)?.id ?? "100k";
}

/** The `memoryRotateTokens` an option saves. */
export function rotateTokens(choice: RotateChoice): number {
  return ROTATE_CHOICES.find((c) => c.id === choice)?.tokens ?? 100000;
}

/** The chat note a refreshed turn posts once. Same text as `memory::rotated`. */
export const rotated = (botName: string) => `Long conversation: started fresh and kept what ${botName} remembers.`;
/** `update_app_settings` with another value. Same text as `models::ROTATE_INVALID`. */
export const ROTATE_INVALID = "Choose when to refresh long conversations.";
