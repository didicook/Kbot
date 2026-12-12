import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { backend, errorText } from "../lib/api";
import {
  type AiPick,
  aiHeading,
  aiOf,
  type BotAi,
  botAntigravityOptions,
  botClaudeOptions,
  botCodexOptions,
  chipLabel,
  chipText,
  effectiveAi,
  FOLLOW_APP,
  isOwn,
  pickPatch,
  sameAi,
} from "../lib/botAi";
import { type AnyCliStatus, useAntigravityStatus, useAppSettings, useClaudeStatus, useCodexStatus, useProviderStatus } from "../lib/hooks";
import type { AntigravityModels, AppSettings, Bot, CodexModels, Effort, Provider } from "../lib/types";
import {
  EFFORTS,
  type ModelListState,
  ModelList,
  ModelsFailed,
  ModelsLoading,
  PROVIDERS,
  providerLabel,
  SectionLabel,
  Segmented,
  StatusDot,
  useAntigravityModelList,
  useCodexModelList,
} from "./aiFields";
import { ChevronDownIcon } from "./Icons";

// The chat box's AI chip: which AI agent, model and effort answer the bot's
// next message, and a popover to switch them. Each pick saves the bot at once;
// only AI fields change, so the conversation is kept.

const popoverSurface =
  "rounded-xl border border-modal-line bg-surface shadow-[0_8px_24px_rgba(0,0,0,0.12),0_1px_3px_rgba(0,0,0,0.06)]";

/**
 * Saves picks from the popover. What the popover shows is `pending` while a
 * save is in flight, so quick picks build on each other; saves run one after
 * another, and a failed one drops the picks queued behind it.
 */
function useBotAiPicker(bot: Bot, app: AppSettings) {
  const [pending, setPending] = useState<BotAi>();
  const [error, setError] = useState<string>();
  const latest = useRef(bot);
  latest.current = bot;
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  // Bumped by a failed save: picks queued before it are dropped.
  const epoch = useRef(0);
  // Saves queued or in flight; 0 = the chain has drained.
  const inFlight = useRef(0);
  // The chain drained but the bot's new config hadn't arrived yet: drop
  // `pending` on the next one, whatever it holds.
  const drained = useRef(false);
  const saved = aiOf(bot.config);
  const shown = pending ?? saved;

  // A new config (`kbot://bots`): show the saved bot again once it matches the
  // pick, or once our saves are done (another writer may have changed AI fields
  // too, so it may never match). Only `bot.config` is a dep on purpose: this
  // runs per new config, reading `pending` and `saved` as they are then.
  useEffect(() => {
    if (!pending) return;
    if (sameAi(saved, pending) || drained.current) {
      drained.current = false;
      setPending(undefined);
    }
  }, [bot.config]);

  const save = (patch: Partial<BotAi>) => {
    const next = { ...shown, ...patch };
    const mine = epoch.current;
    setPending(next);
    setError(undefined);
    drained.current = false;
    inFlight.current++;
    chain.current = chain.current.then(async () => {
      try {
        if (mine !== epoch.current) return;
        const result = await backend.updateBotConfig(latest.current.id, { ...latest.current.config, ...next });
        if (inFlight.current === 1) {
          // The last save: if its config is already shown, stop showing the pick;
          // else stop at the next config to arrive.
          if (sameAi(aiOf(latest.current.config), aiOf(result.config))) setPending(undefined);
          else drained.current = true;
        }
      } catch (e) {
        epoch.current++;
        setPending(undefined);
        setError(errorText(e));
      } finally {
        inFlight.current--;
      }
    });
  };

  return {
    shown,
    error,
    clearError: () => setError(undefined),
    pick: (p: AiPick) => {
      const patch = pickPatch(shown, app, p);
      if (patch) save(patch);
    },
    /** Returns whether it saved (the button that called it then goes away). */
    useKbot: () => {
      if (!isOwn(shown)) return false;
      save(FOLLOW_APP);
      return true;
    },
  };
}

export function AiChip(props: {
  bot: Bot;
  running: boolean;
  focusInput: () => void;
  onMoreSettings: () => void;
  /** The popover's heading and accessible name; defaults to "AI for {bot}". */
  heading?: string;
}) {
  const app = useAppSettings();
  // Nothing to show until Kbot Settings have loaded.
  return app ? <LoadedAiChip {...props} app={app} /> : null;
}

