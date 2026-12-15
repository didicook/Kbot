// Edit › Memory (TASK-006, plan A.2 / B.4): what a bot remembers between
// conversations. The switch is part of the Edit dialog's draft (saved with
// Save); everything else writes to the database at once and never waits for
// the dialog's Save or for the bot's reply.
//
// TASK-011: the tab's own writes run one after another and each applies the
// memory it returns at once, without waiting for the `kbot://memory` reload.
// An edit, summary draft or Undo click that started from the version just
// before such a write moves on to the version after it, so the user's own
// writes are never refused as "Memory changed"; a background change still is.

import { type FocusEvent, type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { backend, errorText } from "../lib/api";
import {
  afterOwnWrite,
  chars,
  cleanFact,
  groupByKind,
  isFresher,
  isSavingEdit,
  ITEM_LENGTH,
  keepEdited,
  KIND_LABELS,
  KIND_NAMES,
  lastUpdatedText,
  meterText,
  NOTHING_TO_UNDO,
  PIN_LIMIT,
  SUMMARY_LENGTH,
  tooMany,
} from "../lib/memory";
import { type Bot, type Memory, MEMORY_CHANGED, MEMORY_KINDS, MEMORY_LIMITS, type MemoryItem, type MemoryKind } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";
import { Body } from "./EditBotDialog";
import { secondaryButton, Switch } from "./fields";
import { PencilIcon, PinIcon, SmallTrashIcon } from "./Icons";

const grouped = new Intl.NumberFormat("en-US");
const field =
  "selectable w-full rounded-[10px] border border-composer-line bg-surface px-3.5 py-2.5 text-[14px] text-ink focus:border-ink focus:shadow-[0_0_0_0.5px_var(--color-ink)] disabled:bg-bubble";
const select =
  "h-9 shrink-0 rounded-[10px] border border-composer-line bg-surface px-2 text-[13px] text-ink focus:border-ink disabled:bg-bubble";
const iconButton =
  "flex size-7 shrink-0 items-center justify-center rounded-md text-icon hover:bg-row-hover disabled:opacity-40 disabled:hover:bg-transparent";
const dangerButton =
  "rounded-[15px] border border-button-line bg-surface px-[13px] py-1.5 text-[13px] font-medium text-danger disabled:opacity-50";

/**
 * A fact row in edit mode, with the memory version it started from, and the
 * fact and its place in the list when the edit started (kept listed if a
 * background change removes it).
 */
interface FactEdit {
  id: string;
  text: string;
  kind: MemoryKind;
  start: number;
  item: MemoryItem;
  index: number;
  error?: string;
}

export function MemoryTab({
  bot,
  enabled,
  savedEnabled,
  onEnabledChange,
  onClose,
}: {
  bot: Bot;
  /** The switch as it is in the dialog's draft. */
  enabled: boolean;
  /** The switch as saved (`bot.config.memory`). */
  savedEnabled: boolean;
  onEnabledChange: (on: boolean) => void;
  onClose: () => void;
}) {
  const [memory, setMemory] = useState<Memory>();
  const [now, setNow] = useState(() => Date.now());
  // One line under the buttons: what the last action did, or why it failed.
  const [notice, setNotice] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  // Summary being edited (null = showing the saved one) and the version it started from.
  const [summaryDraft, setSummaryDraftState] = useState<string | null>(null);
  const summaryRef = useRef<string | null>(null);
  const summaryStart = useRef<number | undefined>(undefined);
  const [edit, setEditState] = useState<FactEdit>();
  const editRef = useRef<FactEdit | undefined>(undefined);
  // The edit whose save is queued or running (Enter then blur saves it once).
  // Matched by `isSavingEdit`, since `adopt` replaces the open edit object.
  const saving = useRef<FactEdit | undefined>(undefined);
  const [addText, setAddText] = useState("");
  const [addKind, setAddKind] = useState<MemoryKind>("fact");
  const [addError, setAddError] = useState<string>();
  const alive = useRef(true);
  // The memory the tab shows, set at once (not after the render).
  const loaded = useRef<Memory | undefined>(undefined);
  // The tab's own writes run in this order (TASK-011).
  const lastWrite = useRef<Promise<unknown>>(Promise.resolve());
  // Undo clicks whose write hasn't run yet, with the version each was made on.
  const undoClicks = useRef(new Set<{ start: number }>());
  const botId = bot.id;

  const setSummaryDraft = (value: string | null) => {
    summaryRef.current = value;
    setSummaryDraftState(value);
  };
  const setEdit = (value: FactEdit | undefined) => {
    editRef.current = value;
    setEditState(value);
  };

  /** Shows a loaded memory unless the tab already shows a newer one (TASK-011). */
  const show = useCallback((m: Memory) => {
    if (!isFresher(loaded.current, m)) return;
    loaded.current = m;
    if (alive.current) setMemory(m);
  }, []);

  const reload = useCallback(async () => {
    try {
      const m = await backend.botMemory(botId);
      if (alive.current) show(m);
    } catch (e) {
      if (alive.current) setFailure(errorText(e));
    }
  }, [botId, show]);

  // Load, then follow every change of this bot's memory (compaction, another
  // window, our own writes). Local edits live in their own state, so a
  // refresh never drops them.
  useEffect(() => {
    alive.current = true;
    loaded.current = undefined;
    void reload();
    const off = backend.onMemory((e) => e.botId === botId && void reload());
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      alive.current = false;
      off();
      clearInterval(tick);
    };
  }, [botId, reload]);

  // R-5: a changed, valid summary still being typed when the dialog closes is
  // saved once, after the tab's own writes still running (TASK-011). The tab
  // is gone, so a refusal (a conflict, a failure) can only be logged (review
  // r1 m2).
  useEffect(
    () => () => {
      const draft = summaryRef.current;
      if (draft === null || chars(draft) > MEMORY_LIMITS.summary) return;
      lastWrite.current
        .catch(() => {})
        .then(() => {
          if (loaded.current && draft.trim() === loaded.current.summary) return;
          return backend.setMemorySummary(botId, draft, summaryStart.current);
        })
        .catch((e) => console.warn(`Couldn't save the memory summary when the dialog closed: ${errorText(e)}`));
    },
    [botId],
  );

  /** Runs a memory write; shows its error (or the conflict banner) in the tab. */
  const run = async <T,>(call: () => Promise<T>): Promise<T | undefined> => {
    setNotice(undefined);
    setFailure(undefined);
    try {
      return await call();
    } catch (e) {
      const text = errorText(e);
      if (!alive.current) return undefined;
      if (text === MEMORY_CHANGED) setConflict(true);
      else setFailure(text);
      return undefined;
    }
  };

  /**
   * The tab's own write took memory from `base` to `m`: show it, and move every
   * edit, summary draft and Undo click that started at `base` on to `m`
   * (`afterOwnWrite`), so they aren't refused for this write (TASK-011).
   */
  const adopt = (m: Memory, base: number) => {
    show(m);
    const e = editRef.current;
    if (e && alive.current) {
      const start = afterOwnWrite(e.start, base, m.version);
      if (start !== e.start) setEdit({ ...e, start });
    }
    if (summaryRef.current !== null && summaryStart.current !== undefined) {
      summaryStart.current = afterOwnWrite(summaryStart.current, base, m.version);
    }
    for (const click of undoClicks.current) click.start = afterOwnWrite(click.start, base, m.version);
  };

  /**
   * Runs one of the tab's own writes after the previous one (so `base` is
   * exact) and applies the memory it returns at once. Errors show as `run`
   * shows them; nothing is applied then (TASK-011).
   */
  const write = (call: () => Promise<Memory | undefined>): Promise<Memory | undefined> => {
    const next = lastWrite.current
      .catch(() => {})
      .then(async () => {
        const base = loaded.current?.version;
        const m = await run(call);
        if (m && base !== undefined) adopt(m, base);
        return m;
      });
    lastWrite.current = next;
    return next;
  };

  const reloadAfterConflict = () => {
    setConflict(false);
    setSummaryDraft(null);
    setEdit(undefined);
    setFailure(undefined);
    void reload();
  };

  if (!memory) {
    return (
      <Body title="Memory" subtitle={subtitle(bot.name)} onClose={onClose}>
        {failure ? <p className="text-[12.5px] text-danger">{failure}</p> : <p className="text-[13px] text-hint">Loading…</p>}
      </Body>
    );
  }

  // Summary
  const summaryText = summaryDraft ?? memory.summary;
  const summaryLength = chars(summaryText);
  const summaryTooLong = summaryLength > MEMORY_LIMITS.summary;
  const saveSummary = async () => {
    const draft = summaryRef.current;
    if (draft === null || chars(draft) > MEMORY_LIMITS.summary) return;
    if (draft.trim() === (loaded.current ?? memory).summary) {
      setSummaryDraft(null);
      return;
    }
    // The start is read when the write runs: an earlier own write may have moved it.
    const m = await write(() => backend.setMemorySummary(botId, draft, summaryStart.current));
    // Only drop the draft if it wasn't changed again while saving. If it was,
    // `adopt` moved its start to this write, so the next save isn't a
    // conflict (review r1 m3).
    if (m && alive.current && summaryRef.current === draft) setSummaryDraft(null);
  };

  // Facts
  const pinned = memory.items.filter((i) => i.pinned).length;
  const full = memory.items.length >= MEMORY_LIMITS.items;

  const startEdit = (item: MemoryItem) =>
    setEdit({
      id: item.id,
      text: item.text,
      kind: item.kind,
      // What the tab has applied, which can be newer than this render (TASK-011).
      start: (loaded.current ?? memory).version,
      item,
      index: memory.items.findIndex((i) => i.id === item.id),
    });
  // The fact being edited stays listed even if a background change removed it.
  const listed = keepEdited(memory.items, edit);
  const finishEdit = async () => {
    const current = editRef.current;
    if (!current || isSavingEdit(saving.current, current)) return;
    const item = (loaded.current ?? memory).items.find((i) => i.id === current.id);
    if (!item) {
      // A background change removed (or merged) it while it was being edited:
      // a changed edit can't be saved, so keep it and show the conflict (M1).
      if (current.text !== current.item.text || current.kind !== current.item.kind) setConflict(true);
      else setEdit(undefined);
      return;
    }
    let text: string;
    try {
      text = cleanFact(current.text);
    } catch {
      setEdit({ ...current, error: ITEM_LENGTH });
      return;
    }
    const patch = { ...(text !== item.text ? { text } : {}), ...(current.kind !== item.kind ? { kind: current.kind } : {}) };
    if (!Object.keys(patch).length) {
      setEdit(undefined);
      return;
    }
    saving.current = current;
    const saved = await write(() => {
      // Read the start when the write runs: an earlier own write may have
      // moved it (TASK-011). The edit may be closed or replaced by then.
      const now = editRef.current;
      return backend.updateMemoryItem(botId, item.id, patch, now?.id === current.id ? now.start : current.start);
    });
    if (isSavingEdit(saving.current, current)) saving.current = undefined;
    // Close it only if it is still this edit, unchanged since the save started.
    const open = editRef.current;
    if (saved && alive.current && open?.id === current.id && open.text === current.text && open.kind === current.kind) {
      setEdit(undefined);
    }
  };

  const add = async () => {
    let text: string;
    try {
      text = cleanFact(addText);
    } catch {
      setAddError(ITEM_LENGTH);
      return;
    }
    setAddError(undefined);
    let added = false;
    await write(async () => {
      await backend.addMemoryItem(botId, addKind, text);
      added = true;
      // An add always moves the version by one, so memory read right after
      // it is exact for `adopt`; a background change in between makes it +2.
      return backend.botMemory(botId).catch(() => undefined);
    });
    if (added && alive.current) setAddText("");
  };

  // Buttons
  const inSetup = bot.setupState === "pending" || bot.editing;
  const updateBlocked = !savedEnabled ? "Save to turn memory on first." : inSetup ? "Available after setup." : undefined;
  const updateNow = async () => {
    const before = memory.version;
    setUpdating(true);
    setNotice(undefined);
    setFailure(undefined);
    try {
      await backend.flushMemory(botId);
      const m = await backend.botMemory(botId);
      if (!alive.current) return;
      show(m);
      setNotice(m.version !== before ? "Memory updated." : "Nothing new to remember.");
    } catch (e) {
      if (!alive.current) return;
      setFailure(errorText(e));
      void reload();
    } finally {
      if (alive.current) setUpdating(false);
    }
  };
  const undo = async () => {
    // The version the click was made on; an own write still running (an edit
    // saved by this same click's blur) moves it on (TASK-011).
    const click = { start: (loaded.current ?? memory).version };
    undoClicks.current.add(click);
    const m = await write(() => {
      undoClicks.current.delete(click);
      return backend.undoMemory(botId, click.start);
    });
    if (m && alive.current) setNotice("Undid the last change.");
  };

  return (
    <Body title="Memory" subtitle={subtitle(bot.name)} onClose={onClose}>
      <div className="rounded-xl border border-modal-line py-0.5 pr-3.5 pl-4">
        <Switch checked={enabled} onChange={onEnabledChange}>
          <span className="flex flex-col gap-0.5">
            <span className="text-[14px] text-ink">Remember things between conversations</span>
            <span className="text-[12px] text-hint">
              {`${bot.name} keeps a short summary and facts from your chats and uses them in new conversations. Changing this starts a new conversation.`}
            </span>
          </span>
        </Switch>
      </div>

      {memory.error && (
        <p role="alert" className="text-[12.5px] leading-[18px] text-danger">
          {`${memory.error} Automatic updates are paused until Kbot restarts. Update now tries again.`}
        </p>
      )}

      <div className="flex flex-col gap-1.5" aria-label="Memory usage" role="group">
        <p className="text-[13px] text-ink">{meterText(memory)}</p>
        <div className="h-1 overflow-hidden rounded-full bg-bubble">
          <div
            className="h-full rounded-full bg-switch-on"
            style={{ width: `${Math.min(100, (memory.blockChars / MEMORY_LIMITS.block) * 100)}%` }}
          />
        </div>
        <p className="text-[12px] text-hint">{lastUpdatedText(memory.updatedAt, now)}</p>
      </div>

      {conflict && (
        <div role="alert" className="flex items-center gap-3 rounded-xl bg-danger-bg px-3.5 py-2.5">
          <p className="min-w-0 flex-1 text-[12.5px] leading-[18px] text-danger">{MEMORY_CHANGED}</p>
          <button type="button" onClick={reloadAfterConflict} className={secondaryButton}>
            Reload
          </button>
        </div>
      )}

      {!enabled && (
        <p className="rounded-xl bg-bubble px-3.5 py-2.5 text-[12.5px] text-subtle">
          {`${bot.name} won't use or update this memory while the switch is off.`}
        </p>
      )}

      <fieldset disabled={!enabled} className={`flex min-w-0 flex-col gap-[18px] ${enabled ? "" : "opacity-60"}`}>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <label htmlFor="memory-summary" className="text-[13px] text-subtle">
              Summary
            </label>
            <span className={`text-[12px] ${summaryTooLong ? "text-danger" : "text-hint"}`}>
              {grouped.format(summaryLength)}/{grouped.format(MEMORY_LIMITS.summary)}
            </span>
          </div>
          <textarea
            id="memory-summary"
            rows={4}
            value={summaryText}
            placeholder="Nothing summarized yet."
            onFocus={() => {
              if (summaryRef.current === null) {
                const shown = loaded.current ?? memory;
                summaryStart.current = shown.version;
                setSummaryDraft(shown.summary);
              }
            }}
            onChange={(e) => setSummaryDraft(e.target.value)}
            onBlur={() => void saveSummary()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void saveSummary();
              } else if (e.key === "Escape") {
                // Reverts the text; doesn't close the dialog.
                e.preventDefault();
                setSummaryDraft(null);
                e.currentTarget.blur();
              }
            }}
            className={`${field} resize-none leading-[20px]`}
          />
          {summaryTooLong && <p className="text-[12px] text-danger">{SUMMARY_LENGTH}</p>}
        </div>

        <div className="flex flex-col gap-1.5">
          <p className="text-[13px] text-subtle">Facts</p>
          {listed.length === 0 ? (
            <p className="rounded-xl border border-modal-line px-3.5 py-3 text-[13px] text-hint">Nothing remembered yet.</p>
          ) : (
            groupByKind(listed).map((group) => (
              <div key={group.kind} className="flex flex-col gap-1">
                <p className="pt-1 text-[12px] font-medium text-hint">{KIND_LABELS[group.kind]}</p>
                <ul aria-label={KIND_LABELS[group.kind]} className="rounded-xl border border-modal-line">
                  {group.items.map((item) => (
                    <FactRow
                      key={item.id}
                      item={item}
                      edit={edit?.id === item.id ? edit : undefined}
                      pinDisabled={!item.pinned && pinned >= MEMORY_LIMITS.pinned}
                      onEdit={() => startEdit(item)}
                      onEditChange={(patch) => editRef.current && setEdit({ ...editRef.current, ...patch, error: undefined })}
                      onEditDone={() => void finishEdit()}
                      onEditCancel={() => setEdit(undefined)}
                      onPin={() => void write(() => backend.updateMemoryItem(botId, item.id, { pinned: !item.pinned }))}
                      onDelete={() => void write(() => backend.deleteMemoryItem(botId, item.id))}
                    />
                  ))}
                </ul>
              </div>
            ))
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <label htmlFor="memory-add" className="text-[13px] text-subtle">
              Add a memory
            </label>
            <span className={`text-[12px] ${chars(addText) > MEMORY_LIMITS.item ? "text-danger" : "text-hint"}`}>
              {chars(addText)}/{MEMORY_LIMITS.item}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              id="memory-add"
              value={addText}
              disabled={full}
              placeholder="Something to remember"
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                setAddText(e.target.value);
                setAddError(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault(); // not the dialog's Save
                  void add();
                }
              }}
              className={`${field} h-9 py-1.5`}
            />
            <select
              aria-label="Kind of the new memory"
              value={addKind}
              disabled={full}
              onChange={(e) => setAddKind(e.target.value as MemoryKind)}
              className={select}
            >
              {MEMORY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_NAMES[k]}
                </option>
              ))}
            </select>
            <button type="button" disabled={full} onClick={() => void add()} className={secondaryButton}>
              Add
            </button>
          </div>
          {full && <p className="text-[12px] text-hint">{tooMany(bot.name)}</p>}
          {addError && <p className="text-[12px] text-danger">{addError}</p>}
        </div>
      </fieldset>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!enabled || updating || !!updateBlocked}
            title={updateBlocked}
            onClick={() => void updateNow()}
            className={secondaryButton}
          >
            {updating ? "Updating…" : "Update now"}
          </button>
          <button
            type="button"
            disabled={!enabled || !memory.canUndo}
            title={memory.canUndo ? undefined : NOTHING_TO_UNDO}
            onClick={() => void undo()}
            className={secondaryButton}
          >
            Undo last update
          </button>
          <button type="button" onClick={() => setForgetting(true)} className={`${dangerButton} ml-auto`}>
            Forget everything
          </button>
        </div>
        {notice && (
          <p role="status" className="text-[12.5px] text-subtle">
            {notice}
          </p>
        )}
        {failure && (
          <p role="alert" className="text-[12.5px] leading-[18px] text-danger">
            {failure}
          </p>
        )}
      </div>

      {forgetting && (
        <ConfirmDialog
          title="Forget everything"
          message={`Delete everything ${bot.name} remembers: the summary and all ${memory.items.length} memories? This can't be undone, and Undo won't bring it back.`}
          confirmLabel="Forget everything"
          onConfirm={async () => {
            await backend.forgetMemory(botId);
            if (!alive.current) return;
            setSummaryDraft(null);
            setEdit(undefined);
            setNotice(undefined);
            setFailure(undefined);
            await reload();
          }}
          onClose={() => setForgetting(false)}
        />
      )}
    </Body>
  );
}

