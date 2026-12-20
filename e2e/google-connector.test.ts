// Google sign-in with the user's own client, and token storage (TASK-018):
// the `[NOW]` desktop cases of `e2e-cases.md` (P1: TC-1 … TC-5, TC-7 … TC-13,
// TC-16; P2: TC-6, TC-14, TC-15; P3: TC-17), run on the desktop build.
//
// TASK-018 has no screen, so each case drives the commands directly:
// - `invoke(...)` through WebDriver `execute`. `connect_gmail` waits for the
//   sign-in, so it is started without awaiting it; its promise is kept in
//   `window.__qa.pending[key]` and polled.
// - `kbot://connectors` is listened to in the page. Events are read after an
//   `e2e://barrier` round trip, so "no event fired" is a real check.
// - The e2e seams (feature `e2e`, google.rs): secrets go to
//   `<KBOT_DATA_DIR>/keychain.json` instead of the OS keychain, sign-in URLs
//   are appended to `<KBOT_DATA_DIR>/opened-urls.txt` instead of opening a
//   browser, and `KBOT_E2E_CONNECT_TIMEOUT_MS` shortens the sign-in wait.
// - The local sign-in address (`redirect_uri`) is answered with Node `fetch`.
//   Safety: no request ever carries the real `state` together with a `code`
//   (that would reach real Google); a full connect needs E2E-003's fake.
// - Each case launches its own app in a new data dir.
//
// The `[E2E-003]` cases (P1: TC-18, 20, 21, 23, 25, 26; P2: TC-19, 22, 24,
// 27, 28; P3: TC-29) run at the end of the file against the fake Google
// (`fake-google.ts`): `connect_gmail` then completes on its own, a refresh is
// triggered with the e2e-only `e2e_gmail_access_token`, and the fake counts
// what Kbot sent. `[MOCK]` cases (TC-30, TC-31) are browser-mock checks;
// TC-32 is manual.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { type Browser, launch } from "./app.ts";
import { type FakeGoogle, GMAIL_SCOPE, GOOGLE_CLIENT, GOOGLE_CLIENT_OTHER, startFakeGoogle } from "./fake-google.ts";

const DESKTOP_A = {
  installed: {
    client_id: "a-id.apps.googleusercontent.com",
    project_id: "my-kbot-123",
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: "https://oauth2.googleapis.com/token",
    auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
    client_secret: "SECRET-A-e2e",
    redirect_uris: ["http://localhost"],
  },
};
const DESKTOP_B = {
  installed: {
    ...DESKTOP_A.installed,
    client_id: "b-id.apps.googleusercontent.com",
    project_id: "other-proj-456",
    client_secret: "SECRET-B-e2e",
  },
};
const WEB = {
  web: {
    client_id: "w-id.apps.googleusercontent.com",
    project_id: "my-kbot-123",
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: "https://oauth2.googleapis.com/token",
    client_secret: "SECRET-W-e2e",
    redirect_uris: ["https://example.com/callback"],
  },
};
const json = (o: object) => JSON.stringify(o);

const E1 = "This isn't a Google client file. Download the JSON of a Desktop app client.";
const E2 = "This is a Web application client. Create a Desktop app client instead.";
const E5 = "Connection cancelled";
const E6 = "Google didn't answer in time. Try again.";
const E7 = "Couldn't connect: the sign-in didn't match. Try again.";
const E8 =
  "Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README.";
const E13 = "Import your Google client first.";

/** desktop-a.json imported, not connected. */
const A_CONN = {
  id: "gmail",
  projectId: "my-kbot-123",
  clientId: "a-id.apps.googleusercontent.com",
  account: null,
  scopes: null,
  status: "client_only",
  connectedAt: null,
};
const B_CONN = { ...A_CONN, projectId: "other-proj-456", clientId: "b-id.apps.googleusercontent.com" };

type Outcome = { done: boolean; ok?: unknown; err?: string };
type W = {
  __TAURI_INTERNALS__: {
    invoke: (cmd: string, args?: object) => Promise<unknown>;
    transformCallback: (cb: (e: { payload: unknown }) => void) => number;
  };
  __qa: { events: unknown[]; barrier: number; seq: number; pending: Record<string, Outcome> };
};

