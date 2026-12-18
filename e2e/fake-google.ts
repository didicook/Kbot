// A local fake of Google's sign-in, token and Gmail endpoints (E2E-003), so
// the Gmail connector runs end to end in e2e tests with no real Google
// account, browser window or OS keychain.
//
// Start it, then launch the e2e build with `fake.env()`:
//
//   const fake = await startFakeGoogle();
//   const app = await launch(dataDir, { ...fake.env(), KBOT_E2E_PICK_FILE: GOOGLE_CLIENT });
//   ...
//   await fake.close();
//
// The e2e build reads `KBOT_GOOGLE_AUTH_URL` (sign-in `/o/oauth2/auth`,
// `/token`, `/revoke`) and `KBOT_GOOGLE_API_URL` (`/gmail/v1/…`); a release
// build ignores them. Instead of opening a browser, the e2e build GETs the
// sign-in URL itself, follows the fake's redirect back to Kbot's loopback
// listener and saves the page it ends on to `<KBOT_DATA_DIR>/signin-page.html`
// (removed when a sign-in starts, so wait for it to exist).
//
// The fake behaves like Google where Kbot depends on it: the sign-in checks
// every parameter Kbot sends, codes are single use and bound to the client,
// redirect URI and PKCE challenge, the code exchange checks the client
// secret and the code verifier, refresh needs a live refresh token, and the
// Gmail API needs a live access token. Switches (`set`) make it fail the way
// Google does. Node `http` only, no dependency.

import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

const FIXTURES = join(import.meta.dirname, "fixtures");

/** Desktop client fixture `my-kbot-123` (`desk-id.apps.googleusercontent.com`). */
export const GOOGLE_CLIENT = join(FIXTURES, "google-client.json");
/** Desktop client fixture `other-proj-456` (`other-id.apps.googleusercontent.com`). */
export const GOOGLE_CLIENT_OTHER = join(FIXTURES, "google-client-other.json");
/** Web application client fixture (Kbot refuses it). */
export const GOOGLE_CLIENT_WEB = join(FIXTURES, "google-client-web.json");

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

export interface Switches {
  /** The account the next sign-in approves as (Gmail `profile.emailAddress`). */
  account: string;
  /** `deny` → the consent page sends the user back with `error=access_denied`. */
  consent: "approve" | "deny";
  /** `none` → the token answer's scope has no `gmail.readonly` (the box was unticked). */
  scope: "gmail" | "none";
  /** The code exchange (`grant_type=authorization_code`). `drop` closes the connection. */
  exchange: "ok" | "invalid_client" | "invalid_grant" | `error:${string}` | "drop";
  /** Refresh (`grant_type=refresh_token`). */
  refresh: "ok" | "invalid_grant" | "drop";
  revoke: "ok" | "500" | "drop";
  /** `profile` and every other Gmail endpoint. */
  gmail: "ok" | "disabled" | "429" | "drop";
  /** `expires_in` of the code exchange answer (≤ 60: Kbot treats it as already stale). */
  accessExpiresIn: number;
  /** `expires_in` of a refresh answer. */
  refreshExpiresIn: number;
  /** A refresh answer carries a new refresh token. */
  rotateRefresh: boolean;
}

export interface FakeRequest {
  method: string;
  path: string;
  grantType?: string;
  /** The token a `/revoke` named. */
  token?: string;
  /** The status the fake answered with; `null` when it dropped the connection. */
  status: number | null;
  at: number;
}

export interface Hold {
  /** Resolves when a sign-in request reached the hold. */
  reached: Promise<void>;
  /** Lets the held sign-in answer (with the switches in effect now). */
  release(): void;
}