function LoadedAiChip({
  bot,
  app,
  running,
  focusInput,
  onMoreSettings,
  heading,
}: {
  bot: Bot;
  app: AppSettings;
  running: boolean;
  focusInput: () => void;
  onMoreSettings: () => void;
  heading?: string;
}) {
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const picker = useBotAiPicker(bot, app);
  const { clearError } = picker;

  // The chip reads the saved bot; the popover what it shows (a pick in flight).
  const saved = aiOf(bot.config);
  const eff = effectiveAi(saved, app);
  const shownProvider = effectiveAi(picker.shown, app).provider;
  const cli = useProviderStatus(eff.provider);
  const wants = (p: Provider) => eff.provider === p || (open && shownProvider === p);
  const codex = useCodexModelList(wants("codex"));
  const agy = useAntigravityModelList(wants("antigravity"));

  const text = chipText(saved, app, codex.models, agy.models);
  const full = chipLabel(text);
  const notReady = !!cli.status && cli.status.state !== "ready";

  // No deps on purpose: `clearError` is new each render but only calls the
  // stable `setError`, so the first one works the same.
  const close = useCallback(() => {
    setOpen(false);
    clearError();
  }, []);

  // Escape, clicks outside and focus moving out close it, while it's open.
  // Escape is taken in the capture phase so the settings panel and dialogs
  // don't also close.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
      focusInput();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || chipRef.current?.contains(target)) return;
      close();
      // Back to the message box, unless the click focused something else (e.g. the settings panel).
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active === document.body || chipRef.current?.contains(active)) focusInput();
      });
    };
    // Focus moving elsewhere (Tab, or a click into a field) closes it too.
    const onFocus = (e: FocusEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || chipRef.current?.contains(target)) return;
      close();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("focusin", onFocus);
    };
  }, [open, close, focusInput]);

  return (
    // Shrinks with the toolbar row (min-w-0 down the chain) so it never runs
    // under Send or out of the chat box; the text ellipsizes, the tooltip keeps it all.
    <div className="relative flex min-w-0 shrink">
      <button
        ref={chipRef}
        type="button"
        aria-label={`AI: ${full}`}
        title={full}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className={`flex min-w-0 max-w-[220px] items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] text-ink hover:bg-bubble ${
          open ? "bg-bubble" : ""
        }`}
      >
        {notReady && <span data-testid="ai-chip-not-ready" className="size-1.5 shrink-0 rounded-full bg-danger" />}
        <span className="min-w-0 truncate">
          {text.provider} · {text.model} <span className="text-hint">{text.effort}</span>
        </span>
        <ChevronDownIcon className="shrink-0" />
      </button>
      {open && (
        <AiPopover
          ref={popRef}
          heading={heading ?? aiHeading(bot.name)}
          app={app}
          running={running}
          picker={picker}
          codex={codex}
          agy={agy}
          onMoreSettings={() => {
            close();
            onMoreSettings();
          }}
        />
      )}
    </div>
  );
}

/** Focuses the checked AI agent row in the popover. */
const focusChecked = (ref: RefObject<HTMLDivElement | null>) =>
  ref.current?.querySelector<HTMLElement>('[aria-label="AI agent"] [aria-checked="true"]')?.focus();

