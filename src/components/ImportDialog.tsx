import { type ReactNode, useEffect, useState } from "react";
import { backend, errorText } from "../lib/api";
import type { AgentFile, Imported, ImportPreview } from "../lib/types";
import { claudeModelName } from "./aiFields";
import { BotAvatar } from "./avatars/BotAvatar";
import { describeSchedule } from "./fields";
import { CloseIcon } from "./Icons";
import { cancelButton, LeadAvatar, okButton, Pill, TeamAvatar } from "./teams/parts";

/**
 * "Import…": what a picked file holds, and what the agents in it may do,
 * so it can be checked before anything is made. A shared file can come
 * from anyone, so each agent's powers and instructions are shown.
 */
export function ImportDialog({
  picked,
  onPickAgain,
  onClose,
  onImported,
}: {
  /** The file read by `pickImport`, or why it couldn't be. */
  picked: ImportPreview | { error: string };
  onPickAgain: () => void;
  onClose: () => void;
  onImported: (result: Imported) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => setError(undefined), [picked]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const preview = "file" in picked ? picked : undefined;
  const file = preview?.file;
  const agents: AgentFile[] = !file ? [] : file.kind === "agent" ? [file.agent] : [file.team.lead, ...file.team.members.map((m) => m.agent)];
  const notSetUp = file?.kind === "agent" && file.agent.setupState === "pending";

  const run = async () => {
    if (!file || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      onImported(await backend.importKbot(file));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const title = !file ? "Import" : file.kind === "agent" ? "Import agent" : "Import team";
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-scrim" onMouseDown={() => !busy && onClose()}>
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-title"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
        className="flex max-h-full w-[480px] flex-col overflow-hidden rounded-2xl border border-modal-line bg-surface shadow-[0_20px_50px_rgba(0,0,0,0.2),0_2px_6px_rgba(0,0,0,0.06)]"
      >
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-divider pr-4 pl-5">
          <p id="import-title" className="text-[15px] font-semibold text-ink">
            {title}
          </p>
          <button type="button" aria-label="Close" onClick={onClose} className="flex size-7 items-center justify-center rounded-lg hover:bg-bubble">
            <CloseIcon />
          </button>
        </div>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-5">
          {"error" in picked ? (
            <p className="text-[13.5px] text-danger">{picked.error}</p>
          ) : file?.kind === "agent" ? (
            <AgentCard agent={file.agent} avatar={<BotAvatar avatar={file.agent.avatar} size={40} />} />
          ) : file?.kind === "team" ? (
            <>
              <div className="flex items-center gap-3">
                <TeamAvatar color={file.team.color} size={40} />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="truncate text-[15px] font-semibold text-ink">{file.team.name}</p>
                  <p className="text-[12.5px] text-subtle">
                    {file.team.members.length} {file.team.members.length === 1 ? "member" : "members"} ·{" "}
                    {file.team.mode === "flow" ? `a set flow of ${file.team.flow.nodes.length} steps` : "the orchestrator plans each job"}
                  </p>
                </div>
              </div>
              {file.team.purpose && <p className="text-[13.5px] leading-5 whitespace-pre-wrap text-ink">{file.team.purpose}</p>}
              <AgentCard agent={file.team.lead} avatar={<LeadAvatar color={file.team.color} size={28} />} role="Orchestrator" />
              {file.team.members.map((m) => (
                <AgentCard key={m.key} agent={m.agent} avatar={<BotAvatar avatar={m.agent.avatar} size={28} />} role={m.role || "Member"} />
              ))}
            </>
          ) : null}

          {preview && preview.missingFolders.length > 0 && (
            <Note>
              {preview.missingFolders.length === 1 ? "This folder isn't" : "These folders aren't"} on this computer and will be left out:{" "}
              {preview.missingFolders.join(", ")}
            </Note>
          )}
          {notSetUp && <Note>This agent wasn't set up yet; it will ask its setup questions in its chat.</Note>}
          {agents.length > 0 && (
            <Note>Only import files from people you trust: an agent follows its instructions with the access listed above.</Note>
          )}
          {error && <p className="text-[12.5px] text-danger">{error}</p>}
        </div>

        <div className="flex shrink-0 items-center gap-2.5 border-t border-divider px-4 pt-3.5 pb-4">
          <button type="button" onClick={onPickAgain} disabled={busy} className={cancelButton}>
            Choose another file
          </button>
          <div className="flex-1" />
          <button type="button" onClick={onClose} disabled={busy} className={cancelButton}>
            Cancel
          </button>
          <button type="submit" autoFocus disabled={!file || busy} className={okButton}>
            {busy ? "Importing…" : "Import"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** One agent: name, description, what it can do, and its instructions. */
function AgentCard({ agent, avatar, role }: { agent: AgentFile; avatar: ReactNode; role?: string }) {
  const c = agent.config;
  const powers = [
    c.schedule && `Runs ${describeSchedule(c.schedule)}`,
    c.webAccess && "Web access",
    c.extendedTools && "MCP servers & tools",
    c.workspaceFolders.length > 0 && (c.workspaceFolders.length === 1 ? "1 folder" : `${c.workspaceFolders.length} folders`),
    c.provider === "codex"
      ? `Codex${c.codexModel ? ` · ${c.codexModel}` : ""}`
      : c.provider === "antigravity"
        ? `Antigravity${c.antigravityModel ? ` · ${c.antigravityModel}` : ""}`
        : c.model
          ? claudeModelName(c.model)
          : c.provider === "claude" && "Claude",
    c.effort && `${c.effort[0].toUpperCase()}${c.effort.slice(1)} effort`,
  ].filter((p): p is string => !!p);
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-modal-line px-3.5 py-3">
      <div className="flex items-center gap-2.5">
        {avatar}
        <div className="flex min-w-0 flex-col">
          <p className="truncate text-[14px] font-semibold text-ink">{agent.name}</p>
          {role && <p className="truncate text-[12px] text-subtle">{role}</p>}
        </div>
      </div>
      {c.description && <p className="text-[13px] leading-[18px] text-ink">{c.description}</p>}
      {(powers.length > 0 || agent.tags.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {powers.map((p) => (
            <Pill key={p}>{p}</Pill>
          ))}
          {agent.tags.map((t) => (
            <Pill key={`tag-${t.name}`}>#{t.name}</Pill>
          ))}
        </div>
      )}
      {c.instructions.trim() && (
        <details className="text-[12.5px] text-subtle">
          <summary className="cursor-default select-none">Instructions</summary>
          <p className="selectable mt-1.5 max-h-40 overflow-y-auto rounded-lg bg-bubble px-2.5 py-2 leading-[18px] whitespace-pre-wrap text-ink">
            {c.instructions}
          </p>
        </details>
      )}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[12.5px] leading-[18px] text-subtle">{children}</p>;
}
