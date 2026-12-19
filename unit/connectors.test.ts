// Unit tests for the Gmail connector rules shared by the browser mock and the
// Connectors screen (TASK-018). The client-file fixtures are the same ones the
// Rust tests use (src-tauri/src/fixtures/google/), so both sides must agree.
// Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  ACCESS_DENIED,
  browserFailed,
  CANCELLED,
  GMAIL_API_OFF,
  GMAIL_SCOPE,
  googleError,
  INVALID_CLIENT,
  keychainRead,
  keychainRemove,
  keychainSave,
  MAX_CLIENT_FILE,
  NO_CLIENT,
  NO_GMAIL_SCOPE,
  NOT_A_CLIENT,
  NOT_CONNECTED,
  OFFLINE,
  parseGoogleClient,
  PUBLISH_HINT,
  RECONNECT,
  SIGN_IN_EXPIRED,
  STATE_MISMATCH,
  SUCCESS_TEXT,
  TIMED_OUT,
  undoFailed,
  WEB_CLIENT,
  JOB_NOT_CONNECTED,
  JOB_OFFLINE,
  jobGmailError,
  gmailApiOffFor,
  badSearch,
  GMAIL_BUSY,
  EMPTY_SEARCH,
  NO_EMAILS_MATCHED,
} from "../src/lib/connectors.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`../src-tauri/src/fixtures/google/${name}`, import.meta.url), "utf8");

const rejects = (text: string, message: string) => assert.throws(() => parseGoogleClient(text), { message });

describe("parseGoogleClient", () => {
  test("a Desktop app client", () => {
    assert.deepEqual(parseGoogleClient(fixture("desktop.json")), {
      projectId: "my-kbot-123",
      clientId: "1234567890-abcdefg.apps.googleusercontent.com",
      clientSecret: "fixture-desktop-secret-0001",
    });
  });

  test("every bad fixture gets the same message as Rust", () => {
    const cases: [string, string][] = [
      ["web.json", WEB_CLIENT],
      ["no-secret.json", NOT_A_CLIENT],
      ["no-client-id.json", NOT_A_CLIENT],
      ["no-project-id.json", NOT_A_CLIENT],
      ["not-a-client.json", NOT_A_CLIENT],
      ["garbage.txt", NOT_A_CLIENT],
    ];
    for (const [file, message] of cases) rejects(fixture(file), message);
  });

  test("edge inputs", () => {
    const desktop = fixture("desktop.json");
    assert.equal(parseGoogleClient(`\uFEFF${desktop}`).projectId, "my-kbot-123", "a BOM is fine");
    rejects("", NOT_A_CLIENT);
    rejects("[]", NOT_A_CLIENT);
    rejects("null", NOT_A_CLIENT);
    rejects('"installed"', NOT_A_CLIENT);
    rejects('{"installed":"x"}', NOT_A_CLIENT);
    rejects('{"installed":{"client_id":"a","client_secret":"","project_id":"p"}}', NOT_A_CLIENT);
    rejects('{"installed":{"client_id":"a","client_secret":5,"project_id":"p"}}', NOT_A_CLIENT);
    rejects('{"installed":{"client_id":"  ","client_secret":"s","project_id":"p"}}', NOT_A_CLIENT);
    rejects(desktop.replace("{", '{"web":{},'), WEB_CLIENT);
    rejects(desktop.replace("{", `{"pad":"${"x".repeat(MAX_CLIENT_FILE)}",`), NOT_A_CLIENT);
  });
});

