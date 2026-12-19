// Browser-only stand-in for the Rust backend (see api.ts). Mirrors the
// behaviour of src-tauri/src/{store,commands,agent,setup}.rs closely enough
// for UI work. `?claude=loggedOut` (or notInstalled / notSubscription) shows
// the Connect Claude screen, `?codex=loggedOut` (or notInstalled) the Connect
// Codex one once Codex is picked in Settings, `?antigravity=loggedOut` (or
// notInstalled) the Connect Antigravity one once Antigravity is picked.
// `?saveConfig=fail` makes saving a bot fail when only its AI agent, model or
// effort change (the chat box's AI chip, Edit > AI Provider); other saves work.
// `?saveConfig=slow` makes those AI-only saves take about 1.5 s instead, so a
// queued chip save can be held open on purpose (e.g. switch bots mid-save).
// `?models=fail` makes the first Codex and the first Antigravity model list
// load fail ("Couldn't load models"); "Try again" then loads it.
// Memory (TASK-003) lives in `memories`, with undo snapshots (cap 10, cleared
// by Forget everything) like `store.rs`. The UI is Edit › Memory, `/remember`
// and `/memory` (TASK-006). A background change can be simulated from DevTools
// (`const { backend } = await import('/src/lib/api.ts')`, then e.g.
// `backend.setMemorySummary(id, "…")`), which emits `kbot://memory`.
// `?seed=memory` starts with one ready bot "Memo" holding a summary and 5
// facts (without it the mock starts empty). The mock never compacts chats
// into memory (TASK-005): `flushMemory` resolves without changing anything,
// except `?flush=fail` (rejects "Couldn't update memory: Fake summarizer
// failed"; after 3 in a row `botMemory().error` is set until a success),
// `?flush=timeout` (rejects with the 60-second reason at once) and
// `?flush=slow` (resolves after 3 s). `?forget=fail` makes `forgetMemory`
// reject "Fake forget failed" (Clear History's "Chat cleared, but couldn't
// forget memory" path). `?memwrite=slow` (TASK-011) makes every Memory-tab
// write (add, update, delete, summary, undo; `/remember` too) wait 1 s before
// it is checked and applied, like a slow IPC call, so the "own write still in
// flight" window can be hit by hand. `updateMemoryItem` and `deleteMemoryItem`
// return the whole memory after the write, like `set_memory_summary`.
// Long conversations (TASK-007): the mock keeps a per-bot session size that
// grows by ceil(chars / 3) of each exchange; `?context=N` makes every reply
// set it to N instead. A bot with memory on whose size is at or over Settings ›
// AI Providers › "Refresh long conversations" first saves memory (the same
// `?flush=` modes: fail / timeout skip the refresh silently, slow delays it
// 3 s), then posts "Long conversation: started fresh and kept what {bot}
// remembers." before the reply of the next message or Run now. There are no
// CLI sessions or prompts here (`<recent_conversation>` is desktop-only).
// Connectors (TASK-018): one in-memory Gmail connector, starting with none
// imported. `importGoogleClient` checks the text like Rust (same messages,
// `src/lib/connectors.ts`); `connectGmail` waits 1.5 s, then connects as
// test@example.com (Cancel or a second Connect during the wait rejects it
// "Connection cancelled"). `?connect=denied|noscope|mismatch|invalid_client|timeout`
// makes it reject after the wait with E8 / E9 / E7 / E10 / E6 instead;
// `?connect=slow` waits 60 s, so Cancel can be hit by hand. `?keychain=fail`
// makes import and connect reject "Couldn't save to the keychain: Fake
// keychain error". Start states (TASK-019): `?gmail=none` (default; any
// other value too), `?gmail=client` (client my-kbot-123), `?gmail=connected`
// (test@example.com, client my-kbot-123), `?gmail=reconnect` (same, sign-in
// expired); they combine with `?connect=` and `?keychain=`.
// `importGoogleClientFile` (Import client JSON… / Change…) uses the browser's
// own file picker, then imports the text like `importGoogleClient`; closing
// the picker resolves `null`. `openConnectorHelp` opens the README address in
// a new browser tab (`search`: Google's Gmail search help, TASK-021).
// Emails in scheduled jobs (TASK-021): the Settings panel's Emails part follows
// the mock connector (`?gmail=connected` shows the switch for a job without
// emails). Saving a job with an empty custom search fails like Rust. Run now on
// a job with emails, Gmail connected: "Daily job · Run now · 3 emails", then
// the reply "Here's today's result for: <task> (Browser mock, 3 emails)";
// `?jobEmails=<n>` sets the count (default 3), `?jobEmails=0` posts only "No
// emails matched, so the job didn't run.". Gmail not connected (any other
// `?gmail=`): only "Couldn't read Gmail: connect it again in Kbot Settings ›
// Connectors.". The mock has no prompts, so the emails block is desktop-only.
// Gmail per bot (TASK-023): the switch saves `connectors.gmail` like any
// config field. The mock has no Gmail tools server, so a bot with Gmail on and
// Gmail connected just replies as before; with Gmail not connected (`?gmail=`
// none, client or reconnect) its next message or Run now first posts
// "Gmail is off: connect it again in Kbot Settings › Connectors." once, like
// `agent::GmailNotices` (again after Gmail worked or the switch changed).
// Gmail permissions (TASK-024): the Permissions tab reads and saves an
// in-memory map like `connectors.permissions` (every tool Always allow
// until changed). `setGmailPermission` rejects "Import your Google client
// first." with no client and "Unknown Gmail tool: {tool}" for a tool that
// isn't a row. The map survives import, disconnect and reconnect; Remove
// resets it, like deleting the row. The mock has no Gmail tools server, so
// it never shows a Gmail approval card.

import type { Backend } from "./api";
import {
  blockChars,
  cleanFact,
  cleanSummary,
  memoryOff,
  NOTHING_TO_UNDO,
  PIN_LIMIT,
  remembered,
  ROTATE_CHOICES,
  ROTATE_INVALID,
  rotated,
  sortItems,
  tooMany,
  unknownItem,
  UPDATE_FAILED_PREFIX,
} from "./memory";
import {
  ACCESS_DENIED,
  CANCELLED,
  EMPTY_SEARCH,
  GMAIL_SCOPE,
  INVALID_CLIENT,
  JOB_NOT_CONNECTED,
  keychainSave,
  NO_CLIENT,
  NO_GMAIL_SCOPE,
  NO_EMAILS_MATCHED,
  parseGoogleClient,
  MAX_CLIENT_FILE,
  NOT_A_CLIENT,
  STATE_MISMATCH,
  TIMED_OUT,
} from "./connectors";
import { HELP_URLS, isHelpTopic, UNKNOWN_HELP_TOPIC } from "./connectorsView";
import { isGmailTool, unknownTool, withDefaults } from "./gmailPermissions";
import {
  type AgentConfig,
  type AgentFile,
  type AntigravityModels,
  type AntigravityStatus,
  type AppSettings,
  type Bot,
  type BotImage,
  BOT_IMAGES,
  type ClaudeStatus,
  type CodexModels,
  type CodexStatus,
  type Connector,
  type ConnectResult,
  type ToolPermission,
  dateSchedule,
  exportFileName,
  type Imported,
  KBOT_FORMAT,
  KBOT_VERSION,
  type KbotFile,
  DEFAULT_APP_SETTINGS,
  DEFAULT_SCHEDULE,
  EMPTY_CONFIG,
  INTERVAL_SCHEDULE,
  MAX_EVERY,
  MAX_NAME,
  MAX_TAG_NAME,
  MAX_TEAM_NAME,
  MIN_EVERY,
  type Message,
  type MessageBody,
  type MessageEvent,
  type Memory,
  type MemoryEvent,
  type MemoryItem,
  type MemoryKind,
  MEMORY_CHANGED,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  memoryTokens,
  type PermissionAnswer,
  type PlanCard,
  type PlanEdit,
  type PlanTask,
  type RunEvent,
  type Tag,
  TAG_COLORS,
  type TaskAction,
  type TaskStatus,
  type Team,
  type TeamActivity,
  type TeamFile,
} from "./types";

type Step = "kind" | "description" | "schedule" | "web" | "workspace" | "clarify" | "review" | "edit";

const CHAT = "Chat with me";
const DAILY = "Run a daily job";
const INTERVAL = "Run on an interval";
const ON_DATE = "Schedule a task";

/** `agent::describe_every`. */
const describeEvery = (n: number) => (n === 60 ? "1 hour" : n % 60 === 0 ? `${n / 60} hours` : `${n} min`);

/** `Schedule::validate`. */
function validateSchedule(s: { time: string; days: unknown[]; everyMinutes: number | null; date: string | null; monthly: boolean }) {
  if (s.everyMinutes !== null && !(Number.isInteger(s.everyMinutes) && s.everyMinutes >= MIN_EVERY && s.everyMinutes <= MAX_EVERY)) {
    throw new Error(`Pick an interval from ${MIN_EVERY} minutes to 24 hours`);
  }
  if (s.everyMinutes === null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) throw new Error(`${s.time} is not a valid time`);
  if (s.date !== null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) throw new Error(`${s.date} is not a valid date`);
  } else if (s.days.length === 0) throw new Error("Pick at least one day");
}

/** `scheduler::check_date`: a one-time task set in the past would never run. */
function checkDate(s: { time: string; date: string | null; monthly: boolean }) {
  if (s.date !== null && !s.monthly && new Date(`${s.date}T${s.time}`).getTime() <= Date.now()) {
    throw new Error("Pick a date and time in the future");
  }
}
const BUSY = "Wait for the current reply to finish, or stop it.";
const SETUP_COMMAND = "/setup";

const bots: Bot[] = [];
const conversations = new Map<string, Message[]>();
const steps = new Map<string, Step>();
const running = new Map<string, () => void>();
const botListeners = new Set<(bots: Bot[]) => void>();
const messageListeners = new Set<(e: MessageEvent) => void>();
const runListeners = new Set<(e: RunEvent) => void>();
const clearedListeners = new Set<(botId: string) => void>();
const settingsListeners = new Set<(settings: AppSettings) => void>();
const tags: Tag[] = [];
const tagListeners = new Set<(tags: Tag[]) => void>();
let appSettings: AppSettings = { ...DEFAULT_APP_SETTINGS };
let sidebarTag: string | null = null;
let viewing: string | null = null;

const wanted = new URLSearchParams(location.search).get("claude");
let claude: ClaudeStatus =
  wanted === "notInstalled" || wanted === "loggedOut"
    ? { state: wanted }
    : wanted === "notSubscription"
      ? { state: "notSubscription", authMethod: "api_key" }
      : { state: "ready", subscription: "max", email: "you@example.com" };

const wantedCodex = new URLSearchParams(location.search).get("codex");
const codexReady: CodexStatus = { state: "ready", account: "oMLX" };
let codex: CodexStatus = wantedCodex === "notInstalled" || wantedCodex === "loggedOut" ? { state: wantedCodex } : codexReady;
const CODEX_MODELS: CodexModels = {
  configured: "Qwen3.8-27B-MLX-4bit",
  models: [
    { id: "gpt-5.2-codex", description: "Tuned for agentic work and tool use" },
    { id: "gpt-5.2", description: "General reasoning, research and writing" },
    { id: "gpt-5.1-codex-max", description: "Long, multi-step tasks. Slower" },
    { id: "gpt-5.1-codex-mini", description: "Faster and cheaper, for light tasks" },
  ],
};

