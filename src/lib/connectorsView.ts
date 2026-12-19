// The Connectors screen's logic (TASK-019), kept free of React and of the
// backend so `npm run test:unit` can run it: list sections and row labels,
// the help addresses, which error a failed sign-in shows, the Gmail action
// store and the list feed. The components in src/components/connectors/ are
// thin views over this.

import { CANCELLED, SIGN_IN_EXPIRED } from "./connectors.ts";
import type { Connector, ConnectorStatus, HelpTopic } from "./types.ts";

/** Gmail as the screen sees it: nothing imported, or the row's status. */
export type GmailState = "none" | ConnectorStatus;

/**
 * The pages the help links open (same as `connectors.rs`, plan B2): two
 * README sections and Google's Gmail search help (TASK-021).
 */
export const HELP_URLS: Record<HelpTopic, string> = {
  setup: "https://github.com/didicook/Kbot#connect-gmail",
  publish: "https://github.com/didicook/Kbot#publish-your-app",
  search: "https://support.google.com/mail/answer/7190",
};

/** `open_connector_help` with a topic other than `setup` / `publish` / `search`. */
export const UNKNOWN_HELP_TOPIC = "Unknown help topic";

export const isHelpTopic = (topic: string): topic is HelpTopic =>
  Object.prototype.hasOwnProperty.call(HELP_URLS, topic);

/** `[]` → `none`; else the Gmail row's status. */
export function gmailState(list: readonly Connector[]): GmailState {
  return list.find((c) => c.id === "gmail")?.status ?? "none";
}

/** The status at the right of a list row (plan A3). */
export function rowStatus(state: GmailState): string {
  switch (state) {
    case "none":
      return "Not set up";
    case "client_only":
      return "Not connected";
    case "connected":
      return "Connected";
    case "reconnect":
      return SIGN_IN_EXPIRED;
  }
}

/** Connected or sign-in expired: set up, listed under Active (decision U4). */
export const isActive = (state: GmailState) => state === "connected" || state === "reconnect";

export interface ConnectorRow {
  id: "gmail";
  name: string;
  state: GmailState;
  status: string;
}

export interface Sections {
  active: ConnectorRow[];
  available: ConnectorRow[];
  /** A filter is typed and no row matches it. */
  noMatch: boolean;
}

/**
 * The list view's rows (plan A3): Gmail is always a row; rows whose name
 * contains the filter (trimmed, any case) are split into Active and
 * Available.
 */
export function sections(list: readonly Connector[], filter: string): Sections {
  const state = gmailState(list);
  const rows: ConnectorRow[] = [{ id: "gmail", name: "Gmail", state, status: rowStatus(state) }];
  const needle = filter.trim().toLowerCase();
  const shown = rows.filter((r) => r.name.toLowerCase().includes(needle));
  return {
    active: shown.filter((r) => isActive(r.state)),
    available: shown.filter((r) => !isActive(r.state)),
    noMatch: shown.length === 0,
  };
}

/** The list view's text when no row matches the filter. */
export const noMatchText = (filter: string) => `No connectors match "${filter.trim()}"`;

/**
 * The text a failed Connect / Reconnect shows, or `undefined` for none: a
 * Cancel the user pressed shows nothing (R4); any other failure, even
 * `CANCELLED` from something else, shows its text.
 */
export function shownError(text: string, ownCancel: boolean): string | undefined {
  return ownCancel && text === CANCELLED ? undefined : text;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Gmail actions (plan B4.2): one store per app, so leaving the view or
// closing Settings while the sign-in waits keeps "Finish in your browser…"
// and a late error (decision U8).

/** The buttons whose errors show inline under them (Reconnect is `connect`). */
export type GmailAction = "import" | "change" | "connect";

export interface GmailActionState {
  /** The file action running, if any (its button is disabled). */
  busy: "import" | "change" | null;
  /** A sign-in is waiting for the browser. */
  waiting: boolean;
  error?: { action: GmailAction; text: string };
}

/** The backend calls the actions need (`backend` in the app, a fake in tests). */
export interface GmailActionApi {
  importGoogleClientFile(): Promise<Connector | null>;
  connectGmail(): Promise<unknown>;
  cancelConnect(): Promise<boolean>;
}

export interface GmailActions {
  get(): GmailActionState;
  subscribe(listener: () => void): () => void;
  /** Another action started in the view: the error line goes away. */
  clearError(): void;
  /** Import client JSON… / Change…: the file dialog, then the import. */
  importFile(action: "import" | "change"): Promise<void>;
  /** Connect / Reconnect: waits until the sign-in ends. */
  connect(): Promise<void>;
  /** Cancel while waiting: ends the sign-in without an error. */
  cancel(): Promise<void>;
}

/** `onDone` runs after an action changed something (the list is reloaded then). */
export function createGmailActions(api: GmailActionApi, onDone: () => void = () => {}): GmailActions {
  let state: GmailActionState = { busy: null, waiting: false };
  const listeners = new Set<() => void>();
  // The latest Connect; an older one that settles later changes nothing.
  let attempt = 0;
  let ownCancel = false;

  const set = (patch: Partial<GmailActionState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    clearError() {
      if (state.error) set({ error: undefined });
    },
    async importFile(action) {
      if (state.busy) return;
      set({ busy: action, error: undefined });
      try {
        // `null`: the dialog was closed without a file; nothing changes.
        if (await api.importGoogleClientFile()) onDone();
        set({ busy: null });
      } catch (e) {
        set({ busy: null, error: { action, text: message(e) } });
      }
    },
    async connect() {
      const me = ++attempt;
      ownCancel = false;
      set({ waiting: true, error: undefined });
      try {
        await api.connectGmail();
        if (me !== attempt) return;
        set({ waiting: false });
        onDone();
      } catch (e) {
        if (me !== attempt) return;
        const text = shownError(message(e), ownCancel);
        set({ waiting: false, error: text === undefined ? undefined : { action: "connect", text } });
      }
    },
    async cancel() {
      ownCancel = true;
      const wasWaiting = await api.cancelConnect().catch(() => false);
      // Nothing was waiting in the backend: the sign-in already ended.
      if (!wasWaiting && state.waiting) set({ waiting: false });
    },
  };
}

// ---------------------------------------------------------------------------
// The connector list (plan B4.1): `kbot://connectors` events, plus loads.

export interface ConnectorFeedApi {
  connectors(): Promise<Connector[]>;
  onConnectors(cb: (list: Connector[]) => void): () => void;
}

export interface ConnectorFeed {
  /** Loads the list again (after an action, in case an event was missed). */
  reload(): void;
  /** Unsubscribes; nothing is reported after this. */
  stop(): void;
}

/**
 * Subscribes first, then loads. Every event replaces the list; a load that
 * resolves after an event arrived is dropped (the event is newer).
 */
export function createConnectorFeed(
  api: ConnectorFeedApi,
  onList: (list: Connector[]) => void,
  onError: (text: string) => void,
): ConnectorFeed {
  let version = 0;
  let alive = true;
  const off = api.onConnectors((list) => {
    version++;
    if (alive) onList(list);
  });
  const reload = () => {
    const at = version;
    api.connectors().then(
      (list) => alive && at === version && onList(list),
      (e) => alive && at === version && onError(message(e)),
    );
  };
  reload();
  return {
    reload,
    stop() {
      alive = false;
      off();
    },
  };
}
