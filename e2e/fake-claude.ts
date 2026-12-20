#!/usr/bin/env node
// Stand-in for the `claude` CLI in e2e tests (`KBOT_CLAUDE_BIN`). Prints the
// same shapes as Claude Code 2.1.310 (see src-tauri/src/fixtures/):
//
// - `auth status --json`: signed in with a subscription, or signed out when
//   FAKE_CLAUDE_STATE=loggedOut.
// - `purge --yes <path>`: does nothing and succeeds.
// - `-p ... --json-schema <schema>`: onboarding helpers; one clarifying
//   question, then instructions built from the prompt. A `/setup` change
//   "rename yourself to <name>" renames the bot; "turn off/on ... web" and
//   "turn off/on ... MCP/tools" flip `webAccess` / `extendedTools`; any other
//   appends the request to the instructions and takes any "HH:MM" as the time.
// - `-p ... --json-schema` with the memory summarizer's system prompt
//   ("You keep the long-term memory of a bot in Kbot.", TASK-005): reads
//   FAKE_CLAUDE_MEMORY (a JSON file, read on every call; missing = defaults)
//   `{ "mode": "ok" | "fail" | "invalid", "delayMs": 0, "holdFile": "", "ops": {...} }`.
//   `ok` returns `ops` as they are, or without them the summary
//   "Fake summary of {n} messages. Last: {last user text}" and one fact
//   "Talked about: {last user text}" (importance 2). `fail` returns an error
//   result "Fake summarizer failed"; `invalid` a reply missing three keys.
//   `delayMs` waits before answering. `holdFile` (a path) waits until that
//   file exists, so a test decides when the summarizer answers instead of
//   racing a fixed delay.
// - `-p ...`: a streamed reply quoting the last line of the prompt. A prompt
//   ending in "ask me" first asks "Coffee or tea?" with AskUserQuestion; one
//   ending in "needs approval" first asks to run a Bash command. Both wait for
//   the answer on stdin, like `--permission-prompt-tool stdio`.
//
// - Chat replies (`-p` without `--json-schema`) report usage from
//   FAKE_CLAUDE_USAGE_FILE (a JSON file, read on every call; missing or `{}` =
//   no usage anywhere, TASK-007). `{ "total": x }` emits a first `assistant`
//   event with usage 1/1/1, then the reply's `assistant` event with
//   input 1,000 + cache read x − 1,500 + cache creation 500 (sum x), and a
//   `result.usage` that sums to x + 50,000; Kbot must read only the last
//   `assistant` usage. `{ "assistants": [usage, ...], "result": usage }` emits
//   those usages as they are (the last one on the reply's event).
//
// - FAKE_CLAUDE_FAIL_START_FILE (a path, TASK-012): while that file exists,
//   the next chat run (`-p` without `--json-schema`) deletes it, logs its
//   prompt as usual, writes "fake-claude: failed to start" to stderr and exits
//   1 without the `system/init` event: a CLI that fails before the session
//   starts. A file, not a flag, so a test can arm one run mid-test.
//
// - FAKE_CLAUDE_NO_RESULT_FILE (a path, TASK-021 review r1): while that file
//   exists, the next chat run deletes it and exits 0 without a `result` line.
//   File text "empty": right after the `system/init` event (no output);
//   anything else: after streaming the reply and its `assistant` event
//   (output cut before the result). A CLI that ends without finishing its turn.
//
// - FAKE_CLAUDE_TEAM (a path to a JSON file, read on every call; missing =
//   stock answers, TASK-016) drives a team lead's structured calls, told
//   apart by their `--json-schema`: **plan** (has "tasks"), **review** (has
//   "verdict") and **reply** (`"required":["reply"]`).
//   `{ "tasks": [...], "fail": "plan" | "reply", "hold": "plan" | "reply", "holdFile": "" }`.
//   With the file present a plan call answers `{"reply":"On it.","tasks":…}`
//   (`tasks` or none), a review call accepts, and a reply call answers
//   "Fake team reply.". `fail` makes that call write
//   "fake-claude: bad MCP config" to stderr and exit 1 with no result (a lead
//   whose own setup breaks the CLI). `hold` makes that call wait until
//   `holdFile` exists (or its folder is gone), so a test can press Stop while
//   it is in flight.
//
// - Gmail (TASK-023): a chat run whose prompt's last line is `gmail: <query>`
//   acts as a real MCP client of Kbot's Gmail tools server. With
//   `--mcp-config`, it takes `mcpServers.kbot_gmail` (`url`,
//   `headers.Authorization`) from that JSON, then `initialize`,
//   `notifications/initialized`, `tools/list`, `gmail_search_threads {query}`
//   and `gmail_get_thread` on the first thread (`answerFromGmail` in
//   mcp-client.ts), and replies `Gmail answer: <subject of that thread>`
//   (`Gmail error: <text>` on a tool error). Without `--mcp-config` (or
//   without `kbot_gmail` in it) it replies `No Gmail tools.` Each such run
//   appends `{cli: "claude", query, tools, reply}` to FAKE_GMAIL_LOG (JSON
//   lines; `tools` = the MCP calls made, in order) if set.
//
// The prompt arrives on stdin as a stream-json user message
// (`--input-format stream-json`).
//
// Every call's arguments are appended to FAKE_CLAUDE_LOG (JSON lines) if set.
// Every call's `KBOT_MCP_TOKEN` (the value, or null when unset) is appended to
// FAKE_CLAUDE_ENV_LOG (JSON lines of {args, KBOT_MCP_TOKEN}) if set (TASK-023).
// Every `-p` call's arguments and prompt are appended to FAKE_CLAUDE_PROMPTS
// (JSON lines of {args, prompt}) if set.

