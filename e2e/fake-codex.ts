#!/usr/bin/env node
// Stand-in for the Codex CLI (`codex`) in e2e tests (`KBOT_CODEX_BIN`, with
// `CODEX_HOME` pointing at a test folder so the user's ~/.codex is never
// read). Prints the same shapes as `codex exec --json` (see
// src-tauri/src/codex.rs `parse_line` and its `parses_real_stream` test):
//
// - `login status`: "Logged in using ChatGPT", exit 0.
// - `exec --json … -`: reads the prompt from stdin until it closes, then
//   prints `thread.started` (the `resume <id>` id, or a new one),
//   `turn.started`, one `item.completed` `agent_message` and
//   `turn.completed`. The reply quotes the prompt's last line
//   (`Codex reply to: <line>`); with `--output-schema` it is `{}`.
// - Gmail (TASK-023): a prompt whose last line is `gmail: <query>` acts as a
//   real MCP client of Kbot's Gmail tools server, like fake-claude. The
//   server comes from `-c mcp_servers={kbot_gmail={url="…",bearer_token_env_var="…"}}`
//   (isolated) or the two dotted `-c mcp_servers.kbot_gmail.url="…"` /
//   `-c mcp_servers.kbot_gmail.bearer_token_env_var="…"` keys (own setup);
//   the bearer token is read from the environment variable it names. Other
//   keys of the server (TASK-024's `tool_timeout_sec=300`) are ignored. With a
//   server and a token it replies `Gmail answer: <subject>` (see
//   `answerFromGmail` in mcp-client.ts); otherwise `No Gmail tools.` Each
//   such run appends `{cli: "codex", query, tools, reply}` to FAKE_GMAIL_LOG
//   (JSON lines) if set, like fake-claude.
//
// Every call is appended to FAKE_CODEX_LOG (JSON lines of
// `{args, env: {KBOT_MCP_TOKEN: <value or null>}, prompt}`) if set; `prompt`
// is null for `login status`.

import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { answerFromGmail, gmailQuery } from "./mcp-client.ts";

const args = process.argv.slice(2);
const log = (prompt: string | null) => {
  if (!process.env.FAKE_CODEX_LOG) return;
  const env = { KBOT_MCP_TOKEN: process.env.KBOT_MCP_TOKEN ?? null };
  appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, env, prompt }) + "\n");
};
const out = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");

if (args[0] === "login" && args[1] === "status") {
  log(null);
  process.stdout.write("Logged in using ChatGPT\n");
  process.exit(0);
}

if (args[0] !== "exec") {
  log(null);
  process.stderr.write(`fake-codex: unsupported arguments ${args.join(" ")}\n`);
  process.exit(2);
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
log(prompt);

/** The `-c key=value` overrides, in order. */
const overrides: [string, string][] = [];
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] !== "-c") continue;
  const kv = args[i + 1];
  const eq = kv.indexOf("=");
  if (eq > 0) overrides.push([kv.slice(0, eq), kv.slice(eq + 1)]);
}
const tomlString = (v: string | undefined) => v?.match(/^"((?:[^"\\]|\\.)*)"$/)?.[1].replace(/\\(.)/g, "$1");

/** Kbot's Gmail server from the overrides: the inline table or the dotted keys. */
function kbotGmail(): { url: string; tokenEnv: string } | null {
  let url: string | undefined;
  let tokenEnv: string | undefined;
  for (const [key, value] of overrides) {
    if (key === "mcp_servers") {
      // Replaces the whole table, like Codex: only what's inside counts.
      const inner = value.match(/^\{kbot_gmail=\{(.*)\}\}$/)?.[1];
      url = inner ? tomlString(inner.match(/(?:^|,)url=("(?:[^"\\]|\\.)*")/)?.[1]) : undefined;
      tokenEnv = inner ? tomlString(inner.match(/(?:^|,)bearer_token_env_var=("(?:[^"\\]|\\.)*")/)?.[1]) : undefined;
    } else if (key === "mcp_servers.kbot_gmail.url") {
      url = tomlString(value);
    } else if (key === "mcp_servers.kbot_gmail.bearer_token_env_var") {
      tokenEnv = tomlString(value);
    }
  }
  return url && tokenEnv ? { url, tokenEnv } : null;
}

const resume = args.indexOf("resume");
const threadId = resume === -1 ? randomUUID() : args[resume + 1];
const last = prompt.trim().split("\n").at(-1) ?? "";

let reply = `Codex reply to: ${last}`;
const gmail = gmailQuery(last);
if (args.includes("--output-schema")) {
  reply = "{}";
} else if (gmail !== null) {
  const server = kbotGmail();
  const token = server ? process.env[server.tokenEnv] : undefined;
  const tools: string[] = [];
  reply = server && token ? await answerFromGmail(server.url, token, gmail, tools) : "No Gmail tools.";
  if (process.env.FAKE_GMAIL_LOG) appendFileSync(process.env.FAKE_GMAIL_LOG, JSON.stringify({ cli: "codex", query: gmail, tools, reply }) + "\n");
}

out({ type: "thread.started", thread_id: threadId });
out({ type: "turn.started" });
out({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: reply } });
out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