function AiPopover({
  ref,
  heading,
  app,
  running,
  picker,
  codex,
  agy,
  onMoreSettings,
}: {
  ref: RefObject<HTMLDivElement | null>;
  /** "AI for {bot}", or "AI for {lead} (orchestrator)" in a team chat. */
  heading: string;
  app: AppSettings;
  running: boolean;
  picker: ReturnType<typeof useBotAiPicker>;
  codex: ModelListState<CodexModels>;
  agy: ModelListState<AntigravityModels>;
  onMoreSettings: () => void;
}) {
  const { shown, error, pick } = picker;
  const eff = effectiveAi(shown, app);
  const own = isOwn(shown);
  const statuses: Record<Provider, AnyCliStatus | undefined> = {
    claude: useClaudeStatus(true).status,
    codex: useCodexStatus(true).status,
    antigravity: useAntigravityStatus(true).status,
  };

  // Keyboard users land on the checked AI agent.
  useEffect(() => {
    focusChecked(ref);
  }, []);

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={heading}
      className={`${popoverSurface} absolute right-0 bottom-full z-30 mb-2 flex max-h-[min(560px,calc(100vh-140px))] w-[320px] flex-col gap-3.5 overflow-y-auto p-3.5`}
    >
      <div className="flex flex-col gap-0.5">
        <p className="truncate text-[14px] font-semibold text-ink">{heading}</p>
        <p className="text-[12px] text-hint" data-testid="ai-source">
          {own ? "This bot's own choice" : "Same as Kbot Settings"}
        </p>
        {running && <p className="text-[12px] text-icon">Applies from the next reply</p>}
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            Couldn't save: {error}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <SectionLabel>AI agent</SectionLabel>
        <div role="radiogroup" aria-label="AI agent" className="flex flex-col overflow-hidden rounded-xl border border-modal-line">
          {PROVIDERS.map((p) => {
            const on = p.id === eff.provider;
            const status = statuses[p.id];
            const notReady = !!status && status.state !== "ready";
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => on || pick({ provider: p.id })}
                className={`flex items-center gap-2.5 border-divider px-3 py-2 text-left not-first:border-t ${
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
                <span className="flex-1 text-[13px] font-medium text-ink">{p.label}</span>
                {notReady && <span className="text-[12px] text-hint">Not set up</span>}
                <StatusDot status={status} />
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <SectionLabel>{providerLabel(eff.provider)} model</SectionLabel>
        <ModelRows shown={shown} app={app} provider={eff.provider} codex={codex} agy={agy} onPick={(model) => pick({ model })} />
      </div>

      <div className="flex items-center justify-between gap-3">
        <SectionLabel>Reasoning effort</SectionLabel>
        <Segmented<Effort>
          label="Reasoning effort"
          small
          value={eff.effort}
          options={EFFORTS}
          onChange={(effort) => pick({ effort })}
        />
      </div>

      <div className="flex items-center gap-2 border-t border-divider pt-3">
        {own && (
          <button
            type="button"
            onClick={() => {
              // This button goes away; keep keyboard focus in the popover.
              // After the re-render, when the checked row may have moved.
              if (picker.useKbot()) requestAnimationFrame(() => focusChecked(ref));
            }}
            className="rounded-[14px] border border-cancel-line bg-surface px-3 py-[5px] text-[13px] font-medium text-ink"
          >
            Use Kbot Settings
          </button>
        )}
        <div className="flex-1" />
        <button type="button" onClick={onMoreSettings} className="text-[13px] font-medium text-icon hover:text-ink hover:underline">
          More settings…
        </button>
      </div>
    </div>
  );
}

/** The model rows for `provider`, as Edit > AI Provider lists them for this bot. */
function ModelRows({
  shown,
  app,
  provider,
  codex,
  agy,
  onPick,
}: {
  shown: BotAi;
  app: AppSettings;
  provider: Provider;
  codex: ModelListState<CodexModels>;
  agy: ModelListState<AntigravityModels>;
  onPick: (model: string | null) => void;
}) {
  if (provider === "claude") {
    return (
      <ModelList
        compact
        label="Claude model"
        options={botClaudeOptions(app, shown.model)}
        value={shown.model ?? app.defaultModel}
        onChange={onPick}
      />
    );
  }
  const list = provider === "codex" ? codex : agy;
  if (!list.models && !list.failed) return <ModelsLoading />;
  const options =
    provider === "codex"
      ? botCodexOptions(codex.models ?? { configured: null, models: [] }, app, shown.codexModel)
      : botAntigravityOptions(agy.models ?? { configured: null, models: [] }, app, shown.antigravityModel);
  return (
    <>
      {list.failed && <ModelsFailed onRetry={list.retry} />}
      <ModelList
        compact
        label={provider === "codex" ? "Codex model" : "Antigravity model"}
        options={options}
        value={provider === "codex" ? (shown.codexModel ?? app.codexModel) : (shown.antigravityModel ?? app.antigravityModel)}
        onChange={onPick}
      />
    </>
  );
}