import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { answerFromGmail, gmailQuery } from "./mcp-client.ts";

const args = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(args) + "\n");
if (process.env.FAKE_CLAUDE_ENV_LOG) {
  appendFileSync(process.env.FAKE_CLAUDE_ENV_LOG, JSON.stringify({ args, KBOT_MCP_TOKEN: process.env.KBOT_MCP_TOKEN ?? null }) + "\n");
}

const out = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

if (args[0] === "auth" && args[1] === "status") {
  if (process.env.FAKE_CLAUDE_STATE === "loggedOut") {
    out({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" });
    process.exit(1);
  }
  out({
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    email: "e2e@example.com",
    orgName: "E2E",
    subscriptionType: "max",
  });
  process.exit(0);
}

if (args[0] === "purge") process.exit(0);

if (args[0] !== "-p") {
  process.stderr.write(`fake-claude: unsupported arguments ${args.join(" ")}\n`);
  process.exit(2);
}

// Stdin stays open for permission answers, so read it line by line.
const stdin = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const readLine = async () => JSON.parse((await stdin.next()).value as string);
const prompt: string = (await readLine()).message.content;
if (process.env.FAKE_CLAUDE_PROMPTS) appendFileSync(process.env.FAKE_CLAUDE_PROMPTS, JSON.stringify({ args, prompt }) + "\n");
// One chat run that fails before it starts (TASK-012): the marker file is
// deleted, so only the next chat run fails. No init event, exit code 1.
const failStart = process.env.FAKE_CLAUDE_FAIL_START_FILE;
if (failStart && !flag("--json-schema") && existsSync(failStart)) {
  rmSync(failStart, { force: true });
  process.stderr.write("fake-claude: failed to start\n");
  process.exit(1);
}
// A team lead's plan / review / reply call (TASK-016).
const teamFile = process.env.FAKE_CLAUDE_TEAM;
const leadSchema = flag("--json-schema") ?? "";
const leadCall = leadSchema.includes('"tasks"')
  ? "plan"
  : leadSchema.includes('"verdict"')
    ? "review"
    : leadSchema.replace(/\s/g, "").includes('"required":["reply"]')
      ? "reply"
      : undefined;
if (teamFile && leadCall && existsSync(teamFile)) {
  const team: { tasks?: object[]; fail?: string; hold?: string; holdFile?: string } = JSON.parse(readFileSync(teamFile, "utf8"));
  if (team.hold === leadCall && team.holdFile) {
    while (!existsSync(team.holdFile) && existsSync(dirname(team.holdFile))) await new Promise((r) => setTimeout(r, 50));
  }
  if (team.fail === leadCall) {
    process.stderr.write("fake-claude: bad MCP config\n");
    process.exit(1);
  }
  const id = flag("--session-id") ?? randomUUID();
  out({ type: "system", subtype: "init", session_id: id, apiKeySource: "none", tools: [], model: "fake" });
  const structured =
    leadCall === "plan"
      ? { reply: "On it.", tasks: team.tasks ?? [] }
      : leadCall === "review"
        ? { verdict: "accept", notes: "", summary: "Looks good" }
        : { reply: "Fake team reply." };
  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(structured), structured_output: structured });
  process.exit(0);
}
const sessionId = flag("--session-id") ?? flag("--resume") ?? randomUUID();
out({ type: "system", subtype: "init", session_id: sessionId, apiKeySource: "none", tools: [], model: "fake" });

