import type { AntigravityStatus } from "../lib/types";
import { Actions, Command, Step } from "./ConnectClaude";

/** Running `agy` with no arguments opens its sign-in. */
const LOGIN = "agy";

/**
 * Shown instead of the chat while Antigravity is the AI agent (Kbot >
 * Settings…) but its CLI isn't installed or signed in. Like `ConnectClaude`,
 * it checks again when the window regains focus.
 */
export function ConnectAntigravity({
  status,
  checking,
  onCheck,
  onSettings,
}: {
  status: Exclude<AntigravityStatus, { state: "ready" }>;
  checking: boolean;
  onCheck: () => void;
  onSettings: () => void;
}) {
  return (
    <main data-tauri-drag-region className="flex flex-1 flex-col items-center justify-center bg-main px-6">
      <div data-testid="connect-antigravity" className="flex w-[440px] max-w-full flex-col gap-4">
        <p className="text-[18px] font-semibold text-ink">Connect Antigravity</p>
        <p className="text-[14px] leading-[21px] text-subtle">
          Kbot's agents run on Google's Antigravity CLI (<code className="font-mono text-[12.5px]">agy</code>) with
          your Google account.
        </p>
        <ol className="flex flex-col gap-3 text-[14px] leading-[21px] text-ink">
          {status.state === "notInstalled" ? (
            <>
              <Step n={1}>
                Install the Antigravity CLI from Google, so that <code className="font-mono text-[12.5px]">agy</code>{" "}
                runs in Terminal.
              </Step>
              <Step n={2}>
                Sign in with your Google account. In Terminal, run:
                <Command text={LOGIN} />
              </Step>
              <Step n={3}>Come back here. Kbot finds Antigravity by itself.</Step>
            </>
          ) : (
            <>
              <Step n={1}>
                Antigravity is installed but not signed in. In Terminal, run:
                <Command text={LOGIN} />
              </Step>
              <Step n={2}>Sign in with your Google account and finish in the browser.</Step>
            </>
          )}
        </ol>
        <Actions checking={checking} onCheck={onCheck} onSettings={onSettings} other="Use another AI agent" />
      </div>
    </main>
  );
}
