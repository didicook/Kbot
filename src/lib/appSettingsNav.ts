// Opens Kbot Settings from anywhere in the window (TASK-021: the Settings
// panel's "Set up Gmail" link opens Connectors › Gmail). App.tsx listens;
// no backend command, so the browser mock needs nothing for it.

/** Where Kbot Settings opens; nothing = its first tab, as ⌘, does. */
export interface AppSettingsTarget {
  tab: "connectors";
  /** A connector whose detail view opens. */
  connector?: "gmail";
}

type Listener = (target?: AppSettingsTarget) => void;

const listeners = new Set<Listener>();

/** Opens Kbot Settings, at `target` if given. */
export function openAppSettings(target?: AppSettingsTarget): void {
  listeners.forEach((listener) => listener(target));
}

/** Calls `listener` on every `openAppSettings`; returns the unsubscribe. */
export function onOpenAppSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