// The memory summarizer (TASK-005), told apart by its system prompt's first line.
if (flag("--system-prompt")?.startsWith("You keep the long-term memory of a bot in Kbot.")) {
  const file = process.env.FAKE_CLAUDE_MEMORY;
  const conf: { mode?: "ok" | "fail" | "invalid"; delayMs?: number; holdFile?: string; ops?: object } =
    file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (conf.delayMs) await new Promise((r) => setTimeout(r, conf.delayMs));
  // Also stops holding once the test's data folder is gone, so a failed test leaves no process behind.
  while (conf.holdFile && !existsSync(conf.holdFile) && existsSync(dirname(conf.holdFile))) await new Promise((r) => setTimeout(r, 50));
  if (conf.mode === "fail") {
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "Fake summarizer failed", session_id: sessionId });
    process.exit(0);
  }
  const body = prompt.split("New messages since the last update (oldest first):\n\n")[1] ?? "";
  const starts = /(?:^|\n\n)(User|Bot(?: \(scheduled job\))?): /g;
  const blocks = [...body.matchAll(starts)];
  const lastUser = blocks.filter((m) => m[1] === "User").at(-1);
  const lastUserText = lastUser
    ? body.slice(lastUser.index + lastUser[0].length).split(/\n\n(?:User|Bot(?: \(scheduled job\))?): /)[0]
    : "";
  const structured =
    conf.mode === "invalid"
      ? { summary: "x" }
      : (conf.ops ?? {
          summary: `Fake summary of ${blocks.length} messages. Last: ${lastUserText}`.slice(0, 2400),
          add: [{ kind: "fact", text: `Talked about: ${lastUserText}`.slice(0, 300), importance: 2 }],
          update: [],
          remove: [],
        });
  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(structured), structured_output: structured });
  process.exit(0);
}

const schema = flag("--json-schema");
if (schema) {
  const edit = prompt.match(/Current setup:\n([\s\S]*?)\n\nThe user's change request:\n([\s\S]*)/);
  const structured = edit
    ? (() => {
        const current = JSON.parse(edit[1]);
        const request = edit[2].trim();
        const name = request.match(/^rename yourself to (.+)$/i)?.[1];
        if (name) return { ...current, name, note: `I'm ${name} now.` };
        const turn = request.match(/\bturn (off|on)\b/i)?.[1].toLowerCase();
        const web = !!turn && /\bturn (?:off|on)\b.*\bweb\b/i.test(request);
        const tools = !!turn && /\bturn (?:off|on)\b.*\b(?:mcp|tools)\b/i.test(request);
        if (web || tools) {
          return {
            ...current,
            ...(web ? { webAccess: turn === "on" } : {}),
            ...(tools ? { extendedTools: turn === "on" } : {}),
            note: "Updated as you asked.",
          };
        }
        return {
          ...current,
          instructions: `${current.instructions} ${request}`,
          time: request.match(/\b\d{1,2}:\d{2}\b/)?.[0] ?? current.time,
          note: "Updated as you asked.",
        };
      })()
    : schema.includes('"questions"')
      ? { questions: ["Which topics matter most to you?"] }
      : {
          instructions: `You write a short, friendly brief. ${prompt.match(/A: (.*)/)?.[1] ?? ""}`.trim(),
          task: prompt.includes("Kind: daily job")
            ? "Write today's brief."
            : prompt.includes("Kind: scheduled job")
              ? "Check for new posts."
              : prompt.includes("Kind: scheduled task")
                ? "Do the task."
                : "",
        };
  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(structured), structured_output: structured });
  process.exit(0);
}