/** Launches the app in a new data dir (or `dir`) and listens to `kbot://connectors` in the page. */
async function open(env: Record<string, string> = {}, dir?: string) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), "kbot-e2e-google-"));
  const session = await launch(dataDir, env);
  const { browser } = session;
  await browser.execute(async () => {
    const w = window as unknown as W;
    const t = w.__TAURI_INTERNALS__;
    w.__qa = { events: [], barrier: 0, seq: 0, pending: {} };
    await t.invoke("plugin:event|listen", {
      event: "kbot://connectors",
      target: { kind: "Any" },
      handler: t.transformCallback((e) => w.__qa.events.push(e.payload)),
    });
    await t.invoke("plugin:event|listen", {
      event: "e2e://barrier",
      target: { kind: "Any" },
      handler: t.transformCallback((e) => {
        w.__qa.barrier = e.payload as number;
      }),
    });
  });
  return {
    dataDir,
    browser,
    /** Closes the app and keeps the data dir (for a relaunch). */
    async quit() {
      await session.close();
    },
    async close() {
      await session.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Awaited invoke: `{ ok }` (null for no value) or `{ err }` with the rejection text. */
async function call(b: Browser, cmd: string, args: object = {}): Promise<{ ok?: unknown; err?: string }> {
  return (await b.execute(
    async (cmd, args) => {
      try {
        return { ok: (await (window as unknown as W).__TAURI_INTERNALS__.invoke(cmd, args)) ?? null };
      } catch (e) {
        return { err: typeof e === "string" ? e : JSON.stringify(e) };
      }
    },
    cmd,
    args,
  )) as { ok?: unknown; err?: string };
}

/** Starts an invoke without awaiting it; read it with `pending` / `settle`. */
async function start(b: Browser, key: string, cmd: string, args: object = {}) {
  await b.execute(
    (key, cmd, args) => {
      const w = window as unknown as W;
      const p = (w.__qa.pending[key] = { done: false } as Outcome);
      w.__TAURI_INTERNALS__.invoke(cmd, args).then(
        (v) => Object.assign(p, { done: true, ok: v ?? null }),
        (e) => Object.assign(p, { done: true, err: typeof e === "string" ? e : JSON.stringify(e) }),
      );
    },
    key,
    cmd,
    args,
  );
}

async function pending(b: Browser, key: string): Promise<Outcome> {
  return (await b.execute((key) => (window as unknown as W).__qa.pending[key], key)) as Outcome;
}

/** Waits until the started invoke ends (or `timeout` passes) and returns its outcome. */
async function settle(b: Browser, key: string, timeout = 10_000): Promise<Outcome> {
  const end = Date.now() + timeout;
  for (;;) {
    const p = await pending(b, key);
    if (p.done || Date.now() > end) return p;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Every `kbot://connectors` payload since the last call (taken after a barrier event). */
async function events(b: Browser): Promise<unknown[]> {
  return (await b.execute(async () => {
    const w = window as unknown as W;
    const seq = ++w.__qa.seq;
    await w.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "e2e://barrier", payload: seq });
    const end = Date.now() + 5_000;
    while (w.__qa.barrier !== seq) {
      if (Date.now() > end) throw new Error("barrier event never arrived");
      await new Promise((r) => setTimeout(r, 5));
    }
    return w.__qa.events.splice(0);
  })) as unknown[];
}

const keychain = (dir: string): Record<string, string> | null => {
  const f = join(dir, "keychain.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
};
const urls = (dir: string): string[] => {
  const f = join(dir, "opened-urls.txt");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
};
async function waitUrls(dir: string, n: number, timeout = 5_000) {
  const end = Date.now() + timeout;
  while (urls(dir).length < n) {
    if (Date.now() > end) throw new Error(`expected ${n} URL(s) in opened-urls.txt, have ${urls(dir).length}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return urls(dir);
}
const dbBytesContain = (dir: string, needle: string) =>
  ["kbot.db", "kbot.db-wal", "kbot.db-shm"].some(
    (f) => existsSync(join(dir, f)) && readFileSync(join(dir, f)).includes(Buffer.from(needle)),
  );

/** What the "nothing changed" check compares: connectors, keychain.json, number of sign-in URLs. */
async function snapshot(b: Browser, dir: string) {
  return { connectors: (await call(b, "connectors")).ok, keychain: keychain(dir), urls: urls(dir).length };
}

/** The visible text of a sign-in result page. */
const pageText = (html: string) =>
  html
    .replace(/<head[\s\S]*?<\/head>/i, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/**
 * One bounded TCP connect to `host:port`: "refused" (nothing listens), "open"
 * (a listener accepted), or "error" (timeout or any other failure, which proves nothing).
 */
function tcpProbe(host: string, port: number, ms = 1_000): Promise<{ result: "refused" | "open" | "error"; detail: string }> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (result: "refused" | "open" | "error", detail: string) => {
      sock.destroy();
      resolve({ result, detail });
    };
    sock.setTimeout(ms, () => done("error", `timeout after ${ms} ms`));
    sock.once("connect", () => done("open", "connection accepted"));
    sock.once("error", (e: NodeJS.ErrnoException) =>
      done(e.code === "ECONNREFUSED" ? "refused" : "error", `${e.code ?? ""} ${e.message}`.trim()),
    );
  });
}

/**
 * True only once a TCP connect to the local sign-in address is refused. A listener that
 * still accepts, a timeout or any other error is retried until `timeout`, then reported.
 */
async function portClosed(redirect: string, timeout = 3_000) {
  const u = new URL(redirect);
  const end = Date.now() + timeout;
  for (;;) {
    const p = await tcpProbe(u.hostname, Number(u.port));
    if (p.result === "refused") return { closed: true, detail: p.detail };
    if (Date.now() > end) return { closed: false, detail: `not refused (${p.result}): ${p.detail}` };
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function importA(b: Browser) {
  const r = await call(b, "import_google_client", { json: json(DESKTOP_A) });
  assert.deepEqual(r.ok, A_CONN, "Given: desktop-a.json imported");
  await events(b); // drop the import's event
}

/** Starts `connect_gmail` and waits for its sign-in URL (the `n`th in opened-urls.txt). */
async function connectWaiting(b: Browser, dir: string, key = "c1", n = 1) {
  await start(b, key, "connect_gmail");
  const list = await waitUrls(dir, n);
  const url = new URL(list[n - 1]);
  return { url, redirect: url.searchParams.get("redirect_uri") ?? "", state: url.searchParams.get("state") ?? "" };
}

test("TC-1: importing a valid Desktop client stores it in the keychain only", async () => {
  const s = await open();
  try {
    const before = await snapshot(s.browser, s.dataDir);
    assert.deepEqual(before.connectors, [], "Given: connectors []");

    const r = await call(s.browser, "import_google_client", { json: json(DESKTOP_A) });
    assert.deepEqual(r.ok, A_CONN);
    assert.deepEqual((await call(s.browser, "connectors")).ok, [A_CONN]);
    const ev = await events(s.browser);
    assert.deepEqual(ev, [[A_CONN]], "one kbot://connectors event with the list");

    const kc = keychain(s.dataDir);
    assert.deepEqual(kc && Object.keys(kc), ["gmail:client"], "keychain.json: gmail:client, no gmail:token");
    assert.ok(kc?.["gmail:client"].includes("SECRET-A-e2e"), "gmail:client holds the secret");
    assert.equal(dbBytesContain(s.dataDir, "SECRET-A-e2e"), false, "kbot.db has no client secret");
    assert.equal(JSON.stringify([r, ev]).includes("SECRET"), false, "result and event carry no secret");
  } finally {
    await s.close();
  }
});

test("TC-2: a Web application client is refused and nothing is saved", async () => {
  const s = await open();
  try {
    const before = await snapshot(s.browser, s.dataDir);
    const r = await call(s.browser, "import_google_client", { json: json(WEB) });
    assert.equal(r.err, E2);
    const after = await snapshot(s.browser, s.dataDir);
    assert.deepEqual(after, before);
    assert.deepEqual(after.connectors, []);
    assert.ok(!after.keychain?.["gmail:client"]);
    assert.deepEqual(await events(s.browser), []);
  } finally {
    await s.close();
  }
});

test("TC-3: input that isn't a Google client file is refused (E1)", async () => {
  const s = await open();
  try {
    const padded = (kb: number) => json({ installed: { ...DESKTOP_A.installed, padding: "x".repeat(kb * 1024) } });
    const rows: [string, string][] = [
      ["not JSON", "hello {"],
      ["JSON without installed/web", '{"other": {"client_id": "x"}}'],
      ["empty text", ""],
      ["valid desktop-a.json padded past 64 KB", padded(70)],
    ];
    for (const [row, text] of rows) {
      const before = await snapshot(s.browser, s.dataDir);
      const r = await call(s.browser, "import_google_client", { json: text });
      assert.equal(r.err, E1, row);
      const after = await snapshot(s.browser, s.dataDir);
      assert.deepEqual(after, before, row);
      assert.deepEqual(after.connectors, [], row);
      assert.ok(!after.keychain?.["gmail:client"], row);
      assert.deepEqual(await events(s.browser), [], row);
    }

    // Control: the same padding under 64 KB imports, so the size is what the last row rejects.
    const under = padded(60);
    assert.ok(under.length < 64 * 1024);
    assert.deepEqual((await call(s.browser, "import_google_client", { json: under })).ok, A_CONN, "control under 64 KB");
  } finally {
    await s.close();
  }
});

test("TC-4: a Desktop file with a missing or bad field is refused (E3)", async () => {
  const s = await open();
  try {
    const changed = (f: (o: Record<string, unknown>) => void) => {
      const o: Record<string, unknown> = { ...DESKTOP_A.installed };
      f(o);
      return json({ installed: o });
    };
    const rows: [string, string][] = [
      ["client_secret removed", changed((o) => delete o.client_secret)],
      ["client_id removed", changed((o) => delete o.client_id)],
      ['project_id = ""', changed((o) => (o.project_id = ""))],
      ["client_id = 123", changed((o) => (o.client_id = 123))],
    ];
    for (const [row, text] of rows) {
      const before = await snapshot(s.browser, s.dataDir);
      const r = await call(s.browser, "import_google_client", { json: text });
      assert.equal(r.err, E1, row);
      const after = await snapshot(s.browser, s.dataDir);
      assert.deepEqual(after, before, row);
      assert.deepEqual(after.connectors, [], row);
      assert.ok(!after.keychain?.["gmail:client"], row);
      assert.deepEqual(await events(s.browser), [], row);
    }
  } finally {
    await s.close();
  }
});

test("TC-5: a rejected file leaves the existing client untouched", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const before = await snapshot(s.browser, s.dataDir);
    assert.equal((await call(s.browser, "import_google_client", { json: json(WEB) })).err, E2);
    assert.equal((await call(s.browser, "import_google_client", { json: "not json" })).err, E1);
    const after = await snapshot(s.browser, s.dataDir);
    assert.deepEqual(after.connectors, [A_CONN]);
    assert.deepEqual(after, before);
    assert.ok(after.keychain?.["gmail:client"].includes("SECRET-A-e2e"));
    assert.deepEqual(await events(s.browser), []);
  } finally {
    await s.close();
  }
});

test("TC-6: importing a second client replaces the first", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const r = await call(s.browser, "import_google_client", { json: json(DESKTOP_B) });
    assert.deepEqual(r.ok, B_CONN);
    assert.deepEqual((await call(s.browser, "connectors")).ok, [B_CONN]);
    const kc = keychain(s.dataDir);
    assert.ok(kc?.["gmail:client"].includes("SECRET-B-e2e"));
    assert.equal(JSON.stringify(kc).includes("SECRET-A-e2e"), false, "the first secret is gone");
    const ev = await events(s.browser);
    assert.ok(ev.length >= 1, "an event fired");
    assert.deepEqual(ev.at(-1), [B_CONN]);
  } finally {
    await s.close();
  }
});

test("TC-7: connect without an imported client is refused", async () => {
  const s = await open();
  try {
    const r = await call(s.browser, "connect_gmail");
    assert.equal(r.err, E13);
    await s.browser.pause(500); // a stray URL write would show by now
    const after = await snapshot(s.browser, s.dataDir);
    assert.equal(after.urls, 0, "no sign-in URL");
    assert.deepEqual(after.connectors, []);
    assert.deepEqual(await events(s.browser), []);
  } finally {
    await s.close();
  }
});

test("TC-8: connect starts a correct read-only, PKCE sign-in request", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const w = await connectWaiting(s.browser, s.dataDir);
    await s.browser.pause(300);
    const list = urls(s.dataDir);
    assert.equal(list.length, 1, "exactly one URL");
    const p = Object.fromEntries(w.url.searchParams);
    assert.equal(w.url.host, "accounts.google.com");
    assert.equal(p.client_id, "a-id.apps.googleusercontent.com");
    assert.equal(p.scope, "https://www.googleapis.com/auth/gmail.readonly");
    assert.ok(p.code_challenge, "code_challenge present");
    assert.equal(p.code_challenge_method, "S256");
    assert.match(w.redirect, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(Number(new URL(w.redirect).port) > 0, "non-zero port");
    assert.ok(p.state, "state present");
    assert.equal(p.access_type, "offline");
    assert.equal(p.prompt, "consent");
    assert.equal(list[0].includes("SECRET-A-e2e"), false, "no client secret in the URL");
    assert.deepEqual((await call(s.browser, "connectors")).ok, [A_CONN], "still client_only while it waits");
    assert.equal((await pending(s.browser, "c1")).done, false, "connect_gmail still waiting");

    assert.equal((await call(s.browser, "cancel_connect")).ok, true, "cleanup");
    await settle(s.browser, "c1");
  } finally {
    await s.close();
  }
});

test("TC-9: cancel ends a waiting sign-in and saves nothing", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const w = await connectWaiting(s.browser, s.dataDir);
    const before = await snapshot(s.browser, s.dataDir);
    assert.equal((await call(s.browser, "cancel_connect")).ok, true);
    assert.equal((await settle(s.browser, "c1")).err, E5);
    const after = await snapshot(s.browser, s.dataDir);
    assert.deepEqual(after, before);
    assert.deepEqual(after.connectors, [A_CONN]);
    assert.ok(!after.keychain?.["gmail:token"]);
    assert.deepEqual(await events(s.browser), []);
    const port = await portClosed(w.redirect);
    assert.ok(port.closed, port.detail);
  } finally {
    await s.close();
  }
});

test("TC-10: pressing Connect again replaces the waiting sign-in", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const w1 = await connectWaiting(s.browser, s.dataDir, "c1", 1);
    const w2 = await connectWaiting(s.browser, s.dataDir, "c2", 2);
    assert.equal((await settle(s.browser, "c1")).err, E5, "the first call is cancelled");
    assert.notEqual(w2.state, w1.state, "a new state");
    assert.equal((await pending(s.browser, "c2")).done, false, "the second sign-in waits");
    const mid = await snapshot(s.browser, s.dataDir);
    assert.equal(mid.urls, 2);
    assert.deepEqual(mid.connectors, [A_CONN]);
    assert.equal((await call(s.browser, "cancel_connect")).ok, true);
    assert.equal((await settle(s.browser, "c2")).err, E5);
    assert.deepEqual(await events(s.browser), []);
  } finally {
    await s.close();
  }
});

test("TC-11: the sign-in times out with no answer", async () => {
  const s = await open({ KBOT_E2E_CONNECT_TIMEOUT_MS: "2000" });
  try {
    await importA(s.browser);
    const before = await snapshot(s.browser, s.dataDir);
    const t0 = Date.now();
    const w = await connectWaiting(s.browser, s.dataDir);
    const end = await settle(s.browser, "c1", 10_000);
    const elapsed = Date.now() - t0;
    assert.equal(end.err, E6);
    assert.ok(elapsed >= 1_900 && elapsed < 6_000, `about 2 s (took ${elapsed} ms incl. polling)`);
    const after = await snapshot(s.browser, s.dataDir);
    assert.deepEqual(after.connectors, [A_CONN]);
    assert.deepEqual(after.keychain, before.keychain, "no gmail:token");
    assert.deepEqual(await events(s.browser), []);
    const port = await portClosed(w.redirect);
    assert.ok(port.closed, port.detail);
  } finally {
    await s.close();
  }
});

test("TC-12: a sign-in answer with a wrong state shows the error page", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const w = await connectWaiting(s.browser, s.dataDir);
    const before = await snapshot(s.browser, s.dataDir);
    // A wrong state with a code: never the real state (that would reach Google).
    const res = await fetch(`${w.redirect}?code=x&state=wrong`);
    assert.equal(pageText(await res.text()), "Couldn't connect: the sign-in didn't match. Try again. Go back to Kbot to try again.");
    assert.equal((await settle(s.browser, "c1")).err, E7);
    assert.deepEqual(await snapshot(s.browser, s.dataDir), before);
    assert.deepEqual(await events(s.browser), []);
    const port = await portClosed(w.redirect);
    assert.ok(port.closed, `single-use: ${port.detail}`);
  } finally {
    await s.close();
  }
});

test("TC-13: a Google refusal (access_denied) shows the error page", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const w = await connectWaiting(s.browser, s.dataDir);
    const before = await snapshot(s.browser, s.dataDir);
    const res = await fetch(`${w.redirect}?error=access_denied&state=${encodeURIComponent(w.state)}`);
    assert.equal(pageText(await res.text()), `Couldn't connect: ${E8} Go back to Kbot to try again.`);
    assert.equal((await settle(s.browser, "c1")).err, E8);
    assert.deepEqual(await snapshot(s.browser, s.dataDir), before);
    assert.deepEqual(await events(s.browser), []);
  } finally {
    await s.close();
  }
});

test("TC-14: a stray request does not end the sign-in", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const w = await connectWaiting(s.browser, s.dataDir);
    const res = await fetch(`${w.redirect}/favicon.ico`);
    await res.text();
    assert.equal(res.status, 404);
    await s.browser.pause(300);
    assert.equal((await pending(s.browser, "c1")).done, false, "still waiting");
    assert.equal((await call(s.browser, "cancel_connect")).ok, true);
    assert.equal((await settle(s.browser, "c1")).err, E5);
  } finally {
    await s.close();
  }
});

test("TC-15: Disconnect or Remove cancels a waiting sign-in", async () => {
  const rows: [string, unknown][] = [
    ["disconnect_gmail", [A_CONN]],
    ["remove_google_client", []],
  ];
  for (const [cmd, want] of rows) {
    const s = await open();
    try {
      await importA(s.browser);
      const w = await connectWaiting(s.browser, s.dataDir);
      assert.equal((await call(s.browser, cmd)).err, undefined, cmd);
      assert.equal((await settle(s.browser, "c1")).err, E5, cmd);
      assert.deepEqual((await call(s.browser, "connectors")).ok, want, cmd);
      const port = await portClosed(w.redirect);
      assert.ok(port.closed, `${cmd}: ${port.detail}`);
    } finally {
      await s.close();
    }
  }
});

test("TC-16: Remove client deletes it everywhere", async () => {
  const s = await open();
  try {
    await importA(s.browser);
    const r = await call(s.browser, "remove_google_client");
    assert.equal(r.err, undefined);
    assert.equal(r.ok, null, "no value");
    assert.deepEqual((await call(s.browser, "connectors")).ok, []);
    const kc = keychain(s.dataDir);
    assert.ok(!kc?.["gmail:client"] && !kc?.["gmail:token"], `keychain.json: ${JSON.stringify(kc)}`);
    assert.deepEqual(await events(s.browser), [[]]);
    assert.equal((await call(s.browser, "connect_gmail")).err, E13);
  } finally {
    await s.close();
  }
});

test("TC-17: no-op commands succeed and change nothing", async () => {
  let s = await open();
  try {
    await importA(s.browser);
    const before = await snapshot(s.browser, s.dataDir);
    assert.equal((await call(s.browser, "cancel_connect")).ok, false, "cancel with nothing waiting");
    assert.deepEqual(await snapshot(s.browser, s.dataDir), before);
    // R10: a no-op may fire an event, but only with the unchanged list.
    for (const e of await events(s.browser)) assert.deepEqual(e, [A_CONN]);

    assert.deepEqual((await call(s.browser, "disconnect_gmail")).ok, A_CONN, "disconnect while client_only");
    const after = await snapshot(s.browser, s.dataDir);
    assert.deepEqual(after.connectors, [A_CONN]);
    assert.ok(after.keychain?.["gmail:client"].includes("SECRET-A-e2e"));
    for (const e of await events(s.browser)) assert.deepEqual(e, [A_CONN]);
  } finally {
    await s.close();
  }

  s = await open();
  try {
    const r = await call(s.browser, "remove_google_client");
    assert.equal(r.err, undefined, "remove with no client");
    assert.deepEqual((await call(s.browser, "connectors")).ok, []);
    for (const e of await events(s.browser)) assert.deepEqual(e, []);
  } finally {
    await s.close();
  }
});

// =====================================================================================
// `[E2E-003]` cases against the fake Google (`fake-google.ts`). The e2e build
// GETs the sign-in URL itself and follows the fake's redirect, so
// `connect_gmail` completes with no browser; the page it ended on is saved to
// `<dataDir>/signin-page.html` (removed when a sign-in starts).

const CLIENT = readFileSync(GOOGLE_CLIENT, "utf8");
const CLIENT_OTHER = readFileSync(GOOGLE_CLIENT_OTHER, "utf8");
const CLIENT_SECRET = JSON.parse(CLIENT).installed.client_secret as string;
const SUCCESS_PAGE = "Kbot is connected. You can close this tab.";
const E9 = "Kbot needs permission to read your email. Connect again and tick it.";
const E10 = "Google doesn't recognize this client. Import the JSON again.";
const E12 = "Turn on the Gmail API in your Google Cloud project.";
const E14 = "Couldn't reach Google. Check your connection and try again.";
const RECONNECT = "Google no longer accepts Kbot's sign-in. Connect Gmail again in Kbot Settings › Connectors.";
const errorPage = (message: string) => `Couldn't connect: ${message.replace(/\.$/, "")}. Go back to Kbot to try again.`;

/** google-client.json imported, not connected. */
const FX_CONN = { ...A_CONN, clientId: "desk-id.apps.googleusercontent.com" };

/** One case's checks: each is recorded; `done()` fails with every failed one (and files them under `KBOT_E2E_FACTS`). */
class TC {
  name: string;
  checks: { step: string; ok: boolean; detail?: unknown }[] = [];
  constructor(name: string) {
    this.name = name;
  }
  check(step: string, ok: boolean, detail?: unknown) {
    this.checks.push({ step, ok, detail });
  }
  eq(step: string, got: unknown, want: unknown) {
    this.check(step, isDeepStrictEqual(got, want), { got, want });
  }
  done() {
    const facts = process.env.KBOT_E2E_FACTS;
    if (facts) {
      mkdirSync(facts, { recursive: true });
      writeFileSync(join(facts, `${this.name}.json`), JSON.stringify(this.checks, null, 2));
    }
    const failed = this.checks.filter((c) => !c.ok);
    assert.equal(failed.length, 0, failed.map((f) => `${f.step}: ${JSON.stringify(f.detail)}`).join("\n"));
  }
}

const PAGE = "signin-page.html";
const signinPage = (dir: string) => (existsSync(join(dir, PAGE)) ? pageText(readFileSync(join(dir, PAGE), "utf8")) : null);
/** Waits for the sign-in page to exist (it is removed when a sign-in starts). */
async function waitPage(dir: string, timeout = 10_000): Promise<string | null> {
  const end = Date.now() + timeout;
  while (!existsSync(join(dir, PAGE)) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return signinPage(dir);
}
const keys = (dir: string) => Object.keys(keychain(dir) ?? {}).sort();
const connectors = async (b: Browser) => (await call(b, "connectors")).ok as Record<string, unknown>[];

type Session = Awaited<ReturnType<typeof open>>;

/** Runs `body` with a fresh fake Google and an app launched against it, google-client.json imported. */
async function withFake(body: (fake: FakeGoogle, s: Session) => Promise<void>) {
  const fake = await startFakeGoogle();
  try {
    const s = await open(fake.env());
    try {
      const r = await call(s.browser, "import_google_client", { json: CLIENT });
      assert.deepEqual(r.ok, FX_CONN, "Given: google-client.json imported");
      await events(s.browser);
      await body(fake, s);
    } finally {
      await s.close();
    }
  } finally {
    await fake.close();
  }
}

/** `connect_gmail` to its end (the fake answers the sign-in). */
async function connectGmail(b: Browser, key = "connect") {
  await start(b, key, "connect_gmail");
  const o = await settle(b, key, 20_000);
  return o.done ? (o.err !== undefined ? { err: o.err } : { ok: o.ok }) : { pending: true };
}

/** Connected as `account`, then a refused refresh: `reconnect`. Returns the access-token call's answer. */
async function toReconnect(t: TC, fake: FakeGoogle, b: Browser, account: string) {
  fake.set({ account, accessExpiresIn: 0 });
  t.eq("setup: connect_gmail succeeds", await connectGmail(b), { ok: { account, status: "connected" } });
  await events(b);
  fake.set({ refresh: "invalid_grant" });
  return call(b, "e2e_gmail_access_token");
}

test("TC-18: full connect succeeds and reports the account (fake Google)", async () => {
  const t = new TC("T018-TC-18");
  await withFake(async (fake, s) => {
    fake.set({ account: "e2e.user@gmail.com" });
    t.eq("connect_gmail returns the account, connected", await connectGmail(s.browser), { ok: { account: "e2e.user@gmail.com", status: "connected" } });
    t.eq("the browser page reads exactly the success text", await waitPage(s.dataDir), SUCCESS_PAGE);
    const list = await connectors(s.browser);
    const g = list[0] ?? {};
    t.eq("connectors: connected, that account, same client", { ...g, scopes: undefined, connectedAt: undefined }, {
      ...FX_CONN,
      account: "e2e.user@gmail.com",
      status: "connected",
      scopes: undefined,
      connectedAt: undefined,
    });
    t.check(`scopes contain "${GMAIL_SCOPE}"`, String(g.scopes ?? "").split(" ").includes(GMAIL_SCOPE), g.scopes);
    t.check("connectedAt set", typeof g.connectedAt === "number" && (g.connectedAt as number) > 0, g.connectedAt);
    t.eq("the event fired with that list", (await events(s.browser)).at(-1), list);
    t.eq("keychain.json holds gmail:client and gmail:token", keys(s.dataDir), ["gmail:client", "gmail:token"]);
    const refresh = JSON.parse(keychain(s.dataDir)?.["gmail:token"] ?? "{}").refreshToken as string;
    const access = (await call(s.browser, "e2e_gmail_access_token")).ok as string;
    t.check("control: the tokens are known (refresh from keychain.json, access from the cache)", !!refresh?.startsWith("1//fake-") && !!access?.startsWith("ya29.fake-"), { refresh: !!refresh, access: !!access });
    for (const [what, value] of [
      ["client secret", CLIENT_SECRET],
      ["refresh token", refresh],
      ["access token", access],
    ] as const) {
      t.eq(`kbot.db bytes do not contain the ${what}`, !!value && dbBytesContain(s.dataDir, value), false);
    }
    t.check("control: the client secret is in keychain.json", !!keychain(s.dataDir)?.["gmail:client"]?.includes(CLIENT_SECRET));
  });
  t.done();
});

test("TC-19: the connection survives an app restart (fake Google)", async () => {
  const t = new TC("T018-TC-19");
  const fake = await startFakeGoogle({ account: "e2e.user@gmail.com" });
  const dir = mkdtempSync(join(tmpdir(), "kbot-e2e-google-"));
  try {
    const first = await open(fake.env(), dir);
    t.check("setup: import", "ok" in (await call(first.browser, "import_google_client", { json: CLIENT })));
    t.eq("setup: connect", await connectGmail(first.browser), { ok: { account: "e2e.user@gmail.com", status: "connected" } });
    const before = { urls: urls(dir).length, token: fake.count("/token"), revoke: fake.count("/revoke") };
    await first.quit();
    const second = await open(fake.env(), dir);
    try {
      await second.browser.pause(1_000); // let startup recovery run
      const g = (await connectors(second.browser))[0] ?? {};
      t.eq("after restart: connected with that account", { status: g.status, account: g.account }, { status: "connected", account: "e2e.user@gmail.com" });
      t.eq("no URL added to opened-urls.txt", urls(dir).length, before.urls);
      t.eq("no /token request on relaunch", fake.count("/token"), before.token);
      t.eq("no /revoke on relaunch", fake.count("/revoke"), before.revoke);
      t.eq("keychain.json still holds both entries", keys(dir), ["gmail:client", "gmail:token"]);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await fake.close();
  }
  t.done();
});

test("TC-20: an expired access token is refreshed once under concurrent calls (fake Google)", async () => {
  const t = new TC("T018-TC-20");
  await withFake(async (fake, s) => {
    fake.set({ accessExpiresIn: 0, refreshExpiresIn: 3599 });
    t.eq("setup: connect", await connectGmail(s.browser), { ok: { account: "test@example.com", status: "connected" } });
    const before = { refresh: fake.count("/token", "refresh_token"), urls: urls(s.dataDir).length };
    const results = (await s.browser.execute(async () => {
      const invoke = (window as unknown as W).__TAURI_INTERNALS__.invoke;
      return Promise.all(
        [1, 2, 3, 4].map(() =>
          invoke("e2e_gmail_access_token").then(
            (v) => ({ ok: v }),
            (e) => ({ err: String(e) }),
          ),
        ),
      );
    })) as { ok?: unknown; err?: string }[];
    t.check("all 4 calls succeed with a non-empty token", results.length === 4 && results.every((r) => typeof r.ok === "string" && r.ok.length > 0), results.map((r) => (r.ok ? "token" : r)));
    t.check("all 4 got the same (refreshed) token", new Set(results.map((r) => r.ok)).size === 1);
    t.eq("the fake got exactly one refresh_token request for the burst", fake.count("/token", "refresh_token") - before.refresh, 1);
    t.eq("no URL added to opened-urls.txt", urls(s.dataDir).length, before.urls);
    t.eq("status stays connected", (await connectors(s.browser))[0]?.status, "connected");
  });
  t.done();
});

test("TC-21: Google rejects the refresh → reconnect (fake Google)", async () => {
  const t = new TC("T018-TC-21");
  await withFake(async (fake, s) => {
    const r = await toReconnect(t, fake, s.browser, "e2e.user@gmail.com");
    t.eq("the call rejects with the reconnect text", r, { err: RECONNECT });
    const list = await connectors(s.browser);
    t.eq("connectors: reconnect, account kept, same projectId", { status: list[0]?.status, account: list[0]?.account, projectId: list[0]?.projectId }, {
      status: "reconnect",
      account: "e2e.user@gmail.com",
      projectId: "my-kbot-123",
    });
    t.eq("the event fired with that list", await events(s.browser), [list]);
    t.eq("keychain.json keeps gmail:client, no gmail:token", keys(s.dataDir), ["gmail:client"]);
  });
  t.done();
});

test("TC-22: connect again from reconnect, as another account (fake Google)", async () => {
  const t = new TC("T018-TC-22");
  await withFake(async (fake, s) => {
    await toReconnect(t, fake, s.browser, "e2e.user@gmail.com");
    t.eq("setup: reconnect", (await connectors(s.browser))[0]?.status, "reconnect");
    fake.reset();
    fake.set({ account: "other.user@gmail.com" });
    t.eq("connect_gmail returns the other account", await connectGmail(s.browser), { ok: { account: "other.user@gmail.com", status: "connected" } });
    const g = (await connectors(s.browser))[0] ?? {};
    t.eq("connectors shows that account, connected", { status: g.status, account: g.account }, { status: "connected", account: "other.user@gmail.com" });
  });
  t.done();
});

test("TC-23: Gmail permission unticked is refused (E9, fake Google)", async () => {
  const t = new TC("T018-TC-23");
  await withFake(async (fake, s) => {
    fake.set({ scope: "none" });
    const before = await snapshot(s.browser, s.dataDir);
    t.eq("connect_gmail rejects with exactly E9", await connectGmail(s.browser), { err: E9 });
    const page = await waitPage(s.dataDir);
    t.eq("the browser page reads the E9 error page", page, errorPage(E9));
    t.check("the success page was never shown", page !== SUCCESS_PAGE);
    const after = await snapshot(s.browser, s.dataDir);
    t.eq("nothing changed (client_only, no gmail:token)", { connectors: after.connectors, keychain: after.keychain }, { connectors: before.connectors, keychain: before.keychain });
    t.eq("no event", await events(s.browser), []);
    t.eq("the unused grant was revoked", fake.count("/revoke"), 1);
  });
  t.done();
});

test("TC-24: other Google-side connect errors (fake Google)", async () => {
  const t = new TC("T018-TC-24");
  await withFake(async (fake, s) => {
    const rows = [
      ["invalid_client at exchange", { exchange: "invalid_client" }, E10],
      ["Gmail API disabled (profile)", { gmail: "disabled" }, E12],
      ["Google unreachable", { exchange: "drop" }, E14],
      ['unexpected error "xyz"', { exchange: "error:xyz" }, "Google returned an error: xyz"],
    ] as const;
    const before = await snapshot(s.browser, s.dataDir);
    for (const [name, sw, text] of rows) {
      fake.reset();
      fake.set(sw);
      t.eq(`${name}: connect_gmail rejects with the row's text`, await connectGmail(s.browser, name), { err: text });
      t.eq(`${name}: the browser page`, await waitPage(s.dataDir), errorPage(text));
      const after = await snapshot(s.browser, s.dataDir);
      t.eq(`${name}: nothing changed`, { connectors: after.connectors, keychain: after.keychain }, { connectors: before.connectors, keychain: before.keychain });
      t.eq(`${name}: no event`, await events(s.browser), []);
    }
  });
  t.done();
});

test("TC-25: Disconnect revokes and keeps the client (fake Google)", async () => {
  const t = new TC("T018-TC-25");
  // Row 1: connected.
  await withFake(async (fake, s) => {
    t.eq("row 1 setup: connect", await connectGmail(s.browser), { ok: { account: "test@example.com", status: "connected" } });
    t.eq("row 1 setup: one live refresh token", fake.liveRefreshTokens().length, 1);
    await events(s.browser);
    const r = await call(s.browser, "disconnect_gmail");
    t.eq("row 1: returns client_only, account null, same projectId", r, { ok: FX_CONN });
    t.eq("row 1: the event fired with that list", await events(s.browser), [[FX_CONN]]);
    t.eq("row 1: the fake got one revoke", fake.count("/revoke"), 1);
    t.eq("row 1: no live refresh token left", fake.liveRefreshTokens(), []);
    t.eq("row 1: keychain.json has gmail:client, no gmail:token", keys(s.dataDir), ["gmail:client"]);
    fake.reset();
    t.eq("row 1: a new connect with the same client succeeds", await connectGmail(s.browser, "again"), { ok: { account: "test@example.com", status: "connected" } });
  });
  // Row 2: reconnect (fresh fake).
  await withFake(async (fake, s) => {
    await toReconnect(t, fake, s.browser, "test@example.com");
    t.eq("row 2 setup: reconnect", (await connectors(s.browser))[0]?.status, "reconnect");
    await events(s.browser);
    fake.reset();
    const r = await call(s.browser, "disconnect_gmail");
    t.eq("row 2: returns client_only, account null, same projectId", r, { ok: FX_CONN });
    t.eq("row 2: the event fired with that list", await events(s.browser), [[FX_CONN]]);
    t.eq("row 2: no revoke (nothing left to revoke)", fake.count("/revoke"), 0);
    t.eq("row 2: keychain.json has gmail:client, no gmail:token", keys(s.dataDir), ["gmail:client"]);
    t.eq("row 2: a new connect with the same client succeeds", await connectGmail(s.browser, "again"), { ok: { account: "test@example.com", status: "connected" } });
  });
  t.done();
});

test("TC-26: Disconnect still works offline (E16, fake Google)", async () => {
  const t = new TC("T018-TC-26");
  await withFake(async (fake, s) => {
    t.eq("setup: connect", await connectGmail(s.browser), { ok: { account: "test@example.com", status: "connected" } });
    fake.set({ revoke: "drop" });
    const r = await call(s.browser, "disconnect_gmail");
    t.eq("disconnect succeeds with client_only, account null", r, { ok: FX_CONN });
    t.eq("keychain.json has no gmail:token", keys(s.dataDir), ["gmail:client"]);
    t.eq("control: the revoke was tried and dropped", fake.requests.filter((x) => x.path === "/revoke").map((x) => x.status), [null]);
  });
  t.done();
});

test("TC-27: Remove client while connected (fake Google)", async () => {
  const t = new TC("T018-TC-27");
  await withFake(async (fake, s) => {
    t.eq("setup: connect", await connectGmail(s.browser), { ok: { account: "test@example.com", status: "connected" } });
    await events(s.browser);
    const r = await call(s.browser, "remove_google_client");
    t.eq("remove_google_client succeeds", r, { ok: null });
    t.eq("the fake got a revoke", fake.count("/revoke"), 1);
    t.eq("connectors returns []", await connectors(s.browser), []);
    t.eq("keychain.json has neither gmail:client nor gmail:token", keys(s.dataDir), []);
    t.eq("the event fired with []", await events(s.browser), [[]]);
  });
  t.done();
});

test("TC-28: importing a new client while connected disconnects first (fake Google)", async () => {
  const t = new TC("T018-TC-28");
  await withFake(async (fake, s) => {
    t.eq("setup: connect", await connectGmail(s.browser), { ok: { account: "test@example.com", status: "connected" } });
    const r = await call(s.browser, "import_google_client", { json: CLIENT_OTHER });
    const g = (await connectors(s.browser))[0] ?? {};
    t.check("import succeeded", "ok" in r, r);
    t.eq("connectors: client_only, other-proj-456, account null", { status: g.status, projectId: g.projectId, account: g.account }, {
      status: "client_only",
      projectId: "other-proj-456",
      account: null,
    });
    t.eq("gmail:token is gone", keys(s.dataDir), ["gmail:client"]);
    t.check("gmail:client is the new client", !!keychain(s.dataDir)?.["gmail:client"]?.includes("SECRET-B-e2e"));
    t.eq("the fake got a revoke", fake.count("/revoke"), 1);
  });
  t.done();
});

test("TC-29: a failed reconnect keeps the reconnect state and account (fake Google)", async () => {
  const t = new TC("T018-TC-29");
  await withFake(async (fake, s) => {
    await toReconnect(t, fake, s.browser, "e2e.user@gmail.com");
    t.eq("setup: reconnect", (await connectors(s.browser))[0]?.status, "reconnect");
    await events(s.browser);
    fake.reset();
    const h = fake.hold();
    await start(s.browser, "re", "connect_gmail");
    await h.reached;
    t.eq("cancel_connect while it waits", await call(s.browser, "cancel_connect"), { ok: true });
    t.eq("connect_gmail fails with Connection cancelled", { err: (await settle(s.browser, "re")).err }, { err: E5 });
    h.release();
    const page = await waitPage(s.dataDir);
    t.check("the success page was never shown (after release)", page !== null && page !== SUCCESS_PAGE, page);
    const g = (await connectors(s.browser))[0] ?? {};
    t.eq("still reconnect with account e2e.user@gmail.com", { status: g.status, account: g.account }, { status: "reconnect", account: "e2e.user@gmail.com" });
    t.eq("no event", await events(s.browser), []);
    t.eq("no gmail:token saved", keys(s.dataDir), ["gmail:client"]);
  });
  t.done();
});