export interface FakeGoogle {
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** The variables that point the e2e build at this fake. */
  env(): { KBOT_GOOGLE_AUTH_URL: string; KBOT_GOOGLE_API_URL: string };
  /** Changes switches; they stay until changed or `reset()`. */
  set(s: Partial<Switches>): void;
  /** Default switches, empty request log, no holds. Issued tokens stay as they are. */
  reset(): void;
  /** The next sign-in (`/o/oauth2/auth`) waits until `release()`. */
  hold(): Hold;
  requests: FakeRequest[];
  /** Requests to `path` since the last `reset()`, optionally of one grant type. */
  count(path: string, grantType?: "authorization_code" | "refresh_token"): number;
  /** Refresh tokens issued and not revoked. */
  liveRefreshTokens(): string[];
  close(): Promise<void>;
}

const DEFAULTS: Switches = {
  account: "test@example.com",
  consent: "approve",
  scope: "gmail",
  exchange: "ok",
  refresh: "ok",
  revoke: "ok",
  gmail: "ok",
  accessExpiresIn: 3599,
  refreshExpiresIn: 3599,
  rotateRefresh: false,
};

/** The Desktop clients in `e2e/fixtures/google-client*.json`: client id → secret. */
function fixtureClients(): Map<string, string> {
  const clients = new Map<string, string>();
  for (const f of readdirSync(FIXTURES).filter((n) => /^google-client.*\.json$/.test(n))) {
    const c = JSON.parse(readFileSync(join(FIXTURES, f), "utf8"));
    const o = c.installed ?? c.web;
    if (o?.client_id && o?.client_secret) clients.set(o.client_id, o.client_secret);
  }
  return clients;
}

const gmailFixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, "gmail", name), "utf8"));

const rand = (n = 24) => randomBytes(n).toString("base64url");
const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** Kbot's loopback listener: `http://127.0.0.1:<port>` (any path). The fake never redirects anywhere else. */
function isLoopbackRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port !== "";
  } catch {
    return false;
  }
}

interface Code {
  clientId: string;
  redirectUri: string;
  challenge: string;
  account: string;
}
interface Grant {
  clientId: string;
  account: string;
  scope: string;
  live: boolean;
}

/**
 * Starts the fake on `127.0.0.1` with a random port. `clients` (id → secret)
 * defaults to the Desktop and Web clients in `e2e/fixtures/`.
 */
