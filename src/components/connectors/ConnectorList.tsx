import { type ConnectorRow, noMatchText, sections } from "../../lib/connectorsView";
import type { Connector } from "../../lib/types";
import { SectionLabel } from "../aiFields";
import { MailIcon } from "../Icons";

/** The Connectors list (plan A3): filter box, Active and Available. */
export function ConnectorList({
  list,
  filter,
  onFilter,
  onOpen,
}: {
  list: Connector[];
  filter: string;
  onFilter: (filter: string) => void;
  onOpen: (id: string) => void;
}) {
  const { active, available, noMatch } = sections(list, filter);

  return (
    <>
      <input
        type="text"
        aria-label="Filter connectors"
        placeholder="Filter connectors"
        value={filter}
        onChange={(e) => onFilter(e.target.value)}
        className="selectable w-full shrink-0 rounded-[10px] border border-field-line bg-surface px-2.5 py-[7px] text-[13.5px] text-ink placeholder:text-hint"
      />
      {noMatch ? (
        <p className="pt-2 text-[13px] text-hint">{noMatchText(filter)}</p>
      ) : (
        <>
          <Section title="Active" rows={active} onOpen={onOpen} />
          <Section title="Available" rows={available} onOpen={onOpen} />
        </>
      )}
    </>
  );
}

/** A titled group of rows; nothing at all when it has none. */
function Section({ title, rows, onOpen }: { title: string; rows: ConnectorRow[]; onOpen: (id: string) => void }) {
  if (rows.length === 0) return null;
  return (
    <section aria-label={title} className="flex shrink-0 flex-col gap-1.5 pt-2">
      <SectionLabel>{title}</SectionLabel>
      <div className="flex flex-col overflow-hidden rounded-xl border border-modal-line">
        {rows.map((row) => (
          <button
            key={row.id}
            type="button"
            aria-label={row.name}
            data-status={row.state}
            onClick={() => onOpen(row.id)}
            className="flex items-center gap-3 border-divider px-4 py-2.5 text-left not-first:border-t hover:bg-row-hover"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sidebar text-icon">
              <MailIcon size={20} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[14px] font-medium text-ink">{row.name}</span>
              <span className="truncate text-[12px] text-hint">Connector · Your Google client</span>
            </span>
            <span className={`shrink-0 text-[12.5px] ${row.state === "reconnect" ? "text-danger" : "text-icon"}`}>
              {row.status}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