const wantedAgy = new URLSearchParams(location.search).get("antigravity");
let antigravity: AntigravityStatus =
  wantedAgy === "notInstalled" || wantedAgy === "loggedOut" ? { state: wantedAgy } : { state: "ready" };
const ANTIGRAVITY_MODELS: AntigravityModels = {
  configured: "Gemini 4 Hydrogen (High)",
  models: [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  ],
};

const query = new URLSearchParams(location.search);
/** `?jobEmails=<n>` (TASK-021): emails a Run now with a feed gets; default 3. */
const mockJobEmails = () => {
  const n = Number(query.get("jobEmails") ?? 3);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 3;
};
const failAiSaves = query.get("saveConfig") === "fail";
const slowAiSaves = query.get("saveConfig") === "slow";
/** `?memwrite=slow` (TASK-011): Memory-tab writes wait 1 s, then check and apply. */
const slowMemoryWrites = query.get("memwrite") === "slow";
const memoryWriteDelay = () => (slowMemoryWrites ? new Promise((r) => setTimeout(r, 1000)) : Promise.resolve());
/** `?models=fail`: model lists whose first load is still to fail. */
const failModels = new Set(query.get("models") === "fail" ? ["codex", "antigravity"] : []);
const failFirstModels = (provider: string) => {
  if (failModels.delete(provider)) throw new Error("models unavailable (mock)");
};

/** A config without its AI agent, model and effort (`commands::update_bot_config`'s `ai`). */
const withoutAi = (c: AgentConfig): AgentConfig => ({
  ...c,
  provider: null,
  model: null,
  codexModel: null,
  antigravityModel: null,
  effort: null,
});

const bot = (botId: string) => {
  const b = bots.find((b) => b.id === botId);
  if (!b) throw new Error(`unknown bot ${botId}`);
  return b;
};
const emitBots = () => botListeners.forEach((cb) => cb(structuredClone(bots)));

// Memory (TASK-003), like the memory section of `store.rs`.
/** An undo snapshot: the memory as it was before a change (`bot_memory_revisions`). */
interface MockRevision {
  id: number;
  version: number;
  summary: string;
  items: MemoryItem[];
  /** `undo` = the state before an Undo; never a target of the next Undo. */
  reason: "user" | "undo";
}
interface MockMemory {
  summary: string;
  version: number;
  watermarkAt: number | null;
  updatedAt: number | null;
  items: (MemoryItem & { archived: boolean })[];
  revisions: MockRevision[];
}
const memories = new Map<string, MockMemory>();
const memoryListeners = new Set<(e: MemoryEvent) => void>();
let revisionSeq = 0;
/** `?flush=fail|timeout|slow` (plan A.8). */
const flushMode = query.get("flush");
/** Failed flushes in a row, per bot (`Compactions` failure count). */
const flushFailures = new Map<string, number>();
const FLUSH_ERROR_AFTER = 3;

/** `flush_memory` in the mock: changes nothing, except the `?flush=` modes. */
async function mockFlush(botId: string) {
  memoryOf(botId); // `unknown bot` like the other memory calls
  const fail = (reason: string) => {
    const failures = (flushFailures.get(botId) ?? 0) + 1;
    flushFailures.set(botId, failures);
    // Like `kbot://memory` when automatic updates stop: the tab shows the error line.
    if (failures === FLUSH_ERROR_AFTER) memoryListeners.forEach((cb) => cb({ botId }));
    throw new Error(`${UPDATE_FAILED_PREFIX}${reason}`);
  };
  if (flushMode === "fail") fail("Fake summarizer failed");
  if (flushMode === "timeout") fail("it took longer than 60 seconds.");
  if (flushMode === "slow") await new Promise((r) => setTimeout(r, 3000));
  if (flushFailures.delete(botId)) memoryListeners.forEach((cb) => cb({ botId }));
}

// Long conversations (TASK-007), like `agent::run`'s rotation.
/** `?context=N`: every reply sets the bot's session size to N tokens. */
const contextParam = Number.parseInt(query.get("context") ?? "", 10);
const contextOverride = Number.isFinite(contextParam) && contextParam >= 0 ? contextParam : null;
/** The measured size of each bot's current session, in tokens (`bot_memory.context_tokens`). */
const contextTokens = new Map<string, number>();

/** After a reply: `?context=N`, else the size grows by ceil(chars / 3) of the exchange. */
function measure(botId: string, chars: number) {
  contextTokens.set(botId, contextOverride ?? (contextTokens.get(botId) ?? 0) + memoryTokens(chars));
}

/**
 * Before a user message's or a job's reply: when the bot's session is at or
 * over the setting and its memory is on (and automatic updates aren't paused
 * after 3 failures), saves memory, then posts the note and starts the size
 * from 0. A failed save skips it without a word; Stop while saving shows
 * "Stopped" and no reply. `then` runs unless stopped.
 */
function maybeRotate(botId: string, then: () => void) {
  const b = bot(botId);
  const threshold = appSettings.memoryRotateTokens;
  const size = contextTokens.get(botId) ?? 0;
  const paused = (flushFailures.get(botId) ?? 0) >= FLUSH_ERROR_AFTER;
  if (!(threshold > 0 && b.config.memory && !paused && size >= threshold)) return then();
  let stopped = false;
  setRunning(botId, () => {
    stopped = true;
    setRunning(botId, null);
    push(botId, { type: "system", text: "Stopped" });
  });
  mockFlush(botId).then(
    () => {
      if (stopped) return;
      contextTokens.set(botId, 0);
      push(botId, { type: "system", text: rotated(b.name) });
      then();
    },
    () => {
      if (!stopped) then();
    },
  );
}

function memoryOf(botId: string): MockMemory {
  bot(botId);
  let m = memories.get(botId);
  if (!m) memories.set(botId, (m = { summary: "", version: 0, watermarkAt: null, updatedAt: null, items: [], revisions: [] }));
  return m;
}

const activeItems = (m: MockMemory): MemoryItem[] =>
  sortItems(m.items.filter((i) => !i.archived).map(({ archived: _, ...i }) => i));

/** The revision Undo goes back to: the newest one that isn't an `undo` one. */
const undoTarget = (m: MockMemory) => [...m.revisions].reverse().find((r) => r.reason !== "undo");

function memoryView(botId: string): Memory {
  const m = memoryOf(botId);
  const { summary, version, watermarkAt, updatedAt } = m;
  const active = activeItems(m);
  const failures = flushFailures.get(botId) ?? 0;
  return structuredClone({
    summary,
    version,
    watermarkAt,
    updatedAt,
    items: active,
    blockChars: blockChars({ summary, items: active }),
    error: failures >= FLUSH_ERROR_AFTER ? `${UPDATE_FAILED_PREFIX}Fake summarizer failed` : null,
    canUndo: !!undoTarget(m),
  });
}

/** `memory_snapshot`: saves the memory as it is now (before a change); keeps the newest 10. */
function snapshotMemory(m: MockMemory, reason: MockRevision["reason"] = "user") {
  m.revisions.push({ id: ++revisionSeq, version: m.version, summary: m.summary, items: structuredClone(activeItems(m)), reason });
  // Like `store::purge_revisions`: the newest 10 steps (reason not "undo"),
  // plus the "undo" rows since the oldest of them, at most 10.
  const steps = m.revisions.filter((r) => r.reason !== "undo").slice(-MEMORY_REVISIONS);
  const oldest = steps[0]?.id ?? -Infinity;
  const undos = m.revisions.filter((r) => r.reason === "undo" && r.id > oldest).slice(-MEMORY_REVISIONS);
  m.revisions = m.revisions.filter((r) => steps.includes(r) || undos.includes(r));
}
const MEMORY_REVISIONS = 10;

function activeItem(botId: string, itemId: string) {
  const item = memoryOf(botId).items.find((i) => i.id === itemId && !i.archived);
  if (!item) throw new Error(unknownItem(itemId));
  return item;
}

function checkMemoryKind(kind: MemoryKind) {
  if (!MEMORY_KINDS.includes(kind)) throw new Error(`unknown memory kind ${kind}`);
}

function checkVersion(m: MockMemory, expected: number | undefined | null) {
  if (expected != null && expected !== m.version) throw new Error(MEMORY_CHANGED);
}

/** R11: one more version; emits `kbot://memory`. */
function memoryChanged(botId: string) {
  const m = memoryOf(botId);
  m.version++;
  m.updatedAt = Date.now();
  memoryListeners.forEach((cb) => cb({ botId }));
}

/** Keeps the newest 200 archived facts (R6). */
function purgeArchived(m: MockMemory) {
  const archived = m.items.filter((i) => i.archived);
  const drop = new Set(archived.slice(0, Math.max(0, archived.length - 200)));
  m.items = m.items.filter((i) => !drop.has(i));
}

const teams: Team[] = [];
const teamListeners = new Set<(teams: Team[]) => void>();
/** `teams::list`: newest activity first, with what running teams are doing. */
const listTeams = () =>
  structuredClone(teams)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((t) => ({ ...t, activity: live.get(t.id)?.activity ?? null }));
const emitTeams = () => {
  const list = listTeams();
  teamListeners.forEach((cb) => cb(structuredClone(list)));
};
const team = (teamId: string) => {
  const t = teams.find((t) => t.id === teamId);
  if (!t) throw new Error(`unknown team ${teamId}`);
  return t;
};
const isTeam = (id: string) => teams.some((t) => t.id === id);
/** The owner of a chat: a bot, or a team for a team chat. */
const chat = (id: string): Bot | Team => teams.find((t) => t.id === id) ?? bot(id);
const sortedTags = () => structuredClone(tags).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
const emitTags = () => tagListeners.forEach((cb) => cb(sortedTags()));
const tag = (tagId: string) => {
  const t = tags.find((t) => t.id === tagId);
  if (!t) throw new Error(`unknown tag ${tagId}`);
  return t;
};
/** `Tag::clean_name` plus the store's case-insensitive UNIQUE. */
function cleanTagName(name: string, except?: string) {
  const clean = name.trim();
  if (!clean) throw new Error("Tag name is required");
  if (clean.length > MAX_TAG_NAME) throw new Error(`Tag name can be at most ${MAX_TAG_NAME} characters`);
  if (tags.some((t) => t.id !== except && t.name.toLowerCase() === clean.toLowerCase()))
    throw new Error(`A tag named “${clean}” already exists`);
  return clean;
}

function emit(botId: string, message: Message) {
  messageListeners.forEach((cb) => cb({ botId, message: structuredClone(message) }));
  emitBots();
  if (isTeam(botId)) emitTeams();
}

function push(botId: string, body: MessageBody): Message {
  const message = { ...body, id: crypto.randomUUID(), createdAt: Date.now() } as Message;
  if (!conversations.has(botId)) conversations.set(botId, []);
  conversations.get(botId)!.push(message);
  const b = chat(botId);
  b.updatedAt = message.createdAt;
  if (body.type === "user" || body.type === "agent") b.preview = body.text;
  if (body.type === "member") b.preview = `${body.name}: ${body.text}`;
  if (body.type === "brief") b.preview = `${body.from}: ${body.text}`;
  if (body.type === "permission")
    b.preview = body.questions[0]?.question ?? `Wants to use ${body.tool}. Approve?`;
  emit(botId, message);
  return message;
}

function setRunning(botId: string, stop: (() => void) | null) {
  if (stop) running.set(botId, stop);
  else running.delete(botId);
  runListeners.forEach((cb) => cb({ botId, running: !!stop }));
}

