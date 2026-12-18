// The Settings panel's Emails part (TASK-021, plan A2 / B6.1), kept free of
// React so `npm run test:unit` can run it. The stored feed is
// `{query, sinceLastRun, max}` (A.8); the panel's choice is derived from it.

import type { GmailFeed } from "./types.ts";

/** The "Which emails" choice. */
export type FeedMode = "unread" | "day" | "custom";

/** The "Up to" choices. */
export const FEED_MAX_CHOICES = [10, 25, 50, 100] as const;

/** What turning the switch on sets: Unread since the last run, up to 25. */
export const DEFAULT_FEED: GmailFeed = { query: "is:unread", sinceLastRun: true, max: 25 };

/** Google's page on Gmail search operators ("Gmail search help"). */
export const GMAIL_SEARCH_HELP = "https://support.google.com/mail/answer/7190";

const UNREAD_QUERY = "is:unread";
const DAY_QUERY = "newer_than:1d";

/** The choice a stored feed shows; anything that isn't a preset is a custom search. */
export function feedMode(f: GmailFeed): FeedMode {
  if (f.sinceLastRun && f.query === UNREAD_QUERY) return "unread";
  if (!f.sinceLastRun && f.query === DAY_QUERY) return "day";
  return "custom";
}

/** The feed saved for a choice; `custom` is the typed search, kept as typed. */
export function feedFor(mode: FeedMode, custom: string, max: number): GmailFeed {
  switch (mode) {
    case "unread":
      return { query: UNREAD_QUERY, sinceLastRun: true, max };
    case "day":
      return { query: DAY_QUERY, sinceLastRun: false, max };
    case "custom":
      return { query: custom, sinceLastRun: false, max };
  }
}

/** Whether the panel may save it: only an empty custom search can't (Rust `GmailFeed::validate`). */
export function feedValid(f: GmailFeed | null): boolean {
  if (!f) return true;
  return f.sinceLastRun || f.query.trim() !== "";
}