const last = prompt.trim().split("\n").at(-1) ?? "";
// A chat run that ends without a result (TASK-021 review r1).
const noResultFile = process.env.FAKE_CLAUDE_NO_RESULT_FILE;
const noResult = noResultFile && existsSync(noResultFile) ? readFileSync(noResultFile, "utf8").trim() || "cut" : undefined;
if (noResultFile && noResult) rmSync(noResultFile, { force: true });
if (noResult === "empty") process.exit(0);

/** Asks like `--permission-prompt-tool stdio` and waits for Kbot's answer. */
async function ask(tool: string, input: object) {
  const id = randomUUID();
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: tool, input }] }, session_id: sessionId });
  out({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, input } });
  const answer = await readLine();
  if (answer.type !== "control_response" || answer.response.request_id !== id) throw new Error("unexpected stdin line");
  return answer.response.response as { behavior: "allow" | "deny"; updatedInput?: { answers?: Record<string, string> } };
}

let reply = `Fake reply to: ${last}`;
const gmail = gmailQuery(last);
if (gmail !== null) {
  // TASK-023: Kbot's Gmail server, if this run was given one.
  const config = flag("--mcp-config");
  const server: { url?: string; headers?: { Authorization?: string } } | undefined = config
    ? JSON.parse(config).mcpServers?.kbot_gmail
    : undefined;
  const tools: string[] = [];
  reply = server?.url
    ? await answerFromGmail(server.url, (server.headers?.Authorization ?? "").replace(/^Bearer /, ""), gmail, tools)
    : "No Gmail tools.";
  if (process.env.FAKE_GMAIL_LOG) appendFileSync(process.env.FAKE_GMAIL_LOG, JSON.stringify({ cli: "claude", query: gmail, tools, reply }) + "\n");
} else if (/ask me$/i.test(last)) {
  const question = "Coffee or tea?";
  const answer = await ask("AskUserQuestion", {
    questions: [
      {
        question,
        header: "Drink",
        options: [
          { label: "Coffee", description: "Strong and hot" },
          { label: "Tea", description: "Green, no sugar" },
        ],
        multiSelect: false,
      },
    ],
  });
  reply = answer.behavior === "allow" ? `You picked ${answer.updatedInput?.answers?.[question]}.` : "You skipped it.";
} else if (/needs approval$/i.test(last)) {
  const answer = await ask("Bash", { command: "rm -rf build", description: "Delete the build folder" });
  reply = answer.behavior === "allow" ? "Approved, build folder deleted." : "Denied, I left it alone.";
}
type Usage = { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
const usageFile = process.env.FAKE_CLAUDE_USAGE_FILE;
const usageConf: { total?: number; assistants?: Usage[]; result?: Usage } =
  usageFile && existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, "utf8")) : {};
const usages: Usage[] =
  usageConf.total !== undefined
    ? [
        { input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 },
        { input_tokens: 1000, cache_read_input_tokens: usageConf.total - 1500, cache_creation_input_tokens: 500 },
      ]
    : (usageConf.assistants ?? []);
const resultUsage: Usage | undefined =
  usageConf.total !== undefined
    ? { input_tokens: 1000, cache_read_input_tokens: usageConf.total + 48500, cache_creation_input_tokens: 500 }
    : usageConf.result;
// Earlier calls of the turn: usage only, no content.
for (const usage of usages.slice(0, -1)) out({ type: "assistant", message: { content: [], usage }, session_id: sessionId });
const lastUsage = usages.at(-1);
const stream = (event: object) => out({ type: "stream_event", event, session_id: sessionId });
stream({ type: "message_start", message: { content: [] } });
stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
for (const part of reply.match(/.{1,8}/g) ?? []) {
  stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
  await new Promise((r) => setTimeout(r, 20));
}
out({
  type: "assistant",
  message: { content: [{ type: "text", text: reply }], ...(lastUsage ? { usage: lastUsage } : {}) },
  session_id: sessionId,
});
stream({ type: "content_block_stop", index: 0 });
out({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
if (noResult) process.exit(0);
out({
  type: "result",
  subtype: "success",
  is_error: false,
  result: reply,
  session_id: sessionId,
  ...(resultUsage ? { usage: resultUsage } : {}),
});
