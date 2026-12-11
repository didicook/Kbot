import { type ReactNode, useEffect, useRef, useState } from "react";
import { backend, errorText } from "../lib/api";
import { saveMemoryError } from "../lib/memory";
import type { Bot } from "../lib/types";
import { secondaryButton } from "./fields";

const dangerButton =
  "rounded-[15px] bg-danger px-[13px] py-1.5 text-[13px] font-medium text-white disabled:opacity-50";

/**
 * The markup every small "are you sure?" dialog shares. Escape closes it and
 * no dialog under it (it is handled first and marked `defaultPrevented`).
 */
function DialogShell({
  title,
  message,
  onClose,
  children,
  buttons,
}: {
  title: string;
  message: string;
  onClose: () => void;
  /** Between the message and the buttons (a checkbox, an error). */
  children?: ReactNode;
  buttons: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim" onMouseDown={onClose}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-[340px] flex-col gap-2 rounded-2xl border border-modal-line bg-surface p-5 shadow-[0_20px_50px_rgba(0,0,0,0.2),0_2px_6px_rgba(0,0,0,0.06)]"
      >
        <p id="confirm-title" className="text-[15px] font-semibold text-ink">
          {title}
        </p>
        <p className="text-[13.5px] leading-[20px] text-subtle">{message}</p>
        {children}
        <div className="mt-2 flex justify-end gap-2">{buttons}</div>
      </div>
    </div>
  );
}

const ErrorLine = ({ text }: { text: string }) => <p className="text-[12.5px] leading-[18px] text-danger">{text}</p>;

/** A small "are you sure?" dialog for destructive actions; shows the error if `onConfirm` fails. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <DialogShell
      title={title}
      message={message}
      onClose={onClose}
      buttons={
        <>
          <button type="button" onClick={onClose} className={secondaryButton}>
            Cancel
          </button>
          <button type="button" autoFocus disabled={busy} onClick={() => void confirm()} className={dangerButton}>
            {confirmLabel}
          </button>
        </>
      }
    >
      {error && <ErrorLine text={error} />}
    </DialogShell>
  );
}

/**
 * "Clear History" from a bot's menu, or `/clear-history` in its chat
 * (TASK-006, plan A.6 / B.7). Unchecked "Also forget": saves what isn't in
 * memory yet (`flushMemory`, up to 60 s), then clears; if that fails, offers
 * Clear anyway. Checked: clears, then forgets (no flush).
 */
export function ClearHistoryDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const [forget, setForget] = useState(false);
  const [state, setState] = useState<"idle" | "saving" | "clearing">("idle");
  // Why the flush failed ("Couldn't save memory: …"): Clear anyway is offered.
  const [saveFailed, setSaveFailed] = useState<string>();
  const [error, setError] = useState<string>();
  // The chat was cleared but forgetting failed: only Close is left.
  const [clearedOnly, setClearedOnly] = useState(false);
  // Cancel while saving: a flush already started finishes in the background, nothing is cleared.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false; // StrictMode mounts twice
    return () => void (closed.current = true);
  }, []);

  const close = () => {
    closed.current = true;
    onClose();
  };

  const clear = async () => {
    setState("clearing");
    try {
      await backend.clearChat(bot.id);
    } catch (e) {
      if (!closed.current) {
        setError(errorText(e));
        setState("idle");
      }
      return false;
    }
    return true;
  };

  const confirm = async () => {
    setError(undefined);
    setSaveFailed(undefined);
    if (forget) {
      // Clear first: a refusal (the bot is replying) must not cost the memory.
      if (!(await clear())) return;
      try {
        await backend.forgetMemory(bot.id);
      } catch (e) {
        if (!closed.current) {
          setError(`Chat cleared, but couldn't forget memory: ${errorText(e)}`);
          setClearedOnly(true);
          setState("idle");
        }
        return;
      }
      close();
      return;
    }
    setState("saving");
    try {
      await backend.flushMemory(bot.id);
    } catch (e) {
      if (!closed.current) {
        setSaveFailed(saveMemoryError(e));
        setState("idle");
      }
      return;
    }
    if (closed.current) return;
    if (await clear()) close();
  };

  const clearAnyway = async () => {
    setError(undefined);
    if (await clear()) close();
  };

  const busy = state !== "idle";
  return (
    <DialogShell
      title="Clear History"
      message={`Delete all messages with ${bot.name}? Its settings are kept. This can't be undone.`}
      onClose={close}
      buttons={
        clearedOnly ? (
          <button type="button" autoFocus onClick={close} className={secondaryButton}>
            Close
          </button>
        ) : (
          <>
            <button type="button" onClick={close} className={secondaryButton}>
              Cancel
            </button>
            {saveFailed ? (
              <button type="button" autoFocus disabled={busy} onClick={() => void clearAnyway()} className={dangerButton}>
                Clear anyway
              </button>
            ) : (
              <button type="button" autoFocus disabled={busy} onClick={() => void confirm()} className={dangerButton}>
                {state === "saving" ? "Saving memory…" : "Clear History"}
              </button>
            )}
          </>
        )
      }
    >
      {!clearedOnly && (
        <label className="mt-1 flex items-center gap-2 text-[13px] text-ink">
          <input
            type="checkbox"
            checked={forget}
            disabled={busy || !!saveFailed}
            onChange={(e) => setForget(e.target.checked)}
            className="size-4 accent-[var(--color-danger)]"
          />
          {`Also forget what ${bot.name} remembers`}
        </label>
      )}
      {saveFailed && <ErrorLine text={saveFailed} />}
      {error && <ErrorLine text={error} />}
    </DialogShell>
  );
}

/** "Delete Chat" from a bot's menu, or `/delete` in its chat. */
export function DeleteBotDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  return (
    <ConfirmDialog
      title="Delete Chat"
      message={`Delete ${bot.name} with its messages and settings? This can't be undone.`}
      confirmLabel="Delete"
      onConfirm={() => backend.deleteBot(bot.id)}
      onClose={onClose}
    />
  );
}
