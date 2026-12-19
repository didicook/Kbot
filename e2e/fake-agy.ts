#!/usr/bin/env node
// Stand-in for the Antigravity CLI (`agy`) in e2e tests (`KBOT_AGY_BIN`).
// Prints the same shapes as agy 1.5.25 (see src-tauri/src/antigravity.rs):
//
// - `usage`: the account's quotas, or "Please sign in" (exit 1) when the
//   file FAKE_AGY_STATE_FILE holds "loggedOut".
// - `models`: a few models, with effort variants like the real list. While the
//   file FAKE_AGY_MODELS_FAIL_FILE exists, the next `models` call removes it
//   and fails (exit 1, an error on stderr), so a test can fail one load.
// - `... -p=` (print mode, `--output-format stream-json --input-format
//   stream-json`): the prompt arrives on stdin as one
//   `{"event":"user","message":{"content":…}}` line.
//   - With `--json-schema`: onboarding helpers; one clarifying question, then
//     instructions built from the prompt.
//   - Otherwise a streamed reply quoting the last line of the prompt, after a
//     `run_command` tool step.
//   - `--conversation <id>` fails with "conversation not found" unless the id
//     is listed in FAKE_AGY_SESSIONS (new conversations are added to it).
//   - `--model` and `--effort` are checked like the real CLI: an id with its
//     effort built in ("…-high") or "gemini-pro-orchestrator" refuses `--effort`.
//
// Every call is appended to FAKE_AGY_LOG (JSON lines of {args, prompt, env})
// if set; `env` holds `KBOT_MCP_TOKEN` (the value or null, TASK-023).

import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const out = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const log = (prompt?: string) => {
  if (process.env.FAKE_AGY_LOG) {
    const env = { KBOT_MCP_TOKEN: process.env.KBOT_MCP_TOKEN ?? null };
    appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, prompt, env }) + "\n");
  }
};
const state = () => {
  const file = process.env.FAKE_AGY_STATE_FILE;
  return file && existsSync(file) ? readFileSync(file, "utf8").trim() : "ready";
};

if (args[0] === "usage") {
  log();
  if (state() === "loggedOut") {
    process.stderr.write("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
    process.exit(1);
  }
  process.stdout.write("Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-14T07:00:21Z\n");
  process.exit(0);
}

if (args[0] === "models") {
  log();
  const failFile = process.env.FAKE_AGY_MODELS_FAIL_FILE;
  if (failFile && existsSync(failFile)) {
    rmSync(failFile, { force: true });
    process.stderr.write("Error: couldn't fetch the model list\n");
    process.exit(1);
  }
  process.stdout.write(
    [
      "Fetching available models...",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-pro-orchestrator\tOrchestrator (Carbon)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    ].join("\n") + "\n",
  );
  process.exit(0);
}

if (args.at(-1) !== "-p=") {
  process.stderr.write(`fake-agy: unsupported arguments ${args.join(" ")}\n`);
  process.exit(2);
}

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const input = JSON.parse((await lines.next()).value as string);
if (input.event !== "user") throw new Error("expected a user message on stdin");
const prompt: string = input.message.content;
log(prompt);

const fail = (conversationId: string, error: string) => {
  out({ event: "result", result: { conversation_id: conversationId, status: "ERROR", response: "", error, num_turns: 0 } });
  process.stderr.write(`error: ${error}\n`);
  process.exit(1);
};

const model = flag("--model");
const effort = flag("--effort");
if (model && effort) {
  if (/-(low|medium|high|xhigh|max)$/.test(model)) {
    fail("", `invalid model selection (--model "${model}" --effort "${effort}"): --model ${model} conflicts with --effort=${effort}`);
  }
  if (model === "gemini-pro-orchestrator") {
    fail("", `invalid model selection (--model "${model}" --effort "${effort}"): --effort is not supported for model "${model}"`);
  }
}

const sessions = process.env.FAKE_AGY_SESSIONS;
const known = () => (sessions && existsSync(sessions) ? readFileSync(sessions, "utf8").split("\n") : []);
const resumed = flag("--conversation");
if (resumed && !known().includes(resumed)) fail(resumed, `conversation "${resumed}" not found`);
const id = resumed ?? randomUUID();
if (!resumed && sessions) appendFileSync(sessions, id + "\n");

out({ event: "init", conversation_id: id, init: { model: model ?? "gemini-4-hydrogen", cwd: process.cwd(), tools: [] } });
const step = (index: number, fields: object) =>
  out({ event: "step_update", step_update: { conversation_id: id, step_index: index, ...fields } });
step(0, { state: "DONE", step_type: "user_input" });

const schema = flag("--json-schema");
if (schema) {
  const structured = schema.includes('"questions"')
    ? { questions: ["Which topics matter most to you?"] }
    : {
        instructions: `You write a short, friendly brief. ${prompt.match(/A: (.*)/)?.[1] ?? ""}`.trim(),
        task: prompt.includes("Kind: daily job") ? "Write today's brief." : "",
      };
  const text = JSON.stringify(structured);
  step(1, { state: "DONE", step_type: "agent_response", text_delta: text + "\n" });
  out({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: text + "\n", structured_output: structured } });
  process.exit(0);
}

const last = prompt.trim().split("\n").at(-1) ?? "";
step(1, { state: "DONE", step_type: "agent_response" });
const tool = { name: "run_command", parameters: { CommandLine: "echo hi" } };
step(2, { state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: tool });
step(2, { state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { ...tool, output: "hi" } });
const reply = `Agy reply to: ${last}`;
for (const part of reply.match(/.{1,8}/g) ?? []) {
  step(3, { state: "ACTIVE", step_type: "agent_response", text_delta: part });
  await new Promise((r) => setTimeout(r, 20));
}
step(3, { state: "DONE", step_type: "agent_response", text_delta: "\n" });
out({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: reply + "\n", num_turns: 1 } });
