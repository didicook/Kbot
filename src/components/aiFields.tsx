import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { backend } from "../lib/api";
import type { AnyCliStatus } from "../lib/hooks";
import type { ModelOption } from "../lib/aiModels";
import type { AntigravityModels, CodexModels } from "../lib/types";

// The AI agent, model and effort pickers of Kbot > Settings…, also used by a
// bot's Edit > AI Provider to pick its own.

export {
  antigravityModelName,
  antigravityOptions,
  CLAUDE_MODELS,
  claudeModelName,
  codexOptions,
  EFFORTS,
  type ModelOption,
  PROVIDERS,
  providerLabel,
  withSaved,
} from "../lib/aiModels";

/** A model list being loaded; `failed` when it couldn't be (or came back empty). */
export interface ModelListState<T> {
  models: T | undefined;
  failed: boolean;
  /** Loads the list again ("Try again"). */
  retry: () => void;
}

/**
 * Loads a model list while `enabled`. The Rust commands don't reject when the
 * CLI can't list its models: they return an empty `models` (e.g. `agy models`
 * timed out, no Codex models cache), so an empty list counts as failed too;
 * its `configured` model is still kept.
 */
function useModelList<T extends { models: unknown[] }>(enabled: boolean, load: () => Promise<T>): ModelListState<T> {
  const [models, setModels] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The attempt that got a list: turning `enabled` off and on again (e.g.
  // reopening the AI chip's popover) doesn't load it again; Try again does.
  const loadedAt = useRef<number>(undefined);
  useEffect(() => {
    if (!enabled || loadedAt.current === attempt) return;
    let alive = true;
    load()
      .then((m) => {
        if (!alive) return;
        setModels(m);
        setFailed(m.models.length === 0);
        if (m.models.length > 0) loadedAt.current = attempt;
      })
      .catch((e) => {
        console.error(e);
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [enabled, attempt]);
  const retry = useCallback(() => {
    setModels(undefined);
    setFailed(false);
    setAttempt((a) => a + 1);
  }, []);
  return { models, failed, retry };
}

/** The models Codex offers, loaded while `enabled`, with failure and retry. */
export const useCodexModelList = (enabled: boolean) => useModelList(enabled, backend.codexModels);

/** The models Codex offers, loaded while `enabled`. */
export const useCodexModels = (enabled: boolean): CodexModels | undefined => useCodexModelList(enabled).models;

/** The models Antigravity offers (`agy models`, a few seconds), loaded while `enabled`, with failure and retry. */
export const useAntigravityModelList = (enabled: boolean) => useModelList(enabled, backend.antigravityModels);

/** The models Antigravity offers (`agy models`, a few seconds), loaded while `enabled`. */
export const useAntigravityModels = (enabled: boolean): AntigravityModels | undefined =>
  useAntigravityModelList(enabled).models;

function statusText(status: AnyCliStatus, setupHint: string): string {
  switch (status.state) {
    case "ready":
      if ("subscription" in status) return "Claude Code is installed and signed in";
      if (!("account" in status)) return "Antigravity CLI is installed and signed in";
      return status.account === "ChatGPT" || status.account === "an API key"
        ? "Codex CLI is installed and signed in"
        : `Codex CLI is installed and set up with ${status.account}`;
    case "notInstalled":
      return `Not installed yet. ${setupHint}`;
    case "loggedOut":
      return `Installed but not signed in. ${setupHint}`;
    case "notSubscription":
      return `Claude Code is signed in with ${status.authMethod}, not a Claude subscription`;
  }
}

/** Stands in for a model list that is still loading. */
export function ModelsLoading() {
  return (
    <p className="shrink-0 rounded-xl border border-modal-line px-4 py-3 text-[13px] text-hint" data-testid="models-loading">
      Loading models…
    </p>
  );
}

/** Stands in for a model list that couldn't be loaded. */
export function ModelsFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      className="flex shrink-0 items-center justify-between gap-3 rounded-xl border border-modal-line px-4 py-3 text-[13px] text-hint"
      data-testid="models-failed"
    >
      <p>Couldn't load models</p>
      <button type="button" onClick={onRetry} className="shrink-0 font-medium text-ink hover:underline">
        Try again
      </button>
    </div>
  );
}

/** A CLI's state as a dot: grey while checking, green when ready, red when not. */
export function StatusDot({ status }: { status: AnyCliStatus | undefined }) {
  const dot = !status ? "bg-muted" : status.state === "ready" ? "bg-ok" : "bg-danger";
  return <span data-state={status?.state ?? "checking"} className={`size-1.5 shrink-0 rounded-full ${dot}`} />;
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return <p className="shrink-0 text-[13px] text-icon">{children}</p>;
}

/** Whether the provider's CLI is ready; `setupHint` says where its setup steps are. */
export function StatusLine({
  status,
  checking,
  onCheck,
  setupHint,
}: {
  status: AnyCliStatus | undefined;
  checking: boolean;
  onCheck: () => void;
  setupHint: string;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5 text-[12px] text-icon" data-testid="provider-status">
      <StatusDot status={status} />
      <p>{status ? statusText(status, setupHint) : "Checking…"}</p>
      {status && status.state !== "ready" && (
        <button type="button" disabled={checking} onClick={onCheck} className="ml-1 font-medium text-ink hover:underline disabled:opacity-50">
          {checking ? "Checking…" : "Check again"}
        </button>
      )}
    </div>
  );
}

export function SettingCard({ label, description, children }: { label: string; description: string; children: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-4 rounded-xl border border-modal-line py-3 pr-3 pl-4">
      <div className="flex flex-col gap-0.5">
        <p className="text-[14px] font-medium text-ink">{label}</p>
        <p className="text-[12px] text-hint">{description}</p>
      </div>
      {children}
    </div>
  );
}

/**
 * A row of mutually exclusive buttons that fills the width, or with `small`
 * the compact kind that sits at the end of a setting card.
 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  small,
}: {
  label: string;
  value: T;
  options: { id: T; label: string; icon?: ReactNode }[];
  onChange: (value: T) => void;
  small?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={`flex shrink-0 bg-bubble ${small ? "gap-0.5 rounded-lg p-0.5" : "gap-[3px] rounded-[10px] p-[3px]"}`}
    >
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => on || onChange(o.id)}
            className={`flex items-center justify-center gap-1.5 font-medium ${
              small ? "rounded-md px-2.5 py-[5px] text-[13px]" : "flex-1 rounded-lg px-3 py-[7px] text-[14px]"
            } ${on ? "bg-raised text-ink shadow-[0_1px_3px_rgba(0,0,0,0.12)]" : "text-icon hover:text-ink"}`}
          >
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function ModelList({
  label,
  options,
  value,
  onChange,
  compact,
}: {
  label: string;
  options: ModelOption[];
  value: string | null;
  onChange: (id: string | null) => void;
  /** Smaller rows with a one-line description, for the chat box's AI popover. */
  compact?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-modal-line">
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id ?? ""}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => on || onChange(o.id)}
            className={`flex items-center border-divider text-left not-first:border-t ${compact ? "gap-2.5 px-3 py-2" : "gap-3 px-4 py-2.5"} ${
              on ? "bg-sidebar" : "hover:bg-row-hover"
            }`}
          >
            <span
              className={`flex size-4 shrink-0 items-center justify-center rounded-full ${
                on ? "bg-ink" : "border-[1.5px] border-radio-line"
              }`}
            >
              {on && <span className="size-1.5 rounded-full bg-ink-inverse" />}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className={`truncate font-medium text-ink ${compact ? "text-[13px]" : "text-[14px]"}`}>{o.name}</span>
              <span className={`text-[12px] text-hint ${compact ? "truncate" : ""}`}>{o.description}</span>
            </span>
            {o.badge && (
              <span className="shrink-0 rounded-md bg-row-active px-2 py-[3px] text-[11px] font-medium text-icon">{o.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
