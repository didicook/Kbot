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

/**
 * The tab's values (Step 7 fix r1). `saved` is what the backend confirmed,
 * per tool; `pending` holds the change being saved for each tool whose save
 * is in flight (its row is disabled meanwhile). A failed save drops only its
 * own tool's pending change, so overlapping saves never put back another
 * row's unsaved value.
 */
export interface PermissionsState {
  saved: Record<string, ToolPermission>;
  pending: Record<string, ToolPermission>;
  error?: string;
}

/** The state once the permissions have loaded. */
export const loadedPermissions = (map: Record<string, unknown>): PermissionsState => ({
  saved: withDefaults(map),
  pending: {},
});

/** What each row's dropdown shows: its change in flight, else its saved value. */
export const shownPermissions = (state: PermissionsState): Record<string, ToolPermission> => ({
  ...state.saved,
  ...state.pending,
});

/** Whether `tool`'s save is in flight. */
export const isSaving = (state: PermissionsState, tool: string) => tool in state.pending;

const withoutTool = (pending: Record<string, ToolPermission>, tool: string) => {
  const rest = { ...pending };
  delete rest[tool];
  return rest;
};

/**
 * Saves `tool`'s new permission. `update` applies a change to the current
 * state (React's functional `setState`), so each response is applied to the
 * state as it is then, never to a snapshot taken when the save started. On
 * success only `tool`'s saved value is taken from the backend's answer; on
 * failure only `tool`'s change is undone, and the error is shown.
 */
export async function savePermission(
  update: (change: (state: PermissionsState) => PermissionsState) => void,
  save: (tool: string, permission: ToolPermission) => Promise<Record<string, unknown>>,
  errorText: (e: unknown) => string,
  tool: string,
  permission: ToolPermission,
): Promise<void> {
  update((s) => ({ ...s, pending: { ...s.pending, [tool]: permission } }));
  try {
    const map = withDefaults(await save(tool, permission));
    update((s) => ({
      saved: { ...s.saved, [tool]: map[tool] },
      pending: withoutTool(s.pending, tool),
      error: undefined,
    }));
  } catch (e) {
    update((s) => ({ ...s, pending: withoutTool(s.pending, tool), error: saveError(errorText(e)) }));
  }
}

/** Whether `tool` is one of the rows (the mock's `Unknown Gmail tool` check). */
export const isGmailTool = (tool: string) => GMAIL_TOOL_ROWS.some((row) => row.tool === tool);

/** The mock's and Rust's text for a tool that isn't a row. */
export const unknownTool = (tool: string) => `Unknown Gmail tool: ${tool}`;
