// Gmail connector rules (TASK-018), mirrored from src-tauri/src/google.rs for
// the browser mock and the Connectors screen (TASK-019). The texts are the
// exact error messages of the Rust commands; keep both sides in sync
// (unit/connectors.test.ts checks them against the plan). Only messages the
// README documents live here: unit/readme-gmail.test.ts checks every export
// against README.md. Screen-only labels stay in the components.

/** The only scope Kbot asks Google for. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** E1 / E3: not a Desktop client file. */
export const NOT_A_CLIENT = "This isn't a Google client file. Download the JSON of a Desktop app client.";
/** E2: a Web application client. */
export const WEB_CLIENT = "This is a Web application client. Create a Desktop app client instead.";
/** E4 / E11. */
export const keychainSave = (error: string) => `Couldn't save to the keychain: ${error}`;
/** E17. */
export const keychainRemove = (error: string) => `Couldn't remove from the keychain: ${error}`;
/** Reading the keychain failed. */
export const keychainRead = (error: string) => `Couldn't read the keychain: ${error}`;
/** No default browser could be opened. */
export const browserFailed = (error: string) => `Couldn't open your browser: ${error}`;
/** A failed change couldn't put things back (TASK-018 review r2); Rust `UNDO_FAILED` + its Display. */
export const undoFailed = (error: string) =>
  `Kbot couldn't undo a change to Gmail (${error}). It will try again before the next change.`;
/** A bot or job asked for Gmail while it isn't connected. */
export const NOT_CONNECTED = "Gmail isn't connected. Connect it in Kbot Settings › Connectors.";
/** A bot or job asked for Gmail after Google stopped accepting the sign-in. */
export const RECONNECT = "Google no longer accepts Kbot's sign-in. Connect Gmail again in Kbot Settings › Connectors.";
/** The Connectors screen's name for the `reconnect` status (TASK-019). */
export const SIGN_IN_EXPIRED = "Sign-in expired";
/** Shown with `SIGN_IN_EXPIRED` in the Gmail detail view (TASK-019). */
export const PUBLISH_HINT = "Expires every 7 days? Publish your app in Google Cloud. See the README.";
/** E5: Cancel, or a newer Connect replaced this one. */
export const CANCELLED = "Connection cancelled";
/** E6: no answer from the browser within 5 minutes. */
export const TIMED_OUT = "Google didn't answer in time. Try again.";
/** E7. */
export const STATE_MISMATCH = "Couldn't connect: the sign-in didn't match. Try again.";
/** E8. */
export const ACCESS_DENIED =
  "Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README.";
/** E9. */
export const NO_GMAIL_SCOPE = "Kbot needs permission to read your email. Connect again and tick it.";
/** E10. */
export const INVALID_CLIENT = "Google doesn't recognize this client. Import the JSON again.";
/** E12. */
export const GMAIL_API_OFF = "Turn on the Gmail API in your Google Cloud project.";
/** E13. */
export const NO_CLIENT = "Import your Google client first.";
/** E14. */
export const OFFLINE = "Couldn't reach Google. Check your connection and try again.";
/** E15. */
export const googleError = (code: string) => `Google returned an error: ${code}`;
/** The browser page after a successful sign-in. */
export const SUCCESS_TEXT = "Kbot is connected. You can close this tab.";

/** Client files over this many bytes are refused (E1). */
export const MAX_CLIENT_FILE = 64 * 1024;

/**
 * Checks a Google client file's text like `google::parse_client`: a Desktop
 * app client (`installed`) with non-empty `client_id`, `client_secret` and
 * `project_id`. Throws `Error(message)` with the exact E1–E3 text.
 */
export function parseGoogleClient(text: string): { projectId: string; clientId: string; clientSecret: string } {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (new TextEncoder().encode(body).length > MAX_CLIENT_FILE) throw new Error(NOT_A_CLIENT);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error(NOT_A_CLIENT);
  }
  if (!isObject(value)) throw new Error(NOT_A_CLIENT);
  if ("web" in value) throw new Error(WEB_CLIENT);
  const installed = value.installed;
  if (!isObject(installed)) throw new Error(NOT_A_CLIENT);
  const field = (name: string) => {
    const v = installed[name];
    if (typeof v !== "string" || v.trim() === "") throw new Error(NOT_A_CLIENT);
    return v.trim();
  };
  return { clientId: field("client_id"), clientSecret: field("client_secret"), projectId: field("project_id") };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