/** Resumes a run waiting on a permission card, by message id. */
const permissionWaits = new Map<string, (answer: PermissionAnswer) => void>();

/** "ask me …" shows a question card, "… approval" a Bash approval card. */
function askPermission(botId: string, question: boolean) {
  const card = push(
    botId,
    question
      ? {
          type: "permission",
          requestId: crypto.randomUUID(),
          tool: "AskUserQuestion",
          summary: "",
          detail: "",
          input: {},
          questions: [
            {
              question: "Coffee or tea?",
              header: "Drink",
              options: [
                { label: "Coffee", description: "Strong and hot" },
                { label: "Tea", description: "Green, no sugar" },
              ],
              multiSelect: false,
            },
          ],
          status: "pending",
          answers: {},
        }
      : {
          type: "permission",
          requestId: crypto.randomUUID(),
          tool: "Bash",
          summary: "Delete the old build folder",
          detail: "rm -rf ~/projects/site/build",
          input: {},
          questions: [],
          status: "pending",
          answers: {},
        },
  );
  const expire = () => {
    permissionWaits.delete(card.id);
    if (card.type === "permission" && card.status === "pending") card.status = "expired";
    emit(botId, card);
  };
  setRunning(botId, () => {
    setRunning(botId, null);
    expire();
    push(botId, { type: "system", text: "Stopped" });
  });
  permissionWaits.set(card.id, (answer) => {
    setRunning(botId, null);
    reply(
      botId,
      answer.type === "answers"
        ? `You picked ${Object.values(answer.answers).join(", ")}.`
        : answer.type === "allow"
          ? "Done, the build folder is gone."
          : "OK, I left it alone.",
    );
  });
}

/** Streams `text` into one agent bubble, like `agent::Reply`; a job's result is marked `job`. */
function reply(botId: string, text: string, then?: () => void, job = false) {
  let timer = 0;
  const stop = () => {
    clearTimeout(timer);
    setRunning(botId, null);
  };
  setRunning(botId, () => {
    stop();
    push(botId, { type: "system", text: "Stopped" });
  });
  const words = text.split(" ");
  let shown = 0;
  let message: Message | undefined;
  const tick = () => {
    shown += 2;
    const body = { type: "agent" as const, text: words.slice(0, shown).join(" "), ...(job ? { job: true } : {}) };
    if (!message) message = push(botId, body);
    else {
      Object.assign(message, body);
      chat(botId).preview = body.text;
      emit(botId, message);
    }
    if (shown < words.length) timer = window.setTimeout(tick, 60);
    else {
      stop();
      then?.();
    }
  };
  timer = window.setTimeout(tick, 600);
}

/** Pretends to ask Claude, like `setup::generate`. */
function think(botId: string, then: () => void) {
  const timer = window.setTimeout(() => {
    setRunning(botId, null);
    then();
  }, 900);
  setRunning(botId, () => {
    clearTimeout(timer);
    setRunning(botId, null);
    then();
  });
}

function enter(botId: string, step: Step) {
  steps.set(botId, step);
  const { name, config } = bot(botId);
  switch (step) {
    case "kind":
      push(botId, {
        type: "setupChoice",
        step: "kind",
        question: `Hi, I'm ${name}! What should I do for you?`,
        options: [CHAT, DAILY, INTERVAL, ON_DATE],
        selected: null,
      });
      break;
    case "description":
      push(botId, {
        type: "agent",
        text: !config.schedule
          ? "Describe what I should do.\n\nFor example: “Help me write replies to customer emails in a friendly, professional tone.”"
          : config.schedule.date !== null
            ? "Describe the task I should do.\n\nFor example: “Sum up last month's expenses from my notes and remind me to pay rent.”"
            : config.schedule.everyMinutes === null
            ? "Describe the job I should do each day.\n\nFor example: “Give me a morning brief of AI news and anything due today in my notes.”"
            : "Describe the job I should do on each run.\n\nFor example: “Check my Downloads folder for new invoices and add them to my expenses sheet.”",
      });
      break;
    case "schedule": {
      const s = config.schedule ?? DEFAULT_SCHEDULE;
      push(botId, {
        type: "setupSchedule",
        time: s.time,
        days: s.days,
        everyMinutes: s.everyMinutes,
        date: s.date,
        monthly: s.monthly,
        notify: s.notify,
        submitted: false,
      });
      break;
    }
    case "web":
      push(botId, {
        type: "setupChoice",
        step: "web",
        question: "Should I be able to search the web?",
        options: ["Yes", "No"],
        selected: null,
      });
      break;
    case "workspace":
      push(botId, { type: "setupFolders", folders: config.workspaceFolders, submitted: false });
      break;
    case "clarify":
      push(botId, {
        type: "agent",
        text: "A few quick questions so I get this right.\n\nAnything I should focus on or leave out? (Browser mock)",
      });
      break;
    case "review":
      push(botId, {
        type: "setupReview",
        config: structuredClone(config),
        confirmed: false,
        previous: null,
        name: null,
        discarded: false,
      });
      break;
    case "edit":
      bot(botId).editing = true;
      emitBots();
      push(botId, { type: "setupCurrent", config: structuredClone(config) });
      break;
  }
}

function finish(botId: string, updated = false) {
  const b = bot(botId);
  steps.delete(botId);
  b.setupState = "done";
  b.editing = false;
  emitBots();
  const s = b.config.schedule;
  const done = updated ? "Setup updated" : "Setup complete";
  const when = !s
    ? ""
    : s.everyMinutes !== null
      ? ` · Runs every ${describeEvery(s.everyMinutes)}`
      : ` · Next run: ${s.date !== null ? `${s.date} ` : ""}${s.time}`;
  push(botId, { type: "system", text: done + when });
}

/** Marks an unsaved `/setup` change as not saved, like `setup::discard_changes`. */
function discardChanges(botId: string) {
  for (const m of conversations.get(botId) ?? []) {
    if (m.type === "setupReview" && m.previous && !m.confirmed && !m.discarded) {
      m.discarded = true;
      emit(botId, m);
    }
  }
}

/** `/setup`, like `setup::command`: onboarding again, or show and change the setup. */
function setupCommand(botId: string) {
  const b = bot(botId);
  discardChanges(botId);
  // Like `setup::has_setup`: team members and bots with instructions are set up too.
  if (b.setupState !== "done" && !b.teamId && !b.config.instructions.trim()) {
    b.setupState = "pending";
    // Like `setup::restart`, which keeps the saved config: the switches stay as they are.
    const { provider, model, codexModel, antigravityModel, effort, webAccess, extendedTools, memory, connectors } = b.config;
    b.config = {
      ...structuredClone(EMPTY_CONFIG),
      provider,
      model,
      codexModel,
      antigravityModel,
      effort,
      webAccess,
      extendedTools,
      memory,
      connectors: structuredClone(connectors ?? EMPTY_CONFIG.connectors),
    };
    emitBots();
    enter(botId, "kind");
  } else {
    enter(botId, "edit");
  }
}

function advance(botId: string, step: Step, input: string | Extract<Message, { type: `setup${string}` }>) {
  const { config } = bot(botId);
  if (typeof input === "string") {
    if (step === "description") {
      config.description = input;
      enter(botId, config.schedule ? "schedule" : "workspace");
    } else if (step === "edit") {
      discardChanges(botId);
      think(botId, () => {
        // "Rename yourself to …" renames; "Turn off web search" / "Turn off my MCP
        // tools" flip the switches; anything else is added to the instructions.
        const name = input.match(/^rename (?:yourself )?to (.+)$/i)?.[1].trim() ?? null;
        const draft = structuredClone(config);
        const turn = input.match(/\bturn (off|on)\b/i)?.[1].toLowerCase();
        const web = !!turn && /\bturn (?:off|on)\b.*\bweb\b/i.test(input);
        const tools = !!turn && /\bturn (?:off|on)\b.*\b(?:mcp|tools)\b/i.test(input);
        if (web) draft.webAccess = turn === "on";
        if (tools) draft.extendedTools = turn === "on";
        if (!name && !web && !tools) draft.instructions = `${draft.instructions}\n\n${input}`;
        push(botId, { type: "setupReview", config: draft, confirmed: false, previous: structuredClone(config), name, discarded: false });
      });
    } else if (step === "clarify") {
      think(botId, () => {
        config.instructions = `${config.description}\n\nFocus: ${input}`;
        if (config.schedule) config.schedule.task = config.description;
        enter(botId, "review");
      });
    } else {
      push(botId, { type: "agent", text: "Please answer with the card above, or skip setup." });
    }
    return;
  }
  switch (input.type) {
    case "setupChoice":
      if (input.step === "kind") {
        config.schedule =
          input.selected === DAILY
            ? { ...DEFAULT_SCHEDULE }
            : input.selected === INTERVAL
              ? { ...INTERVAL_SCHEDULE }
              : input.selected === ON_DATE
                ? dateSchedule()
                : null;
        enter(botId, "description");
      } else {
        // A legacy "web" card (not asked any more), like `Step::Web`.
        config.webAccess = input.selected === "Yes";
        enter(botId, "workspace");
      }
      break;
    case "setupSchedule":
      config.schedule = {
        ...(config.schedule ?? DEFAULT_SCHEDULE),
        time: input.time,
        days: input.days,
        everyMinutes: input.everyMinutes,
        date: input.date,
        monthly: input.monthly,
        notify: input.notify,
      };
      enter(botId, "workspace");
      break;
    case "setupFolders":
      config.workspaceFolders = input.folders;
      think(botId, () => enter(botId, "clarify"));
      break;
    case "setupReview":
      if (input.previous) {
        bot(botId).config = structuredClone(input.config);
        if (input.name) bot(botId).name = input.name;
        finish(botId, true);
        break;
      }
      config.instructions = input.config.instructions;
      if (config.schedule && input.config.schedule) config.schedule.task = input.config.schedule.task;
      finish(botId);
      break;
  }
}


// ---------------------------------------------------------------------------
// Agent teams, like src-tauri/src/teams.rs: the orchestrator plans tasks, the
// members work on them (at most MAX_PARALLEL at once) and the orchestrator
// checks each result. Timers stand in for the agents.

const TEAM_BUSY = "Wait for the team to finish, or stop it.";
const NOT_RUNNING = "The team isn't working on anything right now.";
const MAX_PARALLEL = 3;
const MAX_TASKS = 8;

type Live = {
  teamId: string;
  request: string;
  card: Message & { type: "plan" };
  activity: TeamActivity;
  paused: boolean;
  timers: Set<number>;
  /** Review rounds so far, by task id. */
  reviews: Map<string, number>;
  /** Steps-in waiting for the member's current task, by member id. */
  stepIns: Map<string, string[]>;
  failOn: string | null;
};
const live = new Map<string, Live>();

const isFinished = (s: TaskStatus) => s === "done" || s === "skipped" || s === "failed";

/** Like `AgentConfig::for_new_bot`: new bots search the web and use the user's own tools. */
const newBotConfig = (): AgentConfig => ({ ...structuredClone(EMPTY_CONFIG), webAccess: true, extendedTools: true });

/** `team_bot`: a bot that skips setup, with web access and the user's tools. */
function teamBot(name: string, image: BotImage, description: string, instructions: string): Bot {
  const clean = name.trim();
  if (!clean) throw new Error("Bot name is required");
  if (clean.length > MAX_NAME) throw new Error(`Bot name can be at most ${MAX_NAME} characters`);
  return {
    id: crypto.randomUUID(),
    name: clean,
    avatar: { kind: "image", image },
    pinned: false,
    updatedAt: Date.now(),
    preview: "",
    setupState: "skipped",
    config: { ...newBotConfig(), description: description.trim(), instructions: instructions.trim() },
    lastRunAt: null,
    editing: false,
    unread: false,
    tags: [],
    teamId: null,
    teamRole: "",
  };
}

