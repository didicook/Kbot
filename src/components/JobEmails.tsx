import { useState } from "react";
import { backend, errorText } from "../lib/api";
import { openAppSettings } from "../lib/appSettingsNav";
import { gmailState } from "../lib/connectorsView";
import { DEFAULT_FEED, FEED_MAX_CHOICES, type FeedMode, feedFor, feedMode } from "../lib/gmailFeed";
import type { GmailFeed } from "../lib/types";
import { useConnectors } from "./connectors/useConnectors";
import { Toggle } from "./fields";

const MODES: { mode: FeedMode; label: string }[] = [
  { mode: "unread", label: "Unread since the last run" },
  { mode: "day", label: "From the last 24 hours" },
  { mode: "custom", label: "Custom search" },
];

const link = "text-[12px] text-subtle underline";

/**
 * Settings panel › Scheduled job › Emails (TASK-021, plan A2): what a job
 * reads from Gmail before each run. Follows Gmail's state in Kbot Settings ›
 * Connectors; shows nothing until the connector list has loaded. The choice
 * and the custom text live here while editing (decision J6); every change
 * writes the feed into the draft. Key it by the saved feed so a reset draft
 * starts over.
 */
export function JobEmails({
  feed,
  name,
  onChange,
}: {
  feed: GmailFeed | null;
  /** Unique per panel, for the radio group. */
  name: string;
  onChange: (feed: GmailFeed | null) => void;
}) {
  const { list } = useConnectors();
  const [mode, setMode] = useState<FeedMode>(() => (feed ? feedMode(feed) : "unread"));
  const [custom, setCustom] = useState(() => (feed && feedMode(feed) === "custom" ? feed.query : ""));
  const [helpError, setHelpError] = useState<string>();

  if (!list) return null;
  const connected = gmailState(list) === "connected";
  const max = feed?.max ?? DEFAULT_FEED.max;
  const choose = (next: FeedMode) => {
    setMode(next);
    onChange(feedFor(next, custom, max));
  };
  const setUp = () => openAppSettings({ tab: "connectors", connector: "gmail" });
  const setUpLink = (
    <button type="button" onClick={setUp} className={link}>
      Set up Gmail
    </button>
  );

  return (
    <div className="flex flex-col gap-2" role="group" aria-label="Emails">
      <p className="text-[12px] font-semibold text-subtle">Emails</p>
      {!connected && !feed ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="text-[12px] text-hint">Connect Gmail to give this job emails.</p>
          {setUpLink}
        </div>
      ) : (
        <>
          <Toggle
            checked={!!feed}
            onChange={(on) => {
              if (!on) return onChange(null);
              setMode("unread");
              onChange(DEFAULT_FEED);
            }}
          >
            Include emails from Gmail
          </Toggle>
          {feed && (
            <>
              <div role="radiogroup" aria-label="Which emails" className="flex flex-col gap-1 pl-[23px]">
                {MODES.map((m) => (
                  <label key={m.mode} className="flex items-center gap-2 text-[13px] text-ink">
                    <input
                      type="radio"
                      name={`${name}-which-emails`}
                      checked={mode === m.mode}
                      onChange={() => choose(m.mode)}
                      className="accent-ink-strong"
                    />
                    {m.label}
                  </label>
                ))}
              </div>
              {mode === "custom" && (
                <div className="flex flex-col gap-1 pl-[23px]">
                  <input
                    aria-label="Gmail search"
                    placeholder="from:alice@example.com has:attachment"
                    spellCheck={false}
                    value={custom}
                    onChange={(e) => {
                      setCustom(e.target.value);
                      onChange(feedFor("custom", e.target.value, max));
                    }}
                    className="rounded-[8px] border border-field-line bg-surface px-2.5 py-1.5 text-[13px] text-ink"
                  />
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        setHelpError(undefined);
                        backend.openConnectorHelp("search").catch((e) => setHelpError(errorText(e)));
                      }}
                      className={link}
                    >
                      Gmail search help
                    </button>
                  </div>
                  {helpError && <p className="text-[12px] text-danger">{helpError}</p>}
                </div>
              )}
              <label className="flex items-center gap-2 pl-[23px] text-[13px] text-ink">
                Up to
                <select
                  aria-label="Up to"
                  value={max}
                  onChange={(e) => onChange({ ...feed, max: Number(e.target.value) })}
                  className="rounded-[8px] border border-field-line bg-surface px-2 py-1 text-[13px] text-ink"
                >
                  {/* A value outside the choices only comes from an edited file: shown as it is. */}
                  {(FEED_MAX_CHOICES as readonly number[]).includes(max) ? null : <option value={max}>{max} emails</option>}
                  {FEED_MAX_CHOICES.map((n) => (
                    <option key={n} value={n}>
                      {n} emails
                    </option>
                  ))}
                </select>
              </label>
              {connected && (
                <p className="text-[12px] leading-[17px] text-hint">
                  Kbot reads these emails before each run and adds them to the job's prompt.
                </p>
              )}
            </>
          )}
          {!connected && feed && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="text-[12px] text-danger">Gmail isn't connected, so this job won't run.</p>
              {setUpLink}
            </div>
          )}
        </>
      )}
    </div>
  );
}
