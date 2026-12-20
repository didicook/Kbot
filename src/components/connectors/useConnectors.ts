import { useEffect, useState, useSyncExternalStore } from "react";
import { backend } from "../../lib/api";
import { createConnectorFeed, createGmailActions, type GmailActionState } from "../../lib/connectorsView";
import type { Connector } from "../../lib/types";

// Every mounted list, so an action can reload them once it is done.
const reloads = new Set<() => void>();

/** Loads every open connector list again (an event may have been missed). */
export const reloadConnectors = () => reloads.forEach((reload) => reload());

/**
 * The Gmail actions of the Connectors screen (plan B4.2). Module level, so
 * leaving the view or closing Settings while the sign-in waits doesn't lose
 * "Finish in your browser…" or a late error (decision U8).
 */
export const gmailActions = createGmailActions(backend, reloadConnectors);

/** The Gmail action state, re-rendering on every change. */
export function useGmailActions(): GmailActionState {
  return useSyncExternalStore(gmailActions.subscribe, gmailActions.get);
}

/**
 * The connector list, kept current by `kbot://connectors` (plan B4.1).
 * `list` is `undefined` until the first load or event.
 */
export function useConnectors(): { list: Connector[] | undefined; error: string | undefined } {
  const [list, setList] = useState<Connector[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const feed = createConnectorFeed(
      backend,
      (next) => {
        setList(next);
        setError(undefined);
      },
      setError,
    );
    reloads.add(feed.reload);
    return () => {
      reloads.delete(feed.reload);
      feed.stop();
    };
  }, []);

  return { list, error };
}