function addBot(b: Bot) {
  bots.splice(bots.filter((b) => b.pinned).length, 0, b);
  conversations.set(b.id, []);
}

function cleanTeamName(name: string) {
  const clean = name.trim();
  if (!clean) throw new Error("Team name is required");
  if (clean.length > MAX_TEAM_NAME) throw new Error(`Team name can be at most ${MAX_TEAM_NAME} characters`);
  return clean;
}

function checkColor(color: string) {
  if (!(TAG_COLORS as readonly string[]).includes(color)) throw new Error(`unknown tag color ${color}`);
}

/** `Flow::normalized`. */
function normalizeFlow(t: Team) {
  const nodes = t.flow.nodes.filter((n) => t.members.includes(n.memberId) && n.id);
  const steps = [...new Set(nodes.map((n) => n.step))].sort((a, b) => a - b);
  for (const n of nodes) {
    n.step = steps.indexOf(n.step);
    n.runs = Math.min(5, Math.max(1, n.runs));
  }
  const stepOf = new Map(nodes.map((n) => [n.id, n.step]));
  for (const n of nodes) n.after = [...new Set(n.after.filter((id) => (stepOf.get(id) ?? Infinity) < n.step))];
  nodes.sort((a, b) => a.step - b.step);
  t.flow = { ...t.flow, nodes };
}

/** `leave_team`. */
function leaveTeam(botId: string) {
  const b = bot(botId);
  if (!b.teamId) return;
  const t = team(b.teamId);
  if (t.leadId === botId) throw new Error(`This bot is ${t.name}'s orchestrator. Make another member the orchestrator first.`);
  if (live.has(t.id)) throw new Error(TEAM_BUSY);
  t.members = t.members.filter((m) => m !== botId);
  normalizeFlow(t);
  b.teamId = null;
}

/** `join_team`. */
function joinTeam(teamId: string, botId: string, role?: string | null) {
  const b = bot(botId);
  if (b.teamId !== teamId) {
    leaveTeam(botId);
    b.teamId = teamId;
    team(teamId).members.push(botId);
  }
  if (role != null) b.teamRole = role.trim();
}

function teamChanged(teamId: string): Team {
  emitBots();
  emitTeams();
  return listTeams().find((t) => t.id === teamId)!;
}

function markUnread(teamId: string) {
  if (viewing === teamId) return;
  team(teamId).unread = true;
  emitTeams();
}

/** `strip_mention`: "@Name do this" → "do this". */
function stripMention(text: string, name: string) {
  const t = text.trim();
  const at = `@${name}`;
  return t.toLowerCase().startsWith(at.toLowerCase()) ? t.slice(at.length).trim() || t : t;
}

function later(l: Live, ms: number, fn: () => void) {
  const id = window.setTimeout(() => {
    l.timers.delete(id);
    if (live.get(l.teamId) === l) fn();
  }, ms);
  l.timers.add(id);
}

const roleOf = (b: Bot) => b.teamRole || b.config.description || "Help with the request";

/** The tasks of a request: one per member, or the team's flow. */
function planTasks(t: Team, request: string): PlanTask[] {
  const member = (id: string) => bot(id);
  if (t.mode === "flow" && t.flow.nodes.length > 0) {
    const ids = new Map(t.flow.nodes.map((n, i) => [n.id, `t${i + 1}`]));
    return t.flow.nodes.map((n) => {
      // `Flow::waits_for`.
      let after = n.after;
      if (after.length === 0) {
        const before = Math.max(-1, ...t.flow.nodes.filter((o) => o.step < n.step).map((o) => o.step));
        after = before < 0 ? [] : t.flow.nodes.filter((o) => o.step === before).map((o) => o.id);
      }
      const m = member(n.memberId);
      return {
        id: ids.get(n.id)!,
        title: n.task.trim() || roleOf(m),
        memberId: m.id,
        memberName: m.name,
        brief: `${n.task.trim() || roleOf(m)}, for: ${request}`,
        after: after.map((a) => ids.get(a)!).filter(Boolean),
        step: n.step,
        status: "waiting",
        detail: "",
        runs: n.runs,
        run: 0,
      };
    });
  }
  return t.members.slice(0, MAX_TASKS).map((id, i) => {
    const m = member(id);
    return {
      id: `t${i + 1}`,
      title: roleOf(m),
      memberId: m.id,
      memberName: m.name,
      brief: `${roleOf(m)}, for: ${request}`,
      // The first two start together; the rest wait for the one before.
      after: i < 2 ? [] : [`t${i}`],
      step: null,
      status: "waiting",
      detail: "",
      runs: 1,
      run: 0,
    };
  });
}

/** `Run::describe_waiting` and `Run::activity`, then tells the UI. */
function saveCard(l: Live) {
  const { card } = l;
  if (card.state === "running" || card.state === "paused") card.state = l.paused ? "paused" : "running";
  const numbers = new Map(card.tasks.map((t, i) => [t.id, i + 1]));
  const finished = new Map(card.tasks.map((t) => [t.id, isFinished(t.status)]));
  for (const task of card.tasks) {
    if (task.status === "working") {
      task.detail = task.runs > 1 ? `Run ${task.run} of ${task.runs}` : (l.reviews.get(task.id) ?? 0) > 0 ? "Revising" : "Working on it";
    } else if (task.status === "waiting" && task.run === 0) {
      const pending = task.after.filter((a) => finished.get(a) === false).map((a) => numbers.get(a)!);
      task.detail =
        pending.length === 0
          ? l.paused
            ? "Paused"
            : "Up next"
          : pending.length === 1
            ? `Starts after task ${pending[0]}`
            : `Starts after tasks ${pending.join(", ")}`;
    }
  }
  const rank: Record<TaskStatus, number> = { working: 6, review: 5, blocked: 4, waiting: 3, done: 2, failed: 1, skipped: 0 };
  const statuses: Record<string, TaskStatus> = {};
  for (const task of card.tasks) {
    const cur = statuses[task.memberId];
    if (!cur || rank[task.status] > rank[cur]) statuses[task.memberId] = task.status;
  }
  const total = card.tasks.length;
  const done = card.tasks.filter((t) => isFinished(t.status)).length;
  const working = card.tasks.filter((t) => t.status === "working").length;
  let summary =
    card.state === "paused" ? `Paused · ${done} of ${total} done` : working === 0 ? `${done} of ${total} done` : `${working} working · ${done} of ${total} done`;
  if (card.tasks.some((t) => t.status === "blocked")) summary = `Needs you · ${summary}`;
  l.activity = { statuses, summary };
  emit(l.teamId, card);
}

/** Starts every task that can start: its waits are done, fewer than 3 work, one task per member. */
function pump(l: Live) {
  if (l.paused || l.card.state !== "running") return;
  const tasks = l.card.tasks;
  if (tasks.every((t) => isFinished(t.status))) return conclude(l);
  const busy = () => tasks.filter((t) => t.status === "working" || t.status === "review");
  for (const task of tasks) {
    if (busy().length >= MAX_PARALLEL) break;
    if (task.status !== "waiting") continue;
    if (busy().some((t) => t.memberId === task.memberId)) continue;
    const waits = task.after.map((a) => tasks.find((t) => t.id === a));
    if (!waits.every((w) => !w || isFinished(w.status))) continue;
    startTask(l, task);
  }
  saveCard(l);
}

function startTask(l: Live, task: PlanTask, note?: string) {
  const t = team(l.teamId);
  const lead = bot(t.leadId).name;
  const number = l.card.tasks.indexOf(task) + 1;
  task.status = "working";
  task.run += 1;
  const text =
    note ??
    (task.run > 1
      ? `Run ${task.run} of ${task.runs}: improve on your last result.`
      : `Task ${number} of ${l.card.tasks.length}: ${task.brief}`);
  push(task.memberId, { type: "brief", from: lead, to: task.memberName, text, review: !!note });
  bot(task.memberId).updatedAt = Date.now();
  later(l, 2200 + Math.random() * 2200, () => finishWork(l, task));
}

function finishWork(l: Live, task: PlanTask) {
  if (task.status !== "working") return;
  const stepIns = l.stepIns.get(task.memberId) ?? [];
  l.stepIns.delete(task.memberId);
  if (l.failOn === task.id && (l.reviews.get(task.id) ?? 0) === 0) {
    l.failOn = null;
    const node = team(l.teamId).flow.nodes.find((n) => n.memberId === task.memberId && n.step === task.step);
    const onFail = node?.onFail ?? "ask";
    const reason = `${task.memberName} couldn't finish`;
    push(task.memberId, { type: "system", text: `${task.memberName} couldn't reply. Its chat has the details.` });
    if (onFail === "stop") {
      task.status = "failed";
      task.detail = reason;
      push(l.teamId, { type: "system", text: `${reason}, so the team stopped.` });
      return stopRun(l, false);
    }
    if (onFail === "skip") {
      task.status = "skipped";
      task.detail = `${reason} · skipped`;
    } else {
      task.status = "blocked";
      task.detail = `${reason}. Retry, skip or stop?`;
      markUnread(l.teamId);
    }
    return pump(l);
  }
  push(task.memberId, {
    type: "agent",
    text:
      `Done: ${task.title.toLowerCase()}.` +
      (stepIns.length ? ` I also took your note into account: “${stepIns.join(" ")}”.` : "") +
      " (Browser mock)",
  });
  task.status = "review";
  task.detail = `${bot(team(l.teamId).leadId).name} is checking the result`;
  saveCard(l);
  later(l, 1100, () => review(l, task));
}

function review(l: Live, task: PlanTask) {
  if (task.status !== "review") return;
  const lead = bot(team(l.teamId).leadId).name;
  const rounds = l.reviews.get(task.id) ?? 0;
  // The first task goes back once, to show a review round-trip.
  if (task.id === "t1" && rounds === 0 && task.runs === 1) {
    l.reviews.set(task.id, 1);
    const notes = "a few results don't match the request";
    push(l.teamId, { type: "system", text: `${lead} sent ${task.memberName}'s result back: ${notes}` });
    task.status = "waiting";
    task.run -= 1;
    startTask(l, task, `Review: ${notes}. Fix those and send it again.`);
    return saveCard(l);
  }
  if (task.run < task.runs && !(task.run >= 2 && Math.random() < 0.4)) {
    task.status = "waiting";
    startTask(l, task);
    return saveCard(l);
  }
  const number = l.card.tasks.indexOf(task) + 1;
  push(task.memberId, { type: "system", text: `${lead} accepted the result · task ${number} done` });
  task.status = "done";
  task.detail = rounds > 0 ? "Finished after review" : task.runs > 1 ? `Finished in ${task.run} runs` : "Finished";
  pump(l);
}

function conclude(l: Live) {
  l.card.state = "done";
  saveCard(l);
  const done = l.card.tasks.filter((t) => t.status === "done");
  const text =
    done.length === 0
      ? "The team couldn't finish any task."
      : `Done. ${done.map((t) => `${t.memberName}: ${t.title.toLowerCase()}`).join("; ")}. (Browser mock)`;
  endRun(l);
  reply(l.teamId, text, () => markUnread(l.teamId));
}

