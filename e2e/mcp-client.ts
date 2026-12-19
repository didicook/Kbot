// A minimal MCP client for Kbot's Gmail tools server (TASK-022), standing in
// for the CLI of a running bot. Plain `fetch`, no dependency.
//
//   const url = await invoke("e2e_mcp_url");                       // http://127.0.0.1:<port>/mcp
//   const { secret } = await invoke("e2e_mcp_start_run", { botId, kind: "chat" });
//   const mcp = await McpClient.connect(url, secret);              // initialize + notifications/initialized
//   const r = await mcp.callTool("gmail_search_threads", { query: "" });   // { isError, text }
//   await invoke("e2e_mcp_end_run", { secret });
//
// The server is stateless with JSON answers (plan G5); an answer that comes as
// `text/event-stream` is read from its `data:` line. `post` sends one raw
// request and returns the HTTP status and body, for the 401/403/404 checks.

/** The protocol version the client offers; the server's answer is sent back as `MCP-Protocol-Version`. */
export const PROTOCOL_VERSION = "2025-11-25";

export interface RawAnswer {
  status: number;
  contentType: string;
  body: string;
  /** The JSON-RPC message in the body, if any. */
  json: JsonRpc | null;
}

export interface JsonRpc {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

export interface ToolResult {
  isError: boolean;
  /** The text of every text block, joined (Kbot answers with one). */
  text: string;
  content: { type: string; text?: string }[];
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean; [k: string]: unknown };
}

/** Takes the JSON-RPC message from a JSON body or from the last `data:` line of an event stream. */
function parseBody(contentType: string, body: string): JsonRpc | null {
  try {
    if (contentType.includes("text/event-stream")) {
      const data = body
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      return data.length ? (JSON.parse(data[data.length - 1]) as JsonRpc) : null;
    }
    return body ? (JSON.parse(body) as JsonRpc) : null;
  } catch {
    return null;
  }
}

/**
 * One raw POST to `url`. `secret: null` sends no `Authorization` header;
 * `headers` adds or overrides headers (e.g. `Origin`).
 */
export async function post(
  url: string,
  secret: string | null,
  message: unknown,
  headers: Record<string, string> = {},
  timeoutMs = 30_000,
): Promise<RawAnswer> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(secret === null ? {} : { Authorization: `Bearer ${secret}` }),
    ...headers,
  };
  const res = await fetch(url, { method: "POST", headers: h, body: JSON.stringify(message), signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  return { status: res.status, contentType, body, json: parseBody(contentType, body) };
}

/** How long `callTool` waits for an answer (Node's own fetch default). */
export const CALL_TIMEOUT_MS = 300_000;

let nextId = 1;
/** A `tools/call` JSON-RPC request. */
export const toolCall = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: nextId++,
  method: "tools/call",
  params: { name, arguments: args },
});

export class McpClient {
  /** The `initialize` result (serverInfo, instructions, capabilities, protocolVersion). */
  initResult: Record<string, unknown> = {};
  protocolVersion = PROTOCOL_VERSION;

  readonly url: string;
  readonly secret: string;

  constructor(url: string, secret: string) {
    this.url = url;
    this.secret = secret;
  }

  /** `initialize` + `notifications/initialized`; throws if either fails. */
  static async connect(url: string, secret: string): Promise<McpClient> {
    const c = new McpClient(url, secret);
    await c.initialize();
    return c;
  }

  async initialize() {
    const init = await post(this.url, this.secret, {
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "kbot-e2e", version: "0" } },
    });
    if (init.status !== 200 || !init.json?.result) throw new Error(`initialize failed: HTTP ${init.status} ${init.body.slice(0, 300)}`);
    this.initResult = init.json.result;
    this.protocolVersion = String(init.json.result.protocolVersion ?? PROTOCOL_VERSION);
    const note = await this.raw({ jsonrpc: "2.0", method: "notifications/initialized" });
    if (note.status >= 300) throw new Error(`notifications/initialized failed: HTTP ${note.status} ${note.body.slice(0, 300)}`);
  }

  /** Sends a JSON-RPC message with this client's secret and protocol version. */
  raw(message: unknown, headers: Record<string, string> = {}, timeoutMs?: number): Promise<RawAnswer> {
    return post(this.url, this.secret, message, { "MCP-Protocol-Version": this.protocolVersion, ...headers }, timeoutMs);
  }

  async listTools(): Promise<Tool[]> {
    const a = await this.raw({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} });
    if (a.status !== 200 || !a.json?.result) throw new Error(`tools/list failed: HTTP ${a.status} ${a.body.slice(0, 300)}`);
    return a.json.result.tools as Tool[];
  }

  /**
   * `tools/call`; throws on an HTTP or JSON-RPC error (a tool error comes back as `isError: true`).
   * Waits up to 5 minutes, like a CLI's HTTP client: a tool set to Needs approval (TASK-024) holds
   * the call until the user answers the card or Kbot stops waiting (4 minutes).
   */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const a = await this.raw(toolCall(name, args), {}, CALL_TIMEOUT_MS);
    if (a.status !== 200 || !a.json) throw new Error(`tools/call ${name} failed: HTTP ${a.status} ${a.body.slice(0, 300)}`);
    if (a.json.error) throw new Error(`tools/call ${name}: JSON-RPC error ${a.json.error.code} ${a.json.error.message}`);
    const r = a.json.result as { isError?: boolean; content?: { type: string; text?: string }[] };
    const content = r.content ?? [];
    return {
      isError: r.isError === true,
      text: content
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join(""),
      content,
    };
  }
}

const unescapeAttr = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * What the fake CLIs (`fake-claude.ts`, `fake-codex.ts`) do with a
 * `gmail: <query>` prompt when they were given Kbot's Gmail server
 * (TASK-023): `initialize`, `notifications/initialized`, `tools/list`,
 * `gmail_search_threads {query}`, then `gmail_get_thread` on the first
 * `<thread id="…">`, and answer `Gmail answer: <subject of that thread>`.
 * A tool error (or an HTTP / protocol failure) answers `Gmail error: <text>`;
 * no thread answers `Gmail answer: no threads`. `tools` gets one entry per
 * call made (for the fakes' logs).
 */
export async function answerFromGmail(url: string, secret: string, query: string, tools: string[] = []): Promise<string> {
  try {
    const mcp = await McpClient.connect(url, secret);
    tools.push("tools/list");
    const names = (await mcp.listTools()).map((t) => t.name);
    if (!names.includes("gmail_search_threads")) return `Gmail error: no gmail_search_threads in ${names.join(", ")}`;
    tools.push("gmail_search_threads");
    const found = await mcp.callTool("gmail_search_threads", { query });
    if (found.isError) return `Gmail error: ${found.text}`;
    const id = found.text.match(/<thread id="([^"]+)"/)?.[1];
    if (!id) return "Gmail answer: no threads";
    tools.push("gmail_get_thread");
    const thread = await mcp.callTool("gmail_get_thread", { thread_id: id });
    if (thread.isError) return `Gmail error: ${thread.text}`;
    const subject = thread.text.match(/<email [^>]*\bsubject="([^"]*)"/)?.[1];
    return `Gmail answer: ${subject === undefined ? "(no subject)" : unescapeAttr(subject)}`;
  } catch (e) {
    return `Gmail error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** The query of a `gmail: <query>` prompt line, or `null` for any other line. */
export const gmailQuery = (line: string): string | null => line.match(/^gmail:\s*(.*)$/i)?.[1].trim() ?? null;