const subtitle = (name: string) => `What ${name} remembers between conversations. Memory changes save right away.`;

/** One fact: text, `you` / `auto` tag, pin, edit, delete; or the edit field. */
function FactRow({
  item,
  edit,
  pinDisabled,
  onEdit,
  onEditChange,
  onEditDone,
  onEditCancel,
  onPin,
  onDelete,
}: {
  item: MemoryItem;
  edit: FactEdit | undefined;
  pinDisabled: boolean;
  onEdit: () => void;
  onEditChange: (patch: Partial<FactEdit>) => void;
  onEditDone: () => void;
  onEditCancel: () => void;
  onPin: () => void;
  onDelete: () => void;
}) {
  const row = "flex flex-col gap-1 border-b border-divider px-3 py-2 last:border-b-0";
  if (edit) {
    // Leaving the row (not moving between its input and select) saves.
    const leave = (e: FocusEvent<HTMLLIElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onEditDone();
    };
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault(); // not the dialog's Save
        onEditDone();
      } else if (e.key === "Escape") {
        e.preventDefault(); // not the dialog's Escape
        onEditCancel();
      }
    };
    return (
      <li className={row} onBlur={leave} aria-label={`Editing ${item.text}`}>
        <div className="flex items-center gap-2">
          <input
            autoFocus
            aria-label="Memory text"
            value={edit.text}
            spellCheck={false}
            onChange={(e) => onEditChange({ text: e.target.value })}
            onKeyDown={keys}
            className="selectable h-8 min-w-0 flex-1 rounded-md border border-ink bg-surface px-2 text-[14px] text-ink"
          />
          <select
            aria-label="Kind"
            value={edit.kind}
            onChange={(e) => onEditChange({ kind: e.target.value as MemoryKind })}
            onKeyDown={keys}
            className={select}
          >
            {MEMORY_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_NAMES[k]}
              </option>
            ))}
          </select>
          <span className={`w-14 shrink-0 text-right text-[12px] ${chars(edit.text) > MEMORY_LIMITS.item ? "text-danger" : "text-hint"}`}>
            {chars(edit.text)}/{MEMORY_LIMITS.item}
          </span>
        </div>
        {edit.error && <p className="text-[12px] text-danger">{edit.error}</p>}
      </li>
    );
  }
  const tag = item.source === "user" ? "you" : "auto";
  return (
    <li className={`${row} group`} aria-label={item.text}>
      <div className="flex items-center gap-2">
        <p className="selectable min-w-0 flex-1 text-[14px] leading-[20px] break-words text-ink">{item.text}</p>
        <span
          title={tag === "you" ? "You added or edited this" : "Learned from your chats"}
          className={`shrink-0 rounded px-1.5 py-px text-[11px] font-medium ${
            tag === "you" ? "bg-row-active text-ink" : "bg-bubble text-hint"
          }`}
        >
          {tag}
        </span>
        <button
          type="button"
          aria-label={item.pinned ? `Unpin ${item.text}` : `Pin ${item.text}`}
          aria-pressed={item.pinned}
          disabled={pinDisabled}
          title={pinDisabled ? PIN_LIMIT : item.pinned ? "Unpin" : "Pin"}
          onClick={onPin}
          className={`${iconButton} ${item.pinned ? "text-ink" : ""}`}
        >
          <PinIcon filled={item.pinned} />
        </button>
        <button type="button" aria-label={`Edit ${item.text}`} title="Edit" onClick={onEdit} className={iconButton}>
          <PencilIcon color="currentColor" />
        </button>
        <button type="button" aria-label={`Delete ${item.text}`} title="Delete" onClick={onDelete} className={iconButton}>
          <SmallTrashIcon color="currentColor" />
        </button>
      </div>
    </li>
  );
}