function endRun(l: Live) {
  l.timers.forEach((id) => clearTimeout(id));
  l.timers.clear();
  live.delete(l.teamId);
  setRunning(l.teamId, null);
  emitTeams();
}

/** Stop: unfinished tasks are skipped. */
function stopRun(l: Live, note = true) {
  for (const task of l.card.tasks) {
    if (!isFinished(task.status)) {
      task.status = "skipped";
      task.detail = "Stopped";
    }
  }
  l.card.state = "stopped";
  saveCard(l);
  endRun(l);
  if (note) push(l.teamId, { type: "system", text: "Stopped" });
  markUnread(l.teamId);
}

/** `teams::spawn`: plan, then run the tasks. */
function runTeam(teamId: string, request: string) {
  const t = team(teamId);
  const tasks = planTasks(t, request);
  let timer = 0;
  setRunning(teamId, () => {
    clearTimeout(timer);
    const l = live.get(teamId);
    if (l) stopRun(l);
    else {
      setRunning(teamId, null);
      push(teamId, { type: "system", text: "Stopped" });
    }
  });
  timer = window.setTimeout(() => {
    if (tasks.length === 0) {
      setRunning(teamId, null);
      reply(teamId, `${t.name} has no members yet, so I'll answer myself: “${request}”. Add members in Team settings. (Browser mock)`, () =>
        markUnread(teamId),
      );
      return;
    }
    const flow = t.mode === "flow" && t.flow.nodes.length > 0;
    const first = tasks.filter((x) => x.after.length === 0).map((x) => x.memberName);
    push(teamId, {
      type: "agent",
      text: flow
        ? `On it. Running the flow: ${first.join(" and ")} ${first.length === 1 ? "starts" : "start"} now.`
        : `On it. I've split this into ${tasks.length === 1 ? "one task" : `${tasks.length} tasks`} for the team.`,
    });
    const body: PlanCard = { mode: flow ? "flow" : "auto", state: "running", tasks };
    const card = push(teamId, { type: "plan", ...body }) as Live["card"];
    const l: Live = {
      teamId,
      request,
      card,
      activity: { statuses: {}, summary: "" },
      paused: false,
      timers: new Set(),
      reviews: new Map(),
      stepIns: new Map(),
      // "…fail…" in a request makes the last task fail, to try Retry / Skip / Stop.
      failOn: /fail/i.test(request) ? tasks[tasks.length - 1].id : null,
    };
    live.set(teamId, l);
    pump(l);
  }, 900);
}

/** `teams::spawn_direct`: one member answers an @mention in the team chat. */
function runDirect(teamId: string, member: Bot, ask: string) {
  let timer = 0;
  const done = () => {
    setRunning(member.id, null);
    if (!live.has(teamId)) setRunning(teamId, null);
  };
  const stop = () => {
    clearTimeout(timer);
    done();
    push(teamId, { type: "system", text: `${member.name} was stopped` });
  };
  setRunning(member.id, stop);
  if (!running.has(teamId)) setRunning(teamId, stop);
  timer = window.setTimeout(() => {
    const text = `Here's my answer to “${ask}”. (Browser mock)`;
    push(member.id, { type: "agent", text });
    push(teamId, { type: "member", botId: member.id, name: member.name, text });
    done();
    markUnread(teamId);
  }, 1500);
}

const working = (teamId: string, memberId: string) =>
  live.get(teamId)?.card.tasks.some((t) => t.memberId === memberId && (t.status === "working" || t.status === "review")) ?? false;

// Sharing: `sharing.rs`.

/** `sharing::agent_file`. */
function agentFile(b: Bot): AgentFile {
  return {
    name: b.name,
    avatar: structuredClone(b.avatar),
    setupState: b.setupState,
    tags: b.tags.map((id) => tags.find((t) => t.id === id)).filter((t): t is Tag => !!t).map((t) => ({ name: t.name, color: t.color })),
    config: structuredClone(b.config),
  };
}

function kbotFile(content: { kind: "agent"; agent: AgentFile } | { kind: "team"; team: TeamFile }): KbotFile {
  return { format: KBOT_FORMAT, version: KBOT_VERSION, exportedAt: new Date().toISOString(), appVersion: "mock", ...content };
}

/** The browser's "Save as": a download. */
function download(name: string, file: KbotFile) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2) + "\n"], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The browser's file picker; null when cancelled. */
function pickText(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement("input"), { type: "file", accept: ".json,application/json" });
    input.onchange = () => (input.files?.[0] ? input.files[0].text().then(resolve) : resolve(null));
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** `KbotFile::parse`. */
function parseKbot(text: string): KbotFile {
  const notOurs = "This isn't a Kbot agent or team file.";
  let value: Partial<KbotFile> & Record<string, unknown>;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(notOurs);
  }
  if (value?.format !== KBOT_FORMAT || typeof value.version !== "number") throw new Error(notOurs);
  if (value.version > KBOT_VERSION) throw new Error("This file was made by a newer version of Kbot. Update Kbot to import it.");
  if (!(value.kind === "agent" && value.agent) && !(value.kind === "team" && value.team)) throw new Error("This Kbot file is damaged.");
  const agent = (a: AgentFile): AgentFile => ({
    ...a,
    setupState: a.setupState ?? "done",
    tags: a.tags ?? [],
    config: { ...structuredClone(EMPTY_CONFIG), ...a.config },
  });
  if (value.kind === "agent") return { ...(value as KbotFile), agent: agent(value.agent as AgentFile) } as KbotFile;
  const t = value.team as TeamFile;
  return {
    ...(value as KbotFile),
    team: {
      ...t,
      purpose: t.purpose ?? "",
      mode: t.mode ?? "auto",
      flow: { ...t.flow, nodes: t.flow?.nodes ?? [], skipUnneeded: t.flow?.skipUnneeded ?? false },
      lead: agent(t.lead),
      members: (t.members ?? []).map((m) => ({ ...m, role: m.role ?? "", agent: agent(m.agent) })),
    },
  } as KbotFile;
}

/** `sharing::new_bot` (the browser can't check folders, so all are kept). */
function botFromFile(a: AgentFile, inTeam: boolean): Bot {
  const name = a.name.trim();
  if (!name) throw new Error("Bot name is required");
  if (name.length > MAX_NAME) throw new Error(`Bot name can be at most ${MAX_NAME} characters`);
  if (a.config.schedule) {
    try {
      validateSchedule(a.config.schedule);
    } catch (e) {
      throw new Error(`${name}'s schedule: ${e instanceof Error ? e.message : e}`);
    }
  }
  return {
    id: crypto.randomUUID(),
    name,
    avatar: structuredClone(a.avatar),
    pinned: false,
    updatedAt: Date.now(),
    preview: "",
    setupState: inTeam && a.setupState === "pending" ? "skipped" : a.setupState,
    config: structuredClone(a.config),
    lastRunAt: null,
    editing: false,
    unread: false,
    tags: [],
    teamId: null,
    teamRole: "",
  };
}

/** `sharing::put_tags`. */
function putTags(b: Bot, list: AgentFile["tags"]) {
  for (const { name, color } of list) {
    const clean = name.trim();
    if (!clean || clean.length > MAX_TAG_NAME) continue;
    let t = tags.find((t) => t.name.toLowerCase() === clean.toLowerCase());
    if (!t) {
      const used = tags.map((t) => t.color);
      const fallback = TAG_COLORS.find((c) => !used.includes(c)) ?? TAG_COLORS[used.length % TAG_COLORS.length];
      t = { id: crypto.randomUUID(), name: clean, color: (TAG_COLORS as readonly string[]).includes(color) ? color : fallback };
      tags.push(t);
    }
    if (!b.tags.includes(t.id)) b.tags.push(t.id);
  }
}

/** `sharing::import`. */
function importFile(file: KbotFile): Imported {
  if (file.kind === "agent") {
    const b = botFromFile(file.agent, false);
    addBot(b);
    putTags(b, file.agent.tags);
    emitTags();
    emitBots();
    if (b.setupState === "pending") enter(b.id, "kind");
    return { id: b.id, botIds: [b.id], teamId: null };
  }
  const f = file.team;
  const name = cleanTeamName(f.name);
  checkColor(f.color);
  const lead = botFromFile(f.lead, true);
  const keys = new Set<string>();
  const members = f.members.map((m) => {
    if (!m.key || keys.has(m.key)) throw new Error(`This Kbot file is damaged: member key "${m.key}" isn't unique`);
    keys.add(m.key);
    return { m, b: botFromFile(m.agent, true) };
  });
  addBot(lead);
  putTags(lead, f.lead.tags);
  const t: Team = {
    id: crypto.randomUUID(),
    name,
    purpose: f.purpose.trim(),
    color: f.color,
    leadId: lead.id,
    mode: f.mode,
    flow: structuredClone(f.flow),
    collapsed: false,
    updatedAt: Date.now(),
    preview: "",
    unread: false,
    members: [],
    activity: null,
  };
  teams.push(t);
  conversations.set(t.id, []);
  lead.teamId = t.id;
  const ids = new Map<string, string>();
  for (const { m, b } of members) {
    addBot(b);
    putTags(b, m.agent.tags);
    joinTeam(t.id, b.id, m.role);
    ids.set(m.key, b.id);
  }
  t.flow.nodes = t.flow.nodes.map((n) => ({ ...n, memberId: ids.get(n.memberId) ?? "" }));
  normalizeFlow(t);
  emitTags();
  teamChanged(t.id);
  return { id: t.id, botIds: [lead.id, ...members.map(({ b }) => b.id)], teamId: t.id };
}

// Connectors (TASK-018).

/** `?gmail=` (TASK-019): the connector the mock starts with. */
function startGmail(mode: string | null): Connector | null {
  const client: Connector = {
    id: "gmail",
    projectId: "my-kbot-123",
    clientId: "1234567890-abcdefg.apps.googleusercontent.com",
    account: null,
    scopes: null,
    status: "client_only",
    connectedAt: null,
  };
  const signedIn = { ...client, account: "test@example.com", scopes: GMAIL_SCOPE, connectedAt: Date.now() };
  switch (mode) {
    case "client":
      return client;
    case "connected":
      return { ...signedIn, status: "connected" };
    case "reconnect":
      return { ...signedIn, status: "reconnect" };
    default:
      return null;
  }
}

let gmail: Connector | null = startGmail(query.get("gmail"));
/** `connectors.permissions` (TASK-024): only what was changed is saved. */
let gmailPermissionsSaved: Record<string, ToolPermission> = {};

/** Rust `agent::GMAIL_DISCONNECTED_LINE` (TASK-023 A4). */
const GMAIL_DISCONNECTED_LINE = "Gmail is off: connect it again in Kbot Settings › Connectors.";
/** Bots whose Gmail line is showing, like `agent::GmailNotices`. */
const gmailShown = new Set<string>();

/**
 * Before a reply: a Claude or Codex bot with Gmail on while Gmail isn't
 * connected gets the line once; Gmail working (or off) forgets it.
 */
function gmailNotice(botId: string) {
  const b = bot(botId);
  const provider = b.config.provider ?? appSettings.provider;
  const on = (b.config.connectors?.gmail ?? false) && provider !== "antigravity";
  if (!on || gmail?.status === "connected") {
    gmailShown.delete(botId);
    return;
  }
  if (gmailShown.has(botId)) return;
  gmailShown.add(botId);
  push(botId, { type: "system", text: GMAIL_DISCONNECTED_LINE });
}
const connectorListeners = new Set<(connectors: Connector[]) => void>();
const connectorList = (): Connector[] => (gmail ? [structuredClone(gmail)] : []);
const emitConnectors = () => connectorListeners.forEach((cb) => cb(connectorList()));
const connectMode = query.get("connect");
const failKeychain = query.get("keychain") === "fail";
const FAKE_KEYCHAIN_ERROR = "Fake keychain error";
/** The waiting `connectGmail`, if any. */
let waitingConnect: { cancel: () => void } | null = null;