export async function startFakeGoogle(opts: { account?: string; clients?: Record<string, string> } = {}): Promise<FakeGoogle> {
  const clients = opts.clients ? new Map(Object.entries(opts.clients)) : fixtureClients();
  const defaults = (): Switches => ({ ...DEFAULTS, ...(opts.account ? { account: opts.account } : {}) });
  let sw = defaults();
  const codes = new Map<string, Code>();
  const refreshTokens = new Map<string, Grant>();
  const accessTokens = new Map<string, Grant>();
  const holds: { reached: () => void; released: Promise<void>; release: () => void }[] = [];
  const requests: FakeRequest[] = [];

  const issue = (g: Omit<Grant, "live">, withRefresh: boolean, expiresIn: number) => {
    const access = `ya29.fake-${rand()}`;
    accessTokens.set(access, { ...g, live: true });
    const answer: Record<string, unknown> = { access_token: access, expires_in: expiresIn, scope: g.scope, token_type: "Bearer" };
    if (withRefresh) {
      const refresh = `1//fake-${rand()}`;
      refreshTokens.set(refresh, { ...g, live: true });
      answer.refresh_token = refresh;
    }
    return answer;
  };

  async function handle(req: IncomingMessage, res: ServerResponse, log: FakeRequest) {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, body: unknown) => {
      log.status = status;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    const text = (status: number, body: string) => {
      log.status = status;
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(body);
    };
    const drop = () => {
      log.status = null;
      req.socket.destroy();
    };
    const form = async () => {
      let body = "";
      for await (const chunk of req) body += chunk;
      return new URLSearchParams(body);
    };

    // ---- sign-in (consent page) ----
    if (req.method === "GET" && (u.pathname === "/o/oauth2/auth" || u.pathname === "/o/oauth2/v2/auth")) {
      const p = u.searchParams;
      const bad: string[] = [];
      if (p.get("response_type") !== "code") bad.push("response_type");
      if (!clients.has(p.get("client_id") ?? "")) bad.push("client_id");
      if (!isLoopbackRedirect(p.get("redirect_uri") ?? "")) bad.push("redirect_uri");
      if (!(p.get("scope") ?? "").split(" ").includes(GMAIL_SCOPE)) bad.push("scope");
      if (p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) bad.push("code_challenge");
      if (!p.get("state")) bad.push("state");
      if (p.get("access_type") !== "offline") bad.push("access_type");
      if (p.get("prompt") !== "consent") bad.push("prompt");
      if (bad.length) return text(400, `fake Google: bad sign-in request (${bad.join(", ")})`);
      const hold = holds.shift();
      if (hold) {
        hold.reached();
        await hold.released;
      }
      const back = new URL(p.get("redirect_uri") as string);
      if (sw.consent === "deny") {
        back.searchParams.set("error", "access_denied");
      } else {
        const code = `4/fake-${rand()}`;
        codes.set(code, {
          clientId: p.get("client_id") as string,
          redirectUri: p.get("redirect_uri") as string,
          challenge: p.get("code_challenge") as string,
          account: sw.account,
        });
        back.searchParams.set("code", code);
        back.searchParams.set("scope", GMAIL_SCOPE);
      }
      back.searchParams.set("state", p.get("state") as string);
      log.status = 302;
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }

    // ---- token: code exchange and refresh ----
    if (req.method === "POST" && u.pathname === "/token") {
      const f = await form();
      const grantType = f.get("grant_type") ?? "";
      log.grantType = grantType;
      const clientId = f.get("client_id") ?? "";
      const clientOk = clients.get(clientId) === f.get("client_secret");
      if (grantType === "authorization_code") {
        const s = sw.exchange;
        if (s === "drop") return drop();
        if (s === "invalid_client") return json(401, { error: "invalid_client", error_description: "The OAuth client was not found." });
        if (s === "invalid_grant") return json(400, { error: "invalid_grant", error_description: "Bad Request" });
        if (s.startsWith("error:")) return json(400, { error: s.slice("error:".length) });
        if (!clientOk) return json(401, { error: "invalid_client", error_description: "Unauthorized" });
        const code = codes.get(f.get("code") ?? "");
        codes.delete(f.get("code") ?? ""); // single use, even when it fails below
        const verifier = f.get("code_verifier") ?? "";
        if (!code || code.clientId !== clientId || code.redirectUri !== f.get("redirect_uri") || s256(verifier) !== code.challenge) {
          return json(400, { error: "invalid_grant", error_description: "Bad Request" });
        }
        // `openid` too, so Kbot must find gmail.readonly in a list.
        const scope = sw.scope === "gmail" ? `${GMAIL_SCOPE} openid` : "openid";
        return json(200, issue({ clientId, account: code.account, scope }, true, sw.accessExpiresIn));
      }
      if (grantType === "refresh_token") {
        if (sw.refresh === "drop") return drop();
        if (sw.refresh === "invalid_grant") return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        if (!clientOk) return json(401, { error: "invalid_client", error_description: "Unauthorized" });
        const g = refreshTokens.get(f.get("refresh_token") ?? "");
        if (!g?.live || g.clientId !== clientId) {
          return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        }
        return json(200, issue({ clientId, account: g.account, scope: g.scope }, sw.rotateRefresh, sw.refreshExpiresIn));
      }
      return json(400, { error: "unsupported_grant_type" });
    }

    // ---- revoke ----
    if (req.method === "POST" && u.pathname === "/revoke") {
      const token = (await form()).get("token") ?? u.searchParams.get("token") ?? "";
      log.token = token;
      if (sw.revoke === "drop") return drop();
      if (sw.revoke === "500") return json(500, { error: "internal_failure" });
      const g = refreshTokens.get(token) ?? accessTokens.get(token);
      if (!g) return json(400, { error: "invalid_token", error_description: "Token expired or revoked" });
      g.live = false;
      // Revoking a refresh token ends the access tokens of that sign-in too.
      if (refreshTokens.has(token)) {
        for (const a of accessTokens.values()) if (a.clientId === g.clientId && a.account === g.account) a.live = false;
      }
      return json(200, {});
    }

    // ---- Gmail API ----
    const gm = u.pathname.match(/^\/gmail\/v1\/users\/me\/(.+)$/);
    if (req.method === "GET" && gm) {
      const auth = req.headers.authorization ?? "";
      const g = accessTokens.get(auth.replace(/^Bearer /, ""));
      if (!auth.startsWith("Bearer ") || !g?.live) {
        return json(401, { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } });
      }
      if (sw.gmail === "drop") return drop();
      if (sw.gmail === "disabled") {
        return json(403, {
          error: {
            code: 403,
            message:
              "Gmail API has not been used in project 0 before or it is disabled. Enable it by visiting the Cloud Console, then retry. (accessNotConfigured)",
            status: "PERMISSION_DENIED",
            details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
          },
        });
      }
      if (sw.gmail === "429") {
        return json(429, { error: { code: 429, message: "Quota exceeded.", status: "RESOURCE_EXHAUSTED" } });
      }
      const rest = gm[1];
      const page = (items: unknown[], key: string, total: number) => {
        const max = Number(u.searchParams.get("maxResults") ?? 100) || 100;
        const from = Number(u.searchParams.get("pageToken") ?? 0) || 0;
        const out: Record<string, unknown> = { [key]: items.slice(from, from + max), resultSizeEstimate: total };
        if (from + max < items.length) out.nextPageToken = String(from + max);
        return out;
      };
      if (rest === "profile") {
        const threads = gmailFixture("threads.json").threads.length;
        const messages = gmailFixture("messages.json").messages.length;
        return json(200, { emailAddress: g.account, messagesTotal: messages, threadsTotal: threads, historyId: "1003" });
      }
      if (rest === "labels") return json(200, gmailFixture("labels.json"));
      if (rest === "threads" || rest === "messages") {
        const all = gmailFixture(`${rest}.json`)[rest];
        return json(200, page(all, rest, all.length));
      }
      const one = rest.match(/^(threads|messages)\/([\w-]+)$/);
      if (one) {
        try {
          return json(200, gmailFixture(`${one[1] === "threads" ? "thread" : "message"}-${one[2]}.json`));
        } catch {
          return json(404, { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } });
        }
      }
    }

    return text(404, "fake Google: no such endpoint");
  }

  const server = createServer((req, res) => {
    const log: FakeRequest = { method: req.method ?? "", path: new URL(req.url ?? "/", "http://x").pathname, status: null, at: Date.now() };
    requests.push(log);
    handle(req, res, log).catch((e) => {
      log.status = 500;
      if (!res.headersSent) res.writeHead(500);
      res.end(String(e));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    env: () => ({ KBOT_GOOGLE_AUTH_URL: url, KBOT_GOOGLE_API_URL: url }),
    set(s) {
      sw = { ...sw, ...s };
    },
    reset() {
      sw = defaults();
      requests.length = 0;
      for (const h of holds.splice(0)) h.release();
    },
    hold() {
      let reached!: () => void;
      let release!: () => void;
      const reachedP = new Promise<void>((r) => (reached = r));
      const released = new Promise<void>((r) => (release = r));
      holds.push({ reached, released, release });
      return { reached: reachedP, release };
    },
    requests,
    count: (path, grantType) => requests.filter((r) => r.path === path && (!grantType || r.grantType === grantType)).length,
    liveRefreshTokens: () => [...refreshTokens].filter(([, g]) => g.live).map(([t]) => t),
    async close() {
      for (const h of holds.splice(0)) h.release();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
