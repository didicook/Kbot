// Unit tests for the Connectors screen's logic (TASK-019, plan B7 6–10):
// list sections and labels, help addresses, which sign-in error shows, the
// Gmail action store and the list feed. Run with `npm run test:unit`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { ACCESS_DENIED, CANCELLED, NOT_A_CLIENT, SIGN_IN_EXPIRED, TIMED_OUT } from "../src/lib/connectors.ts";
import {
  createConnectorFeed,
  createGmailActions,
  gmailState,
  HELP_URLS,
  isActive,
  isHelpTopic,
  noMatchText,
  rowStatus,
  sections,
  shownError,
  UNKNOWN_HELP_TOPIC,
} from "../src/lib/connectorsView.ts";
import type { Connector, ConnectorStatus } from "../src/lib/types.ts";

const gmail = (status: ConnectorStatus, account: string | null = null): Connector => ({
  id: "gmail",
  projectId: "my-kbot-123",
  clientId: "1234567890-abcdefg.apps.googleusercontent.com",
  account,
  scopes: null,
  status,
  connectedAt: null,
});

/** A promise and the functions that settle it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("gmailState / rowStatus", () => {
  test("nothing imported is none; else the row's status", () => {
    assert.equal(gmailState([]), "none");
    for (const status of ["client_only", "connected", "reconnect"] as const) assert.equal(gmailState([gmail(status)]), status);
  });

  test("row labels (plan A3)", () => {
    assert.equal(rowStatus("none"), "Not set up");
    assert.equal(rowStatus("client_only"), "Not connected");
    assert.equal(rowStatus("connected"), "Connected");
    assert.equal(rowStatus("reconnect"), SIGN_IN_EXPIRED);
    assert.equal(rowStatus("reconnect"), "Sign-in expired");
  });
});

describe("sections", () => {
  test("connected and sign-in expired are Active; none and client only are Available", () => {
    for (const [list, active] of [
      [[], false],
      [[gmail("client_only")], false],
      [[gmail("connected")], true],
      [[gmail("reconnect")], true],
    ] as const) {
      const s = sections(list, "");
      assert.equal(s.noMatch, false);
      assert.deepEqual(s.active.map((r) => r.name), active ? ["Gmail"] : []);
      assert.deepEqual(s.available.map((r) => r.name), active ? [] : ["Gmail"]);
      assert.equal(isActive(gmailState(list)), active);
    }
  });

  test("a row carries its state and label", () => {
    assert.deepEqual(sections([gmail("reconnect")], "").active, [
      { id: "gmail", name: "Gmail", state: "reconnect", status: "Sign-in expired" },
    ]);
    assert.deepEqual(sections([], "").available, [{ id: "gmail", name: "Gmail", state: "none", status: "Not set up" }]);
  });

  test("the filter matches the name, any case, spaces trimmed", () => {
    for (const filter of ["gm", "  GMAIL ", "mail", "Gmail", "   "]) {
      const s = sections([gmail("connected")], filter);
      assert.equal(s.noMatch, false, filter);
      assert.equal(s.active.length, 1, filter);
    }
    const none = sections([gmail("connected")], "slack");
    assert.deepEqual(none, { active: [], available: [], noMatch: true });
  });

  test("no-match text uses the trimmed filter", () => {
    assert.equal(noMatchText("  slack "), 'No connectors match "slack"');
  });
});

describe("shownError", () => {
  test("only a Cancel the user pressed hides CANCELLED", () => {
    assert.equal(shownError(CANCELLED, true), undefined);
    assert.equal(shownError(CANCELLED, false), CANCELLED);
    assert.equal(shownError(TIMED_OUT, true), TIMED_OUT);
    assert.equal(shownError(ACCESS_DENIED, false), ACCESS_DENIED);
  });
});

describe("help addresses", () => {
  test("equal the Rust constants and point at the README sections", () => {
    const rust = readFileSync(new URL("../src-tauri/src/connectors.rs", import.meta.url), "utf8");
    const constant = (name: string) => {
      const m = new RegExp(`pub const ${name}: &str =\\s*"([^"]*)";`).exec(rust);
      assert.ok(m, `${name} not found in connectors.rs`);
      return m[1];
    };
    assert.equal(HELP_URLS.setup, constant("HELP_SETUP_URL"));
    assert.equal(HELP_URLS.publish, constant("HELP_PUBLISH_URL"));
    // TASK-021: "Gmail search help" (decision J8).
    assert.equal(HELP_URLS.search, constant("HELP_SEARCH_URL"));
    assert.equal(HELP_URLS.search, "https://support.google.com/mail/answer/7190");
    assert.equal(UNKNOWN_HELP_TOPIC, constant("UNKNOWN_HELP_TOPIC"));
    assert.ok(HELP_URLS.setup.endsWith("#connect-gmail"));
    assert.ok(HELP_URLS.publish.endsWith("#publish-your-app"));
    assert.deepEqual(Object.keys(HELP_URLS).sort(), ["publish", "search", "setup"]);
  });

  test("only the three topics are topics", () => {
    assert.ok(isHelpTopic("setup"));
    assert.ok(isHelpTopic("publish"));
    assert.ok(isHelpTopic("search"));
    for (const t of ["", "SETUP", "Search", "toString", "constructor", "__proto__", "https://evil.example"]) assert.ok(!isHelpTopic(t), t);
  });
});

/** A fake backend for the action store: each call waits until the test settles it. */
function fakeApi() {
  const calls = { import: 0, connect: 0, cancel: 0 };
  let importing = deferred<Connector | null>();
  let connecting = deferred<unknown>();
  let cancelAnswer: boolean | Error = true;
  return {
    calls,
    get importing() {
      return importing;
    },
    get connecting() {
      return connecting;
    },
    answerCancel(answer: boolean | Error) {
      cancelAnswer = answer;
    },
    api: {
      importGoogleClientFile() {
        calls.import++;
        importing = deferred<Connector | null>();
        return importing.promise;
      },
      connectGmail() {
        calls.connect++;
        connecting = deferred<unknown>();
        return connecting.promise;
      },
      async cancelConnect() {
        calls.cancel++;
        if (cancelAnswer instanceof Error) throw cancelAnswer;
        // Like Rust: cancelling a waiting sign-in makes it reject CANCELLED.
        if (cancelAnswer) connecting.reject(new Error(CANCELLED));
        return cancelAnswer;
      },
    },
  };
}