/** Cancels the waiting sign-in (it rejects "Connection cancelled"); whether there was one. */
function stopWaitingConnect(): boolean {
  const waiting = waitingConnect;
  waitingConnect = null;
  waiting?.cancel();
  return waiting !== null;
}

/** `importGoogleClient`'s checks and save (also used after the file picker). */
function importClientText(json: string): Connector {
  const client = parseGoogleClient(json);
  if (failKeychain) throw new Error(keychainSave(FAKE_KEYCHAIN_ERROR));
  stopWaitingConnect();
  gmail = {
    id: "gmail",
    projectId: client.projectId,
    clientId: client.clientId,
    account: null,
    scopes: null,
    status: "client_only",
    connectedAt: null,
  };
  emitConnectors();
  return structuredClone(gmail);
}

/** The browser's file picker for `.json`: the picked file's text, or `null` if closed. */
function pickClientFile(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.style.display = "none";
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return resolve(null);
      // Like Rust's read: too big or unreadable is not a client file.
      if (file.size > MAX_CLIENT_FILE) return reject(new Error(NOT_A_CLIENT));
      file.text().then(resolve, () => reject(new Error(NOT_A_CLIENT)));
    });
    input.addEventListener("cancel", () => {
      input.remove();
      resolve(null);
    });
    document.body.appendChild(input);
    input.click();
  });
}

/** What `?connect=` makes the sign-in fail with, if anything. */
const CONNECT_FAILURES: Record<string, string> = {
  denied: ACCESS_DENIED,
  noscope: NO_GMAIL_SCOPE,
  mismatch: STATE_MISMATCH,
  invalid_client: INVALID_CLIENT,
  timeout: TIMED_OUT,
};

