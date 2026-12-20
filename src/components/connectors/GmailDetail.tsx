import { type ReactNode, useEffect, useState } from "react";
import { backend, errorText } from "../../lib/api";
import { PUBLISH_HINT, SIGN_IN_EXPIRED } from "../../lib/connectors";
import type { GmailAction } from "../../lib/connectorsView";
import type { Connector, HelpTopic } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { primaryButton, secondaryButton } from "../fields";
import { MailIcon } from "../Icons";
import { GmailPermissions } from "./GmailPermissions";
import { gmailActions, reloadConnectors, useGmailActions } from "./useConnectors";

const SEE_README = "See the README.";

const ErrorLine = ({ text }: { text: string }) => <p className="text-[12.5px] leading-[18px] text-danger">{text}</p>;

/** A help link: a button styled as a link (Tauri doesn't open `<a href>` in the system browser). */
function HelpLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="font-medium text-ink underline underline-offset-2 hover:opacity-80">
      {children}
    </button>
  );
}

/**
 * Settings › Connectors › Gmail (plan A4): header, the status block for the
 * connector's state (or the waiting sign-in), its actions and inline errors,
 * and the Overview and Permissions tabs. Permissions (TASK-024) shows only
 * while a Google client is imported; Overview is selected when it opens.
 */