describe("Gmail actions", () => {
  test("import: busy while the dialog is open, done reloads", async () => {
    const fake = fakeApi();
    let done = 0;
    const actions = createGmailActions(fake.api, () => done++);
    let notified = 0;
    actions.subscribe(() => notified++);
    const running = actions.importFile("import");
    assert.equal(actions.get().busy, "import");
    void actions.importFile("change");
    assert.equal(fake.calls.import, 1, "one file action at a time");
    fake.importing.resolve(gmail("client_only"));
    await running;
    assert.deepEqual(actions.get(), { busy: null, waiting: false, error: undefined });
    assert.equal(done, 1);
    assert.ok(notified >= 2);
  });

  test("import: closing the dialog changes nothing and shows nothing", async () => {
    const fake = fakeApi();
    let done = 0;
    const actions = createGmailActions(fake.api, () => done++);
    const running = actions.importFile("import");
    fake.importing.resolve(null);
    await running;
    assert.equal(actions.get().busy, null);
    assert.equal(actions.get().error, undefined);
    assert.equal(done, 0);
  });

  test("import / change errors show under their own button; the next action clears them", async () => {
    const fake = fakeApi();
    const actions = createGmailActions(fake.api);
    let running = actions.importFile("change");
    fake.importing.reject(new Error(NOT_A_CLIENT));
    await running;
    assert.deepEqual(actions.get().error, { action: "change", text: NOT_A_CLIENT });
    assert.equal(actions.get().busy, null, "the button works again");

    running = actions.importFile("import");
    assert.equal(actions.get().error, undefined, "a new action clears the line");
    fake.importing.reject("plain string error");
    await running;
    assert.deepEqual(actions.get().error, { action: "import", text: "plain string error" });
    actions.clearError();
    assert.equal(actions.get().error, undefined);
  });

  test("connect: waiting until it ends, then done", async () => {
    const fake = fakeApi();
    let done = 0;
    const actions = createGmailActions(fake.api, () => done++);
    const running = actions.connect();
    assert.equal(actions.get().waiting, true);
    fake.connecting.resolve({ account: "name@gmail.com", status: "connected" });
    await running;
    assert.equal(actions.get().waiting, false);
    assert.equal(actions.get().error, undefined);
    assert.equal(done, 1);
  });

  test("connect errors show under Connect / Reconnect", async () => {
    const fake = fakeApi();
    const actions = createGmailActions(fake.api);
    const running = actions.connect();
    fake.connecting.reject(new Error(TIMED_OUT));
    await running;
    assert.deepEqual(actions.get(), { busy: null, waiting: false, error: { action: "connect", text: TIMED_OUT } });
  });

  test("the user's Cancel shows no error (R4)", async () => {
    const fake = fakeApi();
    let done = 0;
    const actions = createGmailActions(fake.api, () => done++);
    const running = actions.connect();
    await actions.cancel();
    await running;
    assert.equal(fake.calls.cancel, 1);
    assert.deepEqual(actions.get(), { busy: null, waiting: false, error: undefined });
    assert.equal(done, 0);
  });

  test("CANCELLED from elsewhere shows; a later Connect forgets the earlier Cancel", async () => {
    const fake = fakeApi();
    const actions = createGmailActions(fake.api);
    let running = actions.connect();
    await actions.cancel();
    await running;

    running = actions.connect();
    fake.connecting.reject(new Error(CANCELLED));
    await running;
    assert.deepEqual(actions.get().error, { action: "connect", text: CANCELLED });
  });

  test("Cancel when nothing waits in the backend still ends the waiting state", async () => {
    const fake = fakeApi();
    fake.answerCancel(false);
    const actions = createGmailActions(fake.api);
    void actions.connect();
    await actions.cancel();
    assert.equal(actions.get().waiting, false);

    fake.answerCancel(new Error("ipc down"));
    void actions.connect();
    assert.equal(actions.get().waiting, true);
    await actions.cancel();
    assert.equal(actions.get().waiting, false, "a failed cancel call counts as nothing waiting");
  });

  test("an older Connect that settles late changes nothing", async () => {
    const fake = fakeApi();
    let done = 0;
    const actions = createGmailActions(fake.api, () => done++);
    const first = actions.connect();
    const firstAttempt = fake.connecting;
    const second = actions.connect();
    firstAttempt.reject(new Error(CANCELLED));
    await first;
    assert.equal(actions.get().waiting, true, "the newer sign-in still waits");
    assert.equal(actions.get().error, undefined);
    fake.connecting.resolve({});
    await second;
    assert.equal(actions.get().waiting, false);
    assert.equal(done, 1);
  });

  test("unsubscribe stops notifications", () => {
    const actions = createGmailActions(fakeApi().api);
    let notified = 0;
    const off = actions.subscribe(() => notified++);
    void actions.importFile("import");
    const seen = notified;
    off();
    actions.clearError();
    void actions.connect();
    assert.equal(notified, seen);
  });
});