export const mockBackend: Backend = {
  listBots: async () => structuredClone(bots),
  getMessages: async (botId) => structuredClone(conversations.get(botId) ?? []),
  createBot: async (name, image) => {
    const b: Bot = {
      id: crypto.randomUUID(),
      name: name.trim(),
      avatar: { kind: "image", image },
      pinned: false,
      updatedAt: Date.now(),
      preview: "",
      setupState: "pending",
      config: newBotConfig(),
      lastRunAt: null,
      editing: false,
      unread: false,
      tags: [],
      teamId: null,
      teamRole: "",
    };
    bots.splice(bots.filter((b) => b.pinned).length, 0, b);
    conversations.set(b.id, []);
    emitBots();
    enter(b.id, "kind");
    return structuredClone(b);
  },
  sendMessage: async (botId, text) => {
    const teamId = bot(botId).teamId;
    if (teamId && working(teamId, botId) && text.trim().toLowerCase() !== SETUP_COMMAND) {
      // Stepping in: the text goes into the member's current task.
      const message = push(botId, { type: "user", text: text.trim() });
      const l = live.get(teamId)!;
      l.stepIns.set(botId, [...(l.stepIns.get(botId) ?? []), text.trim()]);
      return { ...message };
    }
    if (running.has(botId)) throw new Error(BUSY);
    const message = push(botId, { type: "user", text: text.trim() });
    const step = steps.get(botId);
    if (text.trim().toLowerCase() === SETUP_COMMAND) setupCommand(botId);
    else if (step && (bot(botId).setupState === "pending" || step === "edit")) advance(botId, step, text.trim());
    else if (/ask me|approval/i.test(text)) askPermission(botId, /ask me/i.test(text));
    else {
      const answer = `On it: “${text.trim()}”. (Browser mock, run \`npm run tauri dev\` for Claude.)`;
      maybeRotate(botId, () => {
        gmailNotice(botId);
        reply(botId, answer, () => measure(botId, [...text.trim()].length + [...answer].length));
      });
    }
    return { ...message };
  },
  answerPermission: async (botId, messageId, answer) => {
    const message = conversations.get(botId)?.find((m) => m.id === messageId);
    if (!message || message.type !== "permission") throw new Error(`unknown message ${messageId}`);
    if (message.status !== "pending") throw new Error("This was already answered.");
    const waiting = permissionWaits.get(messageId);
    if (!waiting) {
      message.status = "expired";
      emit(botId, message);
      throw new Error("This request expired: the run already ended.");
    }
    permissionWaits.delete(messageId);
    message.status = answer.type === "allow" ? "approved" : answer.type === "deny" ? "denied" : "answered";
    if (answer.type === "answers") message.answers = answer.answers;
    emit(botId, message);
    waiting(answer);
    return { ...message };
  },
  setComputerControl: async (botId, messageId, control) => {
    const message = conversations.get(botId)?.find((m) => m.id === messageId);
    if (!message || message.type !== "computer") throw new Error(`unknown message ${messageId}`);
    message.control = control;
    emit(botId, message);
    if (control === "agent") reply(botId, "Thanks, I've got it from here. Looking through your accounts now.");
    return { ...message };
  },
  claudeStatus: async (refresh) => {
    await new Promise((r) => setTimeout(r, 300));
    // "Check again" pretends the user signed in meanwhile.
    if (refresh) claude = { state: "ready", subscription: "max", email: "you@example.com" };
    return claude;
  },
  codexStatus: async (refresh) => {
    await new Promise((r) => setTimeout(r, 300));
    if (refresh) codex = codexReady;
    return codex;
  },
  codexModels: async () => {
    failFirstModels("codex");
    return structuredClone(CODEX_MODELS);
  },
  antigravityStatus: async (refresh) => {
    await new Promise((r) => setTimeout(r, 300));
    if (refresh) antigravity = { state: "ready" };
    return antigravity;
  },
  antigravityModels: async () => {
    // `agy models` asks Google's servers.
    await new Promise((r) => setTimeout(r, 600));
    failFirstModels("antigravity");
    return structuredClone(ANTIGRAVITY_MODELS);
  },
  runningBots: async () => [...running.keys()],
  cancelRun: async (botId) => {
    running.get(botId)?.();
    return running.has(botId);
  },
  ensureSetup: async (botId) => {
    if (bot(botId).setupState === "pending" && !steps.has(botId)) enter(botId, "kind");
  },
  answerSetup: async (botId, messageId, answer) => {
    const message = conversations.get(botId)?.find((m) => m.id === messageId);
    const step = steps.get(botId);
    if (!message || !step) throw new Error("This question was already answered.");
    switch (message.type) {
      case "setupChoice":
        if (answer.type !== "choice" || message.selected !== null) throw new Error("This question was already answered.");
        message.selected = answer.option;
        break;
      case "setupSchedule":
        if (answer.type !== "schedule" || message.submitted) throw new Error("This question was already answered.");
        validateSchedule(answer);
        checkDate(answer);
        const { time, days, everyMinutes, date, monthly, notify } = answer;
        Object.assign(message, { time, days, everyMinutes, date, monthly, notify, submitted: true });
        break;
      case "setupFolders":
        if (answer.type !== "folders" || message.submitted) throw new Error("This question was already answered.");
        Object.assign(message, { folders: answer.folders, submitted: true });
        break;
      case "setupReview":
        if (answer.type !== "review" || message.confirmed || message.discarded) throw new Error("This question was already answered.");
        message.config.instructions = answer.instructions;
        if (message.config.schedule && answer.task !== null) message.config.schedule.task = answer.task;
        message.confirmed = true;
        break;
      default:
        throw new Error("This question was already answered.");
    }
    emit(botId, message);
    advance(botId, step, message);
    return { ...message };
  },
  skipSetup: async (botId) => {
    running.get(botId)?.();
    steps.delete(botId);
    bot(botId).setupState = "skipped";
    push(botId, { type: "system", text: `Setup skipped. Type ${SETUP_COMMAND} any time to set me up.` });
  },
  exitSetup: async (botId) => {
    if (steps.get(botId) !== "edit") return;
    running.get(botId)?.();
    discardChanges(botId);
    steps.delete(botId);
    bot(botId).editing = false;
    emitBots();
    push(botId, { type: "system", text: "Setup closed. Nothing changed." });
  },
  redoSetup: async (botId) => {
    if (running.has(botId)) throw new Error(BUSY);
    bot(botId).setupState = "pending";
    emitBots();
    enter(botId, "kind");
  },
  clearChat: async (botId) => {
    if (isTeam(botId)) {
      if (running.has(botId) || live.has(botId)) throw new Error(TEAM_BUSY);
      conversations.set(botId, []);
      team(botId).preview = "";
      clearedListeners.forEach((cb) => cb(botId));
      emitTeams();
      return;
    }
    if (running.has(botId)) throw new Error(BUSY);
    conversations.set(botId, []);
    contextTokens.delete(botId); // the sessions are forgotten (`RESET_SESSIONS`)
    bot(botId).preview = "";
    clearedListeners.forEach((cb) => cb(botId));
    if (bot(botId).setupState === "pending") enter(botId, "kind");
    if (steps.get(botId) === "edit") {
      steps.delete(botId);
      bot(botId).editing = false;
    }
    emitBots();
  },
  deleteBot: async (botId) => {
    if (running.has(botId)) throw new Error(BUSY);
    const teamId = bot(botId).teamId;
    leaveTeam(botId);
    if (teamId) emitTeams();
    bots.splice(bots.indexOf(bot(botId)), 1);
    conversations.delete(botId);
    steps.delete(botId);
    memories.delete(botId);
    emitBots();
  },
  renameBot: async (botId, name) => {
    const b = bot(botId);
    if (!name.trim()) throw new Error("Bot name is required");
    if (name.trim().length > MAX_NAME) throw new Error(`Bot name can be at most ${MAX_NAME} characters`);
    b.name = name.trim();
    emitBots();
    return structuredClone(b);
  },
  updateBotConfig: async (botId, config: AgentConfig) => {
    const b = bot(botId);
    const old = b.config.schedule;
    // Like `update_bot_config`: the feed's search is trimmed, an empty custom one refused.
    config = structuredClone(config);
    const feed = config.schedule?.gmail;
    if (feed) {
      feed.query = feed.query.trim();
      if (!feed.sinceLastRun && feed.query === "") throw new Error(EMPTY_SEARCH);
    }
    if (config.schedule) {
      validateSchedule(config.schedule);
      const s = config.schedule;
      if (!old || old.date !== s.date || old.time !== s.time || old.monthly !== s.monthly) checkDate(s);
    }
    const onlyAi =
      JSON.stringify(withoutAi(b.config)) === JSON.stringify(withoutAi(config)) &&
      JSON.stringify(b.config) !== JSON.stringify(config);
    if (failAiSaves && onlyAi) throw new Error("The bot's settings couldn't be written (mock)");
    if (slowAiSaves && onlyAi) await new Promise((r) => setTimeout(r, 1500));
    // Like `commands::update_bot_config`: a changed Gmail switch shows the line again.
    if (JSON.stringify(b.config.connectors) !== JSON.stringify(config.connectors)) gmailShown.delete(botId);
    b.config = structuredClone(config);
    emitBots();
    return structuredClone(b);
  },
  runNow: async (botId) => {
    if (running.has(botId)) throw new Error(BUSY);
    const b = bot(botId);
    b.lastRunAt = Date.now();
    if (!b.config.schedule) throw new Error("This bot has no scheduled job.");
    // Settings shows the new "Last run" even if the run posts nothing new (TASK-021 review r1).
    emitBots();
    const s = b.config.schedule;
    const job = s.everyMinutes !== null ? `Every ${describeEvery(s.everyMinutes)}` : s.date !== null ? "Scheduled task" : "Daily job";
    const task = b.config.schedule?.task || b.config.description;
    let header = `${job} · Run now`;
    let result = `Here's today's result for: ${task} (Browser mock)`;
    // TASK-021: a job with emails reads them first (A7).
    if (s.gmail) {
      if (gmail?.status !== "connected") {
        push(botId, { type: "system", text: JOB_NOT_CONNECTED });
        if (viewing !== botId) {
          b.unread = true;
          emitBots();
        }
        return;
      }
      const n = mockJobEmails();
      if (n === 0) {
        push(botId, { type: "system", text: NO_EMAILS_MATCHED });
        return;
      }
      const count = n === 1 ? "1 email" : `${n} emails`;
      header = `${job} · Run now · ${count}`;
      result = `Here's today's result for: ${task} (Browser mock, ${count})`;
    }
    push(botId, { type: "system", text: header });
    maybeRotate(botId, () => {
      gmailNotice(botId);
      reply(
        botId,
        result,
        () => {
          measure(botId, [...result].length);
          if (viewing === botId) return;
          b.unread = true;
          emitBots();
        },
        true,
      );
    });
  },
  listTags: async () => sortedTags(),
  createTag: async (name, botId) => {
    const used = tags.map((t) => t.color);
    const color = TAG_COLORS.find((c) => !used.includes(c)) ?? TAG_COLORS[used.length % TAG_COLORS.length];
    const t: Tag = { id: crypto.randomUUID(), name: cleanTagName(name), color };
    if (botId) bot(botId);
    tags.push(t);
    emitTags();
    if (botId) {
      bot(botId).tags.push(t.id);
      emitBots();
    }
    return { ...t };
  },
  renameTag: async (tagId, name) => {
    tag(tagId).name = cleanTagName(name, tagId);
    emitTags();
  },
  setTagColor: async (tagId, color) => {
    if (!(TAG_COLORS as readonly string[]).includes(color)) throw new Error(`unknown tag color ${color}`);
    tag(tagId).color = color;
    emitTags();
  },
  deleteTag: async (tagId) => {
    tags.splice(tags.indexOf(tag(tagId)), 1);
    bots.forEach((b) => (b.tags = b.tags.filter((id) => id !== tagId)));
    emitTags();
    emitBots();
  },
  setBotTag: async (botId, tagId, on) => {
    const b = bot(botId);
    tag(tagId);
    if (on === b.tags.includes(tagId)) return;
    b.tags = on ? [...b.tags, tagId] : b.tags.filter((id) => id !== tagId);
    emitBots();
  },
  setViewing: async (botId) => {
    viewing = botId;
    if (botId && isTeam(botId)) {
      if (team(botId).unread) {
        team(botId).unread = false;
        emitTeams();
      }
      return;
    }
    if (botId && bot(botId).unread) {
      bot(botId).unread = false;
      emitBots();
    }
  },
  getAppSettings: async () => ({ ...appSettings }),
  updateAppSettings: async (settings) => {
    const defaultModel = settings.defaultModel.trim();
    if (!defaultModel) throw new Error("Choose a model");
    const codexModel = settings.codexModel?.trim() || null;
    const antigravityModel = settings.antigravityModel?.trim() || null;
    const memoryRotateTokens = settings.memoryRotateTokens ?? DEFAULT_APP_SETTINGS.memoryRotateTokens;
    if (!ROTATE_CHOICES.some((c) => c.tokens === memoryRotateTokens)) throw new Error(ROTATE_INVALID);
    appSettings = { ...settings, defaultModel, codexModel, antigravityModel, memoryRotateTokens };
    settingsListeners.forEach((cb) => cb({ ...appSettings }));
    return { ...appSettings };
  },
  getSidebarTag: async () => sidebarTag,
  setSidebarTag: async (tagId) => {
    sidebarTag = tagId;
  },
  listTeams: async () => listTeams(),
  createTeam: async (input) => {
    const name = cleanTeamName(input.name);
    checkColor(input.color);
    const lead = teamBot(input.leadName, input.leadImage, input.purpose, input.instructions);
    // Check the existing bots before changing anything.
    for (const m of input.members) {
      if (m.botId) {
        const b = bot(m.botId);
        const other = b.teamId ? team(b.teamId) : null;
        if (other?.leadId === b.id) throw new Error(`${b.name} is ${other.name}'s orchestrator and can't move.`);
        if (other && live.has(other.id)) throw new Error(`${b.name} is working in ${other.name}. Wait for it to finish.`);
      } else if (!m.name.trim()) throw new Error("Bot name is required");
    }
    addBot(lead);
    const t: Team = {
      id: crypto.randomUUID(),
      name,
      purpose: input.purpose.trim(),
      color: input.color,
      leadId: lead.id,
      mode: input.mode,
      flow: { nodes: [], skipUnneeded: input.flow.skipUnneeded },
      collapsed: false,
      updatedAt: Date.now(),
      preview: "",
      unread: false,
      members: [],
      activity: null,
    };
    teams.push(t);
    conversations.set(t.id, []);
    lead.teamId = t.id;
    const ids = new Map<string, string>();
    for (const m of input.members) {
      if (m.botId) {
        joinTeam(t.id, m.botId, m.role.trim() ? m.role : null);
        ids.set(m.key, m.botId);
      } else {
        const b = teamBot(m.name, m.image ?? "bot01", m.role, "");
        addBot(b);
        joinTeam(t.id, b.id, m.role);
        ids.set(m.key, b.id);
      }
    }
    t.flow.nodes = structuredClone(input.flow.nodes).map((n) => ({ ...n, memberId: ids.get(n.memberId) ?? "" }));
    normalizeFlow(t);
    return teamChanged(t.id);
  },
  updateTeam: async (teamId, info) => {
    const t = team(teamId);
    const name = cleanTeamName(info.name);
    checkColor(info.color);
    Object.assign(t, { name, purpose: info.purpose.trim(), color: info.color, mode: info.mode, flow: structuredClone(info.flow) });
    normalizeFlow(t);
    return teamChanged(teamId);
  },
  setTeamCollapsed: async (teamId, collapsed) => {
    team(teamId).collapsed = collapsed;
    emitTeams();
  },
  addTeamMember: async (teamId, botId, role) => {
    team(teamId);
    const old = bot(botId).teamId;
    joinTeam(teamId, botId, role ?? null);
    if (old && old !== teamId) emitTeams();
    return teamChanged(teamId);
  },
  createTeamMember: async (teamId, name, image, role) => {
    team(teamId);
    const b = teamBot(name, image, role, "");
    addBot(b);
    joinTeam(teamId, b.id, role);
    teamChanged(teamId);
    return structuredClone(b);
  },
  setMemberRole: async (botId, role) => {
    bot(botId).teamRole = role.trim();
    emitBots();
  },
  removeTeamMember: async (teamId, botId) => {
    if (bot(botId).teamId !== teamId) throw new Error("This bot isn't in the team.");
    leaveTeam(botId);
    return teamChanged(teamId);
  },
  makeLead: async (teamId, botId) => {
    if (live.has(teamId)) throw new Error(TEAM_BUSY);
    const t = team(teamId);
    if (!t.members.includes(botId)) throw new Error("Only a member of the team can be its orchestrator.");
    t.members = [...t.members.filter((m) => m !== botId), t.leadId];
    t.leadId = botId;
    normalizeFlow(t);
    return teamChanged(teamId);
  },
  disbandTeam: async (teamId) => {
    if (live.has(teamId) || running.has(teamId)) throw new Error(TEAM_BUSY);
    const t = team(teamId);
    // The team chat moves to the orchestrator's chat.
    const lead = conversations.get(t.leadId) ?? [];
    conversations.set(t.leadId, [...lead, ...(conversations.get(teamId) ?? [])].sort((a, b) => a.createdAt - b.createdAt));
    conversations.delete(teamId);
    for (const b of bots) if (b.teamId === teamId) Object.assign(b, { teamId: null, teamRole: "" });
    teams.splice(teams.indexOf(t), 1);
    push(t.leadId, { type: "system", text: `${t.name} was disbanded. Its chat is above.` });
    clearedListeners.forEach((cb) => cb(teamId));
    emitBots();
    emitTeams();
  },
  sendTeamMessage: async (teamId, text, memberId) => {
    const clean = text.trim();
    if (!clean) throw new Error("Message is empty");
    const t = team(teamId);
    if (!memberId) {
      if (running.has(teamId) || live.has(teamId)) throw new Error(TEAM_BUSY);
      const message = push(teamId, { type: "user", text: clean });
      runTeam(teamId, clean);
      return structuredClone(message);
    }
    if (!t.members.includes(memberId)) throw new Error("That bot isn't a member of this team.");
    const member = bot(memberId);
    const ask = stripMention(clean, member.name);
    if (working(teamId, memberId)) {
      const message = push(teamId, { type: "user", text: clean });
      push(memberId, { type: "user", text: ask });
      const l = live.get(teamId)!;
      l.stepIns.set(memberId, [...(l.stepIns.get(memberId) ?? []), ask]);
      push(teamId, { type: "system", text: `${member.name} will use this in its current task` });
      return structuredClone(message);
    }
    if (running.has(memberId)) throw new Error(`${member.name} is busy. Wait for it to finish, or stop it.`);
    const message = push(teamId, { type: "user", text: clean });
    push(memberId, { type: "user", text: ask });
    runDirect(teamId, member, ask);
    return structuredClone(message);
  },
  pauseTeam: async (teamId, paused) => {
    const l = live.get(teamId);
    if (!l) throw new Error(NOT_RUNNING);
    l.paused = paused;
    saveCard(l);
    if (!paused) pump(l);
    emitTeams();
  },
  editTeamPlan: async (teamId, edits: PlanEdit[]) => {
    const l = live.get(teamId);
    if (!l) throw new Error(NOT_RUNNING);
    const t = team(teamId);
    for (const edit of edits) {
      const task = l.card.tasks.find((x) => x.id === edit.taskId);
      // Only tasks that haven't started can change.
      if (!task || task.status !== "waiting" || task.run > 0) continue;
      if (edit.remove) {
        l.card.tasks = l.card.tasks.filter((x) => x !== task);
        for (const other of l.card.tasks) other.after = other.after.filter((a) => a !== task.id);
        continue;
      }
      if (edit.title.trim()) task.title = edit.title.trim();
      if (edit.brief.trim()) task.brief = edit.brief.trim();
      if (edit.memberId && t.members.includes(edit.memberId)) {
        task.memberId = edit.memberId;
        task.memberName = bot(edit.memberId).name;
      }
    }
    pump(l);
    saveCard(l);
    emitTeams();
  },
  answerTeamTask: async (teamId, taskId, action: TaskAction) => {
    const l = live.get(teamId);
    if (!l) throw new Error(NOT_RUNNING);
    const task = l.card.tasks.find((x) => x.id === taskId);
    if (!task) throw new Error(`unknown task ${taskId}`);
    if (action === "stop") return stopRun(l);
    if (action === "skip") {
      task.status = "skipped";
      task.detail = "Skipped";
    } else {
      task.status = "waiting";
      task.run = Math.max(0, task.run - 1);
    }
    pump(l);
    saveCard(l);
    emitTeams();
  },
  onTeams: (cb) => {
    teamListeners.add(cb);
    return () => teamListeners.delete(cb);
  },
  pickFolder: async () => prompt("Folder path (browser mock)") || null,
  exportBot: async (botId, name) => {
    download(exportFileName(name, "agent"), kbotFile({ kind: "agent", agent: agentFile(bot(botId)) }));
    return true;
  },
  exportTeam: async (teamId, name) => {
    const t = team(teamId);
    const keys = new Map(t.members.map((id, i) => [id, `member-${i + 1}`]));
    const nodes = t.flow.nodes.filter((n) => keys.has(n.memberId)).map((n) => ({ ...structuredClone(n), memberId: keys.get(n.memberId)! }));
    download(
      exportFileName(name, "team"),
      kbotFile({
        kind: "team",
        team: {
          name: t.name,
          purpose: t.purpose,
          color: t.color,
          mode: t.mode,
          flow: { ...t.flow, nodes },
          lead: agentFile(bot(t.leadId)),
          members: t.members.map((id) => ({ key: keys.get(id)!, role: bot(id).teamRole, agent: agentFile(bot(id)) })),
        },
      }),
    );
    return true;
  },
  pickImport: async () => {
    const text = await pickText();
    return text === null ? null : { file: parseKbot(text), missingFolders: [] };
  },
  importKbot: async (file) => importFile(structuredClone(file)),
  onBots: (cb) => {
    botListeners.add(cb);
    return () => botListeners.delete(cb);
  },
  onTags: (cb) => {
    tagListeners.add(cb);
    return () => tagListeners.delete(cb);
  },
  onMessage: (cb) => {
    messageListeners.add(cb);
    return () => messageListeners.delete(cb);
  },
  onCleared: (cb) => {
    clearedListeners.add(cb);
    return () => clearedListeners.delete(cb);
  },
  onRun: (cb) => {
    runListeners.add(cb);
    return () => runListeners.delete(cb);
  },
  onClaudeStatus: () => () => {},
  onCodexStatus: () => () => {},
  onAntigravityStatus: () => () => {},
  onAppSettings: (cb) => {
    settingsListeners.add(cb);
    return () => settingsListeners.delete(cb);
  },
  botMemory: async (botId) => memoryView(botId),
  addMemoryItem: async (botId, kind, text, pinned) => {
    await memoryWriteDelay();
    const b = bot(botId);
    checkMemoryKind(kind);
    const clean = cleanFact(text);
    const m = memoryOf(botId);
    const active = m.items.filter((i) => !i.archived);
    if (active.length >= MEMORY_LIMITS.items) throw new Error(tooMany(b.name));
    if (pinned && active.filter((i) => i.pinned).length >= MEMORY_LIMITS.pinned) throw new Error(PIN_LIMIT);
    const now = Date.now();
    const item: MemoryItem = {
      id: crypto.randomUUID(),
      kind,
      text: clean,
      source: "user",
      pinned: !!pinned,
      importance: 2,
      createdAt: now,
      updatedAt: now,
    };
    snapshotMemory(m);
    m.items.push({ ...item, archived: false });
    memoryChanged(botId);
    return structuredClone(item);
  },
  updateMemoryItem: async (botId, itemId, patch, expectedVersion) => {
    await memoryWriteDelay();
    const m = memoryOf(botId);
    const item = activeItem(botId, itemId);
    checkVersion(m, expectedVersion);
    if (patch.kind !== undefined) checkMemoryKind(patch.kind);
    const text = patch.text !== undefined ? cleanFact(patch.text) : item.text;
    const kind = patch.kind ?? item.kind;
    const pinned = patch.pinned ?? item.pinned;
    if (text === item.text && kind === item.kind && pinned === item.pinned) return memoryView(botId);
    if (pinned && !item.pinned && m.items.filter((i) => !i.archived && i.pinned).length >= MEMORY_LIMITS.pinned) {
      throw new Error(PIN_LIMIT);
    }
    snapshotMemory(m);
    if (text !== item.text) item.source = "user";
    Object.assign(item, { text, kind, pinned, updatedAt: Date.now() });
    memoryChanged(botId);
    return memoryView(botId);
  },
  deleteMemoryItem: async (botId, itemId) => {
    await memoryWriteDelay();
    const item = activeItem(botId, itemId);
    // Archived ones move to the end, so the oldest archived are purged first.
    const m = memoryOf(botId);
    snapshotMemory(m);
    m.items.splice(m.items.indexOf(item), 1);
    m.items.push(Object.assign(item, { archived: true, updatedAt: Date.now() }));
    purgeArchived(m);
    memoryChanged(botId);
    return memoryView(botId);
  },
  setMemorySummary: async (botId, summary, expectedVersion) => {
    await memoryWriteDelay();
    const m = memoryOf(botId);
    checkVersion(m, expectedVersion);
    const clean = cleanSummary(summary);
    if (clean !== m.summary) {
      snapshotMemory(m);
      m.summary = clean;
      memoryChanged(botId);
    }
    return memoryView(botId);
  },
  forgetMemory: async (botId) => {
    const m = memoryOf(botId);
    if (query.get("forget") === "fail") throw new Error("Fake forget failed");
    m.summary = "";
    m.items = [];
    m.revisions = []; // Forget is for good: nothing to undo.
    const said = (conversations.get(botId) ?? []).filter((msg) => msg.type === "user" || msg.type === "agent");
    if (said.length) m.watermarkAt = Math.max(...said.map((msg) => msg.createdAt));
    memoryChanged(botId);
  },
  flushMemory: async (botId) => mockFlush(botId),
  undoMemory: async (botId, expectedVersion) => {
    await memoryWriteDelay();
    const m = memoryOf(botId);
    checkVersion(m, expectedVersion);
    const target = undoTarget(m);
    if (!target) throw new Error(NOTHING_TO_UNDO);
    m.revisions.splice(m.revisions.indexOf(target), 1);
    snapshotMemory(m, "undo");
    const now = Date.now();
    m.summary = target.summary;
    for (const item of m.items) {
      if (!item.archived && !target.items.some((i) => i.id === item.id)) Object.assign(item, { archived: true, updatedAt: now });
    }
    for (const saved of target.items) {
      const at = m.items.findIndex((i) => i.id === saved.id);
      const back = { ...structuredClone(saved), archived: false };
      if (at >= 0) m.items[at] = back;
      else m.items.push(back);
    }
    purgeArchived(m);
    memoryChanged(botId);
    return memoryView(botId);
  },
  remember: async (botId, text) => {
    const b = bot(botId);
    if (!b.config.memory) throw new Error(memoryOff(b.name));
    const item = await mockBackend.addMemoryItem(botId, "fact", text);
    push(botId, { type: "system", text: remembered(item.text) });
    return item;
  },
  onMemory: (cb) => {
    memoryListeners.add(cb);
    return () => memoryListeners.delete(cb);
  },
  onOpenSettings: () => () => {},
  connectors: async () => connectorList(),
  importGoogleClient: async (json) => importClientText(json),
  importGoogleClientFile: async () => {
    const text = await pickClientFile();
    return text === null ? null : importClientText(text);
  },
  openConnectorHelp: async (topic) => {
    if (!isHelpTopic(topic)) throw new Error(UNKNOWN_HELP_TOPIC);
    window.open(HELP_URLS[topic], "_blank", "noopener");
  },
  connectGmail: async () => {
    if (!gmail) throw new Error(NO_CLIENT);
    stopWaitingConnect();
    return new Promise<ConnectResult>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (waitingConnect !== me) return;
          waitingConnect = null;
          const failure = connectMode ? CONNECT_FAILURES[connectMode] : undefined;
          if (failure) return reject(new Error(failure));
          if (failKeychain) return reject(new Error(keychainSave(FAKE_KEYCHAIN_ERROR)));
          if (!gmail) return reject(new Error(CANCELLED));
          gmail = { ...gmail, account: "test@example.com", scopes: GMAIL_SCOPE, status: "connected", connectedAt: Date.now() };
          emitConnectors();
          resolve({ account: "test@example.com", status: "connected" });
        },
        connectMode === "slow" ? 60_000 : 1500,
      );
      const me = {
        cancel: () => {
          clearTimeout(timer);
          reject(new Error(CANCELLED));
        },
      };
      waitingConnect = me;
    });
  },
  cancelConnect: async () => stopWaitingConnect(),
  disconnectGmail: async () => {
    stopWaitingConnect();
    if (!gmail) throw new Error(NO_CLIENT);
    gmail = { ...gmail, account: null, scopes: null, status: "client_only", connectedAt: null };
    emitConnectors();
    return structuredClone(gmail);
  },
  removeGoogleClient: async () => {
    stopWaitingConnect();
    gmail = null;
    gmailPermissionsSaved = {};
    emitConnectors();
  },
  onConnectors: (cb) => {
    connectorListeners.add(cb);
    return () => connectorListeners.delete(cb);
  },
  gmailPermissions: async () => withDefaults(gmailPermissionsSaved),
  setGmailPermission: async (tool, permission) => {
    if (!isGmailTool(tool)) throw new Error(unknownTool(tool));
    if (!gmail) throw new Error(NO_CLIENT);
    gmailPermissionsSaved = withDefaults({ ...gmailPermissionsSaved, [tool]: permission });
    return { ...gmailPermissionsSaved };
  },
};