describe("messages", () => {
  test("equal the plan's A5 texts", () => {
    assert.equal(NOT_A_CLIENT, "This isn't a Google client file. Download the JSON of a Desktop app client.");
    assert.equal(WEB_CLIENT, "This is a Web application client. Create a Desktop app client instead.");
    assert.equal(keychainSave("denied"), "Couldn't save to the keychain: denied");
    assert.equal(CANCELLED, "Connection cancelled");
    assert.equal(TIMED_OUT, "Google didn't answer in time. Try again.");
    assert.equal(STATE_MISMATCH, "Couldn't connect: the sign-in didn't match. Try again.");
    assert.equal(
      ACCESS_DENIED,
      "Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README.",
    );
    assert.equal(NO_GMAIL_SCOPE, "Kbot needs permission to read your email. Connect again and tick it.");
    assert.equal(INVALID_CLIENT, "Google doesn't recognize this client. Import the JSON again.");
    assert.equal(GMAIL_API_OFF, "Turn on the Gmail API in your Google Cloud project.");
    assert.equal(NO_CLIENT, "Import your Google client first.");
    assert.equal(OFFLINE, "Couldn't reach Google. Check your connection and try again.");
    assert.equal(googleError("server_error"), "Google returned an error: server_error");
    assert.equal(keychainRemove("denied"), "Couldn't remove from the keychain: denied");
    assert.equal(SUCCESS_TEXT, "Kbot is connected. You can close this tab.");
    assert.equal(GMAIL_SCOPE, "https://www.googleapis.com/auth/gmail.readonly");
  });

  test("TASK-019 texts", () => {
    assert.equal(keychainRead("denied"), "Couldn't read the keychain: denied");
    assert.equal(browserFailed("no browser"), "Couldn't open your browser: no browser");
    assert.equal(
      undoFailed("Fake keychain error"),
      "Kbot couldn't undo a change to Gmail (Fake keychain error). It will try again before the next change.",
    );
    assert.equal(NOT_CONNECTED, "Gmail isn't connected. Connect it in Kbot Settings › Connectors.");
    assert.equal(RECONNECT, "Google no longer accepts Kbot's sign-in. Connect Gmail again in Kbot Settings › Connectors.");
    assert.equal(SIGN_IN_EXPIRED, "Sign-in expired");
    assert.equal(PUBLISH_HINT, "Expires every 7 days? Publish your app in Google Cloud. See the README.");
  });

  test("match the Rust constants", () => {
    const rust = readFileSync(new URL("../src-tauri/src/google.rs", import.meta.url), "utf8");
    // Rust string literals as they appear in `pub const NAME: &str = "...";` (possibly wrapped).
    const constant = (name: string) => {
      const m = new RegExp(`pub const ${name}: &str =\\s*"((?:[^"\\\\]|\\\\.)*)";`).exec(rust);
      assert.ok(m, `${name} not found in google.rs`);
      return m[1];
    };
    const pairs: [string, string][] = [
      ["NOT_A_CLIENT", NOT_A_CLIENT],
      ["WEB_CLIENT", WEB_CLIENT],
      ["CANCELLED", CANCELLED],
      ["TIMED_OUT", TIMED_OUT],
      ["STATE_MISMATCH", STATE_MISMATCH],
      ["ACCESS_DENIED", ACCESS_DENIED],
      ["NO_GMAIL_SCOPE", NO_GMAIL_SCOPE],
      ["INVALID_CLIENT", INVALID_CLIENT],
      ["GMAIL_API_OFF", GMAIL_API_OFF],
      ["NO_CLIENT", NO_CLIENT],
      ["OFFLINE", OFFLINE],
      ["SUCCESS_TEXT", SUCCESS_TEXT],
      ["SCOPE", GMAIL_SCOPE],
      ["NOT_CONNECTED", NOT_CONNECTED],
      ["RECONNECT", RECONNECT],
    ];
    for (const [name, ts] of pairs) assert.equal(constant(name), ts, name);
    // `UndoFailed`'s Display: `{UNDO_FAILED} ({e}). It will try again before the next change.`
    assert.ok(undoFailed("x").startsWith(`${constant("UNDO_FAILED")} (x)`));
    assert.ok(rust.includes('write!(f, "{UNDO_FAILED} ({e}). It will try again before the next change.")'));
    assert.ok(rust.includes(`write!(f, "Couldn't read the keychain: {e}")`));
    assert.ok(rust.includes(`write!(f, "Couldn't open your browser: {e}")`));
  });
});

// TASK-021 T2: the scheduled-job texts (plan B6.3 / A5), equal to the Rust ones.
describe("scheduled jobs with emails", () => {
  const rust = (file: string) => readFileSync(new URL(`../src-tauri/src/${file}`, import.meta.url), "utf8");
  const constant = (file: string, name: string) => {
    const m = new RegExp(`(?:pub )?const ${name}: &str =\\s*"([^"]*)";`).exec(rust(file));
    assert.ok(m, `${name} not found in ${file}`);
    // Rust writes "›" as \u{203a}.
    return m[1].replace(/\\u\{([0-9a-f]+)\}/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
  };

  test("exact texts", () => {
    assert.equal(JOB_NOT_CONNECTED, "Couldn't read Gmail: connect it again in Kbot Settings › Connectors.");
    assert.equal(JOB_OFFLINE, "Couldn't read Gmail: no internet connection.");
    assert.equal(jobGmailError("Google returned an error: HTTP 503"), "Couldn't read Gmail: Google returned an error: HTTP 503");
    assert.equal(
      jobGmailError(gmailApiOffFor("my-kbot-123")),
      "Couldn't read Gmail: Turn on the Gmail API in your Google Cloud project: https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=my-kbot-123",
    );
    assert.equal(jobGmailError(badSearch("Invalid query")), "Couldn't read Gmail: Gmail didn't accept the search: Invalid query");
    assert.equal(jobGmailError(GMAIL_BUSY), "Couldn't read Gmail: Gmail is busy right now. Try again in a minute.");
    assert.equal(jobGmailError(INVALID_CLIENT), "Couldn't read Gmail: Google doesn't recognize this client. Import the JSON again.");
    assert.equal(EMPTY_SEARCH, "Type a Gmail search, or pick another option.");
    assert.equal(NO_EMAILS_MATCHED, "No emails matched, so the job didn't run.");
  });

  test("equal the Rust constants", () => {
    assert.equal(JOB_NOT_CONNECTED, constant("job_emails.rs", "NOT_CONNECTED_LINE"));
    assert.equal(JOB_OFFLINE, constant("job_emails.rs", "OFFLINE_LINE"));
    assert.equal(NO_EMAILS_MATCHED, constant("job_emails.rs", "NO_EMAILS"));
    assert.equal(EMPTY_SEARCH, constant("models.rs", "EMPTY_SEARCH"));
    assert.equal(GMAIL_BUSY, constant("gmail.rs", "RATE_LIMITED"));
    const gmail = rust("gmail.rs");
    assert.ok(gmail.includes('write!(f, "Gmail didn\'t accept the search: {message}")'));
    assert.ok(gmail.includes('format!("https://console.cloud.google.com/apis/library/gmail.googleapis.com?project={project}")'));
    assert.ok(gmailApiOffFor("p").startsWith(`${constant("gmail.rs", "API_DISABLED")}: `));
    assert.ok(rust("job_emails.rs").includes(`format!("Couldn't read Gmail: {other}")`));
  });
});
