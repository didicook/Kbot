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
// `[E2E-003]` cases (TC-18 … TC-29) wait for the fake Google server; `[MOCK]`
// cases (TC-30, TC-31) are browser-mock checks; TC-32 is manual.
//
// Run with `npm run test:e2e`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Browser, launch } from "./app.ts";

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

/** Launches the app in a new data dir and listens to `kbot://connectors` in the page. */
async function open(env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "kbot-e2e-google-"));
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
