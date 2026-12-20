// The Gmail switch of a bot (TASK-023 plan A2.2), shared by Edit › Agent Info
// and the chat's settings panel. Not in `connectors.ts`: every export there
// is a connector message the README must quote (`unit/readme-gmail.test.ts`),
// and these are UI hints.

import type { Connector, Provider } from "./types";

export const GMAIL_HINT = "Search and read your email";
export const GMAIL_NOT_SET_UP = "Set up Gmail in Kbot Settings first";
export const GMAIL_NOT_ON_ANTIGRAVITY = "Not available on Antigravity yet";

/**
 * The Gmail switch's hint and whether it is disabled. The first match wins:
 * Antigravity (the CLI can't take an MCP server), then Gmail not connected
 * (`connectors` undefined = still loading, treated as not connected; "Sign-in
 * expired" doesn't count, like the run's own rule). A switch that is on is
 * never disabled, so access can always be removed (D8).
 */
export function gmailSwitch(
  provider: Provider | undefined,
  connectors: Connector[] | undefined,
  on: boolean,
): { hint: string; disabled: boolean } {
  const connected = connectors?.some((c) => c.id === "gmail" && c.status === "connected") ?? false;
  const hint = provider === "antigravity" ? GMAIL_NOT_ON_ANTIGRAVITY : connected ? GMAIL_HINT : GMAIL_NOT_SET_UP;
  return { hint, disabled: hint !== GMAIL_HINT && !on };
}
