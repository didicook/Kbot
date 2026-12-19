// The Permissions tab of Settings › Connectors › Gmail (TASK-024 A2): what
// bots may do with each Gmail tool. Pure, so `unit/gmailPermissions.test.ts`
// can check the texts and rules; `GmailPermissions.tsx` is thin over it.
// The rows follow `mcp_server::TOOLS` in Rust; keep both in sync.

import type { ToolPermission } from "./types";

/** One row of the tab: the tool's internal name, its name and what it does. */
export interface GmailToolRow {
  tool: string;
  name: string;
  description: string;
}

/** The rows, in `tools/list` order (`mcp_server::TOOLS`). */
export const GMAIL_TOOL_ROWS: readonly GmailToolRow[] = [
  {
    tool: "gmail_search_threads",
    name: "Search threads",
    description: "Find emails with a Gmail search. Sees subjects, senders and a short preview.",
  },
  { tool: "gmail_get_thread", name: "Get thread", description: "Read every email in a conversation." },
  { tool: "gmail_get_message", name: "Get message", description: "Read one email." },
  { tool: "gmail_list_labels", name: "List labels", description: "See the names of your Gmail labels." },
];

/** The dropdown's options, in order. */
export const PERMISSION_OPTIONS: readonly { value: ToolPermission; label: string }[] = [
  { value: "allow", label: "Always allow" },
  { value: "ask", label: "Needs approval" },
  { value: "block", label: "Blocked" },
];

/** A tool's permission when none is saved: every read tool is Always allow. */
export const DEFAULT_PERMISSION: ToolPermission = "allow";

export const PERMISSIONS_INTRO = "Choose what bots can do with Gmail.";
export const PERMISSIONS_FOOTER =
  "Applies when a bot uses Gmail in chat or a job. Emails you add to a job in its settings are always included.";

/** Under the rows when a change couldn't be saved. */
export const saveError = (error: string) => `Couldn't save: ${error}`;
/** In place of the rows when the permissions couldn't be loaded. */
export const loadError = (error: string) => `Couldn't load permissions: ${error}`;

/** The dropdown's screen-reader label for a row. */
export const permissionLabel = (name: string) => `${name} permission`;

const isPermission = (value: unknown): value is ToolPermission =>
  PERMISSION_OPTIONS.some((option) => option.value === value);

/**
 * Exactly one entry per row's tool: the saved value when it is valid, else
 * the default. Unknown keys are dropped.
 */
export function withDefaults(saved: Record<string, unknown>): Record<string, ToolPermission> {
  const out: Record<string, ToolPermission> = {};
  for (const { tool } of GMAIL_TOOL_ROWS) {
    const value = saved[tool];
    out[tool] = isPermission(value) ? value : DEFAULT_PERMISSION;
  }
  return out;
}

/** Whether `tool` is one of the rows (the mock's `Unknown Gmail tool` check). */
export const isGmailTool = (tool: string) => GMAIL_TOOL_ROWS.some((row) => row.tool === tool);

/** The mock's and Rust's text for a tool that isn't a row. */
export const unknownTool = (tool: string) => `Unknown Gmail tool: ${tool}`;
