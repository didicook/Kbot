// Settings › Connectors › Gmail › Permissions (TASK-024 A2): one row per
// Gmail tool with Always allow / Needs approval / Blocked. A change saves at
// once; the texts and rules are in `src/lib/gmailPermissions.ts`.

import { useEffect, useState } from "react";
import { backend, errorText } from "../../lib/api";
import {
  GMAIL_TOOL_ROWS,
  isSaving,
  loadedPermissions,
  loadError,
  PERMISSION_OPTIONS,
  PERMISSIONS_FOOTER,
  PERMISSIONS_INTRO,
  type PermissionsState,
  permissionLabel,
  savePermission,
  shownPermissions,
} from "../../lib/gmailPermissions";
import type { ToolPermission } from "../../lib/types";
import { ChevronDownIcon } from "../Icons";

const ErrorLine = ({ text }: { text: string }) => <p className="text-[12.5px] leading-[18px] text-danger">{text}</p>;

export function GmailPermissions() {
  const [state, setState] = useState<PermissionsState>();
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let live = true;
    backend
      .gmailPermissions()
      .then((map) => live && setState(loadedPermissions(map)))
      .catch((e) => live && setFailed(loadError(errorText(e))));
    return () => {
      live = false;
    };
  }, []);

  // Each response updates the state as it is then (Step 7 fix r1), so
  // overlapping saves of different rows never undo each other.
  const change = (tool: string, permission: ToolPermission) => {
    if (!state) return;
    const update = (fn: (s: PermissionsState) => PermissionsState) => setState((s) => s && fn(s));
    void savePermission(update, (t, p) => backend.setGmailPermission(t, p), errorText, tool, permission);
  };

  const shown = state && shownPermissions(state);

  return (
    <div className="flex flex-col gap-3 pt-3 text-[13px] leading-[19px] text-ink">
      <p>{PERMISSIONS_INTRO}</p>
      {failed ? (
        <ErrorLine text={failed} />
      ) : (
        state &&
        shown && (
          <div className="flex flex-col gap-1">
            <ul className="flex flex-col divide-y divide-divider">
              {GMAIL_TOOL_ROWS.map((row) => (
                <li
                  key={row.tool}
                  data-testid={`gmail-permission-${row.tool}`}
                  className="flex items-center gap-3 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium">{row.name}</span>
                    <span className="text-[12.5px] leading-[18px] text-subtle">{row.description}</span>
                  </div>
                  <span className="relative flex shrink-0 items-center">
                    <select
                      aria-label={permissionLabel(row.name)}
                      value={shown[row.tool]}
                      disabled={isSaving(state, row.tool)}
                      onChange={(e) => change(row.tool, e.target.value as ToolPermission)}
                      className="appearance-none rounded-[8px] border border-field-line bg-surface py-1 pr-6 pl-2 text-[13px] text-ink disabled:opacity-60"
                    >
                      {PERMISSION_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDownIcon className="pointer-events-none absolute right-2" />
                  </span>
                </li>
              ))}
            </ul>
            {state.error && <ErrorLine text={state.error} />}
          </div>
        )
      )}
      <p className="text-[12.5px] leading-[18px] text-hint">{PERMISSIONS_FOOTER}</p>
    </div>
  );
}