export function GmailDetail({ gmail }: { gmail: Connector | undefined }) {
  const actions = useGmailActions();
  const [confirm, setConfirm] = useState<"disconnect" | "change" | null>(null);
  const [helpError, setHelpError] = useState<{ topic: HelpTopic; text: string }>();
  const state = gmail?.status ?? "none";
  const [tab, setTab] = useState<"overview" | "permissions">("overview");
  const hasPermissions = state !== "none";
  // The client was removed while Permissions was open: back to Overview.
  useEffect(() => {
    if (!hasPermissions) setTab("overview");
  }, [hasPermissions]);
  const shown = hasPermissions ? tab : "overview";

  const errorFor = (action: GmailAction) =>
    actions.error?.action === action ? <ErrorLine text={actions.error.text} /> : null;
  const helpErrorFor = (topic: HelpTopic) => (helpError?.topic === topic ? <ErrorLine text={helpError.text} /> : null);

  // Starting anything in this view clears the last error line (plan A5).
  const start = () => {
    gmailActions.clearError();
    setHelpError(undefined);
  };

  const openHelp = (topic: HelpTopic) => {
    start();
    backend.openConnectorHelp(topic).catch((e) => setHelpError({ topic, text: errorText(e) }));
  };

  const change = () => {
    start();
    // From client only nothing is lost, so no confirm (R2, decision U6).
    if (state === "client_only") void gmailActions.importFile("change");
    else setConfirm("change");
  };

  const connect = () => {
    setHelpError(undefined);
    void gmailActions.connect();
  };

  const clientLine = gmail && (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-3">
        <p className="min-w-0 truncate text-[13.5px] text-ink" title={gmail.projectId}>
          Google client: {gmail.projectId}
        </p>
        <button type="button" disabled={actions.busy === "change"} onClick={change} className={`shrink-0 ${secondaryButton}`}>
          Change…
        </button>
      </div>
      {errorFor("change")}
    </div>
  );

  let status: ReactNode;
  if (actions.waiting) {
    status = (
      <>
        <div role="status" className="flex items-center gap-2 text-[13.5px] text-ink">
          <span className="size-[14px] shrink-0 animate-spin rounded-full border-2 border-line border-t-subtle" aria-hidden />
          Finish in your browser…
        </div>
        <div>
          <button type="button" onClick={() => void gmailActions.cancel()} className={secondaryButton}>
            Cancel
          </button>
        </div>
      </>
    );
  } else if (!gmail) {
    status = (
      <>
        <p className="text-[13.5px] leading-[20px] text-ink">
          Gmail needs your own Google client. It takes about 10 minutes, once.
        </p>
        <p className="text-[13px] leading-[19px] text-hint">
          Kbot has no server, so it can't sign in to Google for you. With your own client, your sign-in stays on
          this computer and only you can use it.
        </p>
        <div className="text-[13px]">
          <HelpLink onClick={() => openHelp("setup")}>How to set it up</HelpLink>
        </div>
        {helpErrorFor("setup")}
        <div className="flex flex-col gap-1">
          <div>
            <button
              type="button"
              disabled={actions.busy === "import"}
              onClick={() => {
                start();
                void gmailActions.importFile("import");
              }}
              className={primaryButton}
            >
              Import client JSON…
            </button>
          </div>
          {errorFor("import")}
        </div>
      </>
    );
  } else if (gmail.status === "client_only") {
    status = (
      <>
        {clientLine}
        <div className="flex flex-col gap-1">
          <div>
            <button type="button" onClick={connect} className={primaryButton}>
              Connect
            </button>
          </div>
          {errorFor("connect")}
        </div>
      </>
    );
  } else if (gmail.status === "connected") {
    status = (
      <>
        <p className="truncate text-[13.5px] font-medium text-ink" title={gmail.account ?? undefined}>
          ✓ Connected as {gmail.account}
        </p>
        {clientLine}
        <div>
          <button
            type="button"
            onClick={() => {
              start();
              setConfirm("disconnect");
            }}
            className={secondaryButton}
          >
            Disconnect
          </button>
        </div>
      </>
    );
  } else {
    status = (
      <>
        <div className="flex flex-col gap-0.5">
          <p className="text-[13.5px] font-medium text-danger">{SIGN_IN_EXPIRED}</p>
          {gmail.account && (
            <p className="truncate text-[12.5px] text-hint" title={gmail.account}>
              Was connected as {gmail.account}
            </p>
          )}
        </div>
        <p className="text-[12.5px] leading-[18px] text-hint">
          {PUBLISH_HINT.slice(0, -SEE_README.length)}
          <HelpLink onClick={() => openHelp("publish")}>{SEE_README}</HelpLink>
        </p>
        {helpErrorFor("publish")}
        {clientLine}
        <div className="flex flex-col gap-1">
          <div className="flex gap-2">
            <button type="button" onClick={connect} className={primaryButton}>
              Reconnect
            </button>
            <button
              type="button"
              onClick={() => {
                start();
                setConfirm("disconnect");
              }}
              className={secondaryButton}
            >
              Disconnect
            </button>
          </div>
          {errorFor("connect")}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="flex shrink-0 items-center gap-3 pb-1">
        <span className="flex size-[52px] shrink-0 items-center justify-center rounded-xl bg-sidebar text-icon">
          <MailIcon size={36} />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="text-[16px] font-semibold text-ink">Gmail</h3>
          <p className="text-[13px] text-hint">Read and search your email</p>
        </div>
      </div>

      <div data-testid="gmail-status" className="flex shrink-0 flex-col gap-2.5 rounded-xl border border-modal-line p-4">
        {status}
      </div>

      <div role="tablist" aria-label="Gmail" className="flex shrink-0 gap-3 border-b border-divider pt-2">
        <TabButton id="overview" selected={shown === "overview"} onSelect={() => setTab("overview")}>
          Overview
        </TabButton>
        {hasPermissions && (
          <TabButton id="permissions" selected={shown === "permissions"} onSelect={() => setTab("permissions")}>
            Permissions
          </TabButton>
        )}
      </div>
      {shown === "overview" ? (
        <div role="tabpanel" id="gmail-panel-overview" aria-labelledby="gmail-tab-overview" className="shrink-0">
          <Overview />
        </div>
      ) : (
        <div role="tabpanel" id="gmail-panel-permissions" aria-labelledby="gmail-tab-permissions" className="shrink-0">
          <GmailPermissions />
        </div>
      )}

      {confirm === "disconnect" && (
        <ConfirmDialog
          title="Disconnect Gmail?"
          message="Bots and jobs can't read your email until you connect again. Your Google client stays."
          confirmLabel="Disconnect"
          onConfirm={async () => {
            await backend.disconnectGmail();
            reloadConnectors();
          }}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm === "change" && (
        <ConfirmDialog
          title="Change Google client?"
          message="Changing the client disconnects Gmail. Continue?"
          confirmLabel="Continue"
          // Closes first, then the file dialog: errors show under Change… (decision U6).
          onConfirm={async () => void gmailActions.importFile("change")}
          onClose={() => setConfirm(null)}
        />
      )}
    </>
  );
}

/** One tab of the Gmail detail view; `id` names the tab and its panel. */
function TabButton({
  id,
  selected,
  onSelect,
  children,
}: {
  id: string;
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={`gmail-tab-${id}`}
      aria-selected={selected}
      aria-controls={`gmail-panel-${id}`}
      onClick={onSelect}
      className={`-mb-px border-b-2 px-1 pb-2 text-[13.5px] font-medium ${
        selected ? "border-ink text-ink" : "border-transparent text-hint hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}

/** The Overview tab (plan A6), the same in every state. */
function Overview() {
  return (
    <div className="flex flex-col gap-4 pt-3 text-[13px] leading-[19px] text-ink">
      <div className="flex flex-col gap-1">
        <h4 className="font-semibold">What Kbot can do with Gmail</h4>
        <ul className="list-disc pl-5 text-subtle">
          <li>Search your email and read messages and threads.</li>
          <li>Give a scheduled job the emails it needs before it runs.</li>
          <li>Let a bot search and read your email while you chat.</li>
        </ul>
      </div>
      <div className="flex flex-col gap-1">
        <h4 className="font-semibold">Read-only</h4>
        <p className="text-subtle">Kbot can only read. It can't send, forward, delete or change email.</p>
      </div>
      <div className="flex flex-col gap-1">
        <h4 className="font-semibold">Where to turn it on</h4>
        <p className="text-subtle">
          Gmail is off for every bot and job until you turn it on: in the bot's settings for chat, in the job's settings
          for scheduled jobs.
        </p>
      </div>
    </div>
  );
}