/** A fake list source: loads wait until settled; `emit` sends an event. */
function fakeFeedApi() {
  const loads: ReturnType<typeof deferred<Connector[]>>[] = [];
  let listener: ((list: Connector[]) => void) | undefined;
  let subscribedBeforeLoad = false;
  return {
    loads,
    get subscribedBeforeLoad() {
      return subscribedBeforeLoad;
    },
    emit: (list: Connector[]) => listener?.(list),
    get listening() {
      return listener !== undefined;
    },
    api: {
      connectors() {
        subscribedBeforeLoad = listener !== undefined;
        const d = deferred<Connector[]>();
        loads.push(d);
        return d.promise;
      },
      onConnectors(cb: (list: Connector[]) => void) {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
    },
  };
}

describe("connector feed", () => {
  test("subscribes before loading; the load fills the list", async () => {
    const fake = fakeFeedApi();
    const seen: Connector[][] = [];
    createConnectorFeed(fake.api, (l) => seen.push(l), assert.fail);
    assert.ok(fake.subscribedBeforeLoad);
    fake.loads[0].resolve([gmail("client_only")]);
    await tick();
    assert.deepEqual(seen, [[gmail("client_only")]]);
  });

  test("an event replaces the list; an older load that resolves later is dropped", async () => {
    const fake = fakeFeedApi();
    const seen: Connector[][] = [];
    createConnectorFeed(fake.api, (l) => seen.push(l), assert.fail);
    fake.emit([gmail("reconnect")]);
    fake.loads[0].resolve([gmail("connected")]);
    await tick();
    assert.deepEqual(seen, [[gmail("reconnect")]]);
  });

  test("reload after an event is used unless another event beats it", async () => {
    const fake = fakeFeedApi();
    const seen: Connector[][] = [];
    const feed = createConnectorFeed(fake.api, (l) => seen.push(l), assert.fail);
    fake.emit([gmail("client_only")]);
    feed.reload();
    fake.loads[1].resolve([gmail("connected")]);
    await tick();
    assert.deepEqual(seen.at(-1), [gmail("connected")]);

    feed.reload();
    fake.emit([]);
    fake.loads[2].resolve([gmail("connected")]);
    await tick();
    assert.deepEqual(seen.at(-1), []);
  });

  test("a failed load reports its text", async () => {
    const fake = fakeFeedApi();
    const errors: string[] = [];
    createConnectorFeed(fake.api, assert.fail, (e) => errors.push(e));
    fake.loads[0].reject(new Error("database is locked"));
    await tick();
    assert.deepEqual(errors, ["database is locked"]);
  });

  test("stop unsubscribes and drops a load still running", async () => {
    const fake = fakeFeedApi();
    const seen: Connector[][] = [];
    const feed = createConnectorFeed(fake.api, (l) => seen.push(l), (e) => seen.push([e as never]));
    feed.stop();
    assert.equal(fake.listening, false);
    fake.loads[0].resolve([gmail("connected")]);
    await tick();
    assert.deepEqual(seen, []);
  });
});
