import { useEffect, useState } from "react";
import { backend, errorText } from "../lib/api";
import type { Imported, ImportPreview } from "../lib/types";
import { BotAvatar } from "./avatars/BotAvatar";
import { primaryButton, secondaryButton } from "./fields";

/**
 * "Import…": what the picked file holds, and a warning that imported agents
 * run with full access, before new bots (or a team) are made from it.
 */
export function ImportDialog({
  path,
  onClose,
  onImported,
}: {
  path: string;
  onClose: () => void;
  onImported: (imported: Imported) => void;
}) {
  const [preview, setPreview] = useState<ImportPreview>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    backend
      .previewImport(path)
      .then((p) => live && setPreview(p))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [path]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const imported = await backend.importFile(path);
      onClose();
      onImported(imported);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const fileName = path.split(/[\\/]/).pop();
  const team = preview?.kind === "team";
  const scheduled = preview?.agents.filter((a) => a.scheduled).length ?? 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-[400px] flex-col gap-3 rounded-2xl border border-modal-line bg-surface p-5 shadow-[0_20px_50px_rgba(0,0,0,0.2),0_2px_6px_rgba(0,0,0,0.06)]"
      >
        <div className="flex flex-col gap-0.5">
          <p id="import-title" className="text-[15px] font-semibold text-ink">
            {preview ? (team ? `Import team “${preview.name}”` : `Import “${preview.name}”`) : "Import"}
          </p>
          <p className="truncate text-[12.5px] text-subtle" title={path}>
            {fileName}
          </p>
        </div>

        {!preview && !error && <p className="text-[13.5px] text-subtle">Reading the file…</p>}

        {preview && (
          <>
            <ul aria-label="Agents" className="-mx-1 flex min-h-0 flex-col gap-0.5 overflow-y-auto">
              {preview.agents.map((agent, i) => (
                <li key={i} className="flex items-center gap-2.5 rounded-lg px-1 py-1.5">
                  <BotAvatar avatar={agent.avatar} size={28} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <p className="truncate text-[13.5px] font-medium text-ink">{agent.name}</p>
                    {agent.about && <p className="truncate text-[12.5px] text-subtle">{agent.about}</p>}
                  </div>
                  <p className="shrink-0 text-[12px] text-hint">
                    {[agent.scheduled && "Scheduled", agent.webAccess && "Web", agent.extendedTools && "Your tools"]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </li>
              ))}
            </ul>
            <p className="text-[12.5px] leading-[18px] text-subtle">
              {team ? "These agents" : "This agent"} will run with full access to your computer, following the
              instructions in the file. Only import files from people you trust.
              {scheduled > 0 &&
                ` ${scheduled === 1 ? "One job" : `${scheduled} jobs`} will run on ${scheduled === 1 ? "its" : "their"} schedule.`}
            </p>
            {preview.missingFolders.length > 0 && (
              <p className="text-[12.5px] leading-[18px] text-subtle">
                Left out, since they aren't on this computer: {preview.missingFolders.join(", ")}
              </p>
            )}
          </>
        )}

        {error && <p className="text-[12.5px] leading-[18px] text-danger">{error}</p>}

        <div className="mt-1 flex justify-end gap-2">
          <button type="button" onClick={onClose} className={secondaryButton}>
            Cancel
          </button>
          <button type="button" autoFocus disabled={!preview || busy} onClick={() => void confirm()} className={primaryButton}>
            Import
          </button>
        </div>
      </div>
    </div>
  );
}