/**
 * `?seed=memory` (TASK-006, plan A.8): one ready chat bot "Memo" with memory
 * on, two messages and a summary plus 5 facts (version 5, updated 5 min ago,
 * nothing to undo).
 */
function seedMemory() {
  const now = Date.now();
  const at = now - 5 * 60_000;
  const memo: Bot = {
    id: crypto.randomUUID(),
    name: "Memo",
    avatar: { kind: "image", image: BOT_IMAGES[0] },
    pinned: false,
    updatedAt: at,
    preview: "",
    setupState: "done",
    config: { ...newBotConfig(), description: "Helps with the Q1 delivery plan." },
    lastRunAt: null,
    editing: false,
    unread: false,
    tags: [],
    teamId: null,
    teamRole: "",
  };
  addBot(memo);
  push(memo.id, { type: "user", text: "What should I work on today?" });
  push(memo.id, { type: "agent", text: "Start with the Q1 budget figures: they're due Friday." });
  const fact = (kind: MemoryKind, text: string, source: "user" | "auto", pinned: boolean, importance: 1 | 2 | 3, k: number) => ({
    id: crypto.randomUUID(),
    kind,
    text,
    source,
    pinned,
    importance,
    createdAt: at - k * 1000,
    updatedAt: at - k * 1000,
    archived: false,
  });
  memories.set(memo.id, {
    summary: "User is preparing the Q1 delivery plan for project X. Last session: agreed on 3 milestones, waiting on budget figures.",
    version: 5,
    watermarkAt: at,
    updatedAt: at,
    items: [
      fact("preference", "Answer in Vietnamese, keep it short.", "user", true, 2, 1),
      fact("profile", "Works on project X with a team of 5.", "user", false, 2, 2),
      fact("fact", "Team lead is An.", "auto", false, 2, 3),
      fact("decision", "Use Postgres for the reporting DB.", "auto", false, 2, 4),
      fact("task", "Send the Q1 budget figures by Friday.", "auto", false, 3, 5),
    ],
    revisions: [],
  });
  emitBots();
}

if (query.get("seed") === "memory") seedMemory();
