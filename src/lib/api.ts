// The only place the UI talks to Rust. Commands live in
// src-tauri/src/commands.rs, events in src-tauri/src/events.rs.
//
// Outside Tauri (plain `npm run dev` in a browser) an in-memory mock backend
// is used, so the UI can be iterated on without a Rust build.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { mockBackend } from "./mockBackend";
import type {
  AgentConfig,
  AppSettings,
  Bot,
  BotImage,
  ClaudeStatus,
  AntigravityModels,
  AntigravityStatus,
  CodexModels,
  CodexStatus,
  ConnectResult,
  Connector,
  Control,
  HelpTopic,
  Imported,
  ImportPreview,
  KbotFile,
  Memory,
  MemoryEvent,
  MemoryItem,
  MemoryItemPatch,
  MemoryKind,
  Message,
  MessageEvent,
  NewTeam,
  PermissionAnswer,
  PlanEdit,
  RunEvent,
  SetupAnswer,
  Tag,
  TaskAction,
  Team,
  TeamInfo,
  ToolPermission,
} from "./types";
import { exportFileName } from "./types";

export interface Backend {
  listBots(): Promise<Bot[]>;
  getMessages(botId: string): Promise<Message[]>;
  createBot(name: string, image: BotImage): Promise<Bot>;
  sendMessage(botId: string, text: string): Promise<Message>;
  setComputerControl(botId: string, messageId: string, control: Control): Promise<Message>;
  answerPermission(botId: string, messageId: string, answer: PermissionAnswer): Promise<Message>;
  /** `refresh` skips the 10-minute cache ("Check again"). */
  claudeStatus(refresh: boolean): Promise<ClaudeStatus>;
  /** Like `claudeStatus`, for the Codex CLI. */
  codexStatus(refresh: boolean): Promise<CodexStatus>;
  codexModels(): Promise<CodexModels>;
  /** Like `claudeStatus`, for the Antigravity CLI (`agy`). */
  antigravityStatus(refresh: boolean): Promise<AntigravityStatus>;
  /** Asks `agy models`, which can take a few seconds. */
  antigravityModels(): Promise<AntigravityModels>;
  runningBots(): Promise<string[]>;
  cancelRun(botId: string): Promise<boolean>;
  ensureSetup(botId: string): Promise<void>;
  answerSetup(botId: string, messageId: string, answer: SetupAnswer): Promise<Message>;
  skipSetup(botId: string): Promise<void>;
  /** Leaves `/setup` on a set-up bot without saving. */
  exitSetup(botId: string): Promise<void>;
  redoSetup(botId: string): Promise<void>;
  /** Deletes the bot's chat history; a bot still being set up starts setup over. */
  clearChat(botId: string): Promise<void>;
  /** Deletes the bot with its history and settings. */
  deleteBot(botId: string): Promise<void>;
  updateBotConfig(botId: string, config: AgentConfig): Promise<Bot>;
  renameBot(botId: string, name: string): Promise<Bot>;
  runNow(botId: string): Promise<void>;
  listTags(): Promise<Tag[]>;
  /** With `botId`, the new tag also goes on that bot. */
  createTag(name: string, botId?: string): Promise<Tag>;
  renameTag(tagId: string, name: string): Promise<void>;
  setTagColor(tagId: string, color: string): Promise<void>;
  /** Deletes the tag and takes it off every bot. */
  deleteTag(tagId: string): Promise<void>;
  setBotTag(botId: string, tagId: string, on: boolean): Promise<void>;
  /** The chat on screen while the window is focused, else null; it is marked read. */
  setViewing(botId: string | null): Promise<void>;
  getAppSettings(): Promise<AppSettings>;
  updateAppSettings(settings: AppSettings): Promise<AppSettings>;
  /** The tag chip picked under Search, kept across launches; null = "All". */
  getSidebarTag(): Promise<string | null>;
  setSidebarTag(tagId: string | null): Promise<void>;
  listTeams(): Promise<Team[]>;
  createTeam(team: NewTeam): Promise<Team>;
  updateTeam(teamId: string, info: TeamInfo): Promise<Team>;
  setTeamCollapsed(teamId: string, collapsed: boolean): Promise<void>;
  /** "Add existing bot" / "Move to team ›": moves it from another team. */
  addTeamMember(teamId: string, botId: string, role?: string): Promise<Team>;
  createTeamMember(teamId: string, name: string, image: BotImage, role: string): Promise<Bot>;
  setMemberRole(botId: string, role: string): Promise<void>;
  removeTeamMember(teamId: string, botId: string): Promise<Team>;
  makeLead(teamId: string, botId: string): Promise<Team>;
  /** Members become bots of their own; the team chat moves to the orchestrator's chat. */
  disbandTeam(teamId: string): Promise<void>;
  /** With `memberId`, an @mention that one member answers. */
  sendTeamMessage(teamId: string, text: string, memberId?: string): Promise<Message>;
  pauseTeam(teamId: string, paused: boolean): Promise<void>;
  editTeamPlan(teamId: string, edits: PlanEdit[]): Promise<void>;
  answerTeamTask(teamId: string, taskId: string, action: TaskAction): Promise<void>;
  /** Native folder picker; null when cancelled. */
  pickFolder(): Promise<string | null>;
  /** Saves the bot as a shareable .json file; false when the save dialog was cancelled. */
  exportBot(botId: string, name: string): Promise<boolean>;
  /** Saves the team, its orchestrator, members, roles and flow as a .json file. */
  exportTeam(teamId: string, name: string): Promise<boolean>;
  /** Picks an exported file and reads it; null when cancelled. Rejects on a file that isn't one. */
  pickImport(): Promise<ImportPreview | null>;
  /** Makes new bots (and a team) from a file read by `pickImport`. */
  importKbot(file: KbotFile): Promise<Imported>;
  /** A bot's memory: summary and active facts (`unknown bot` for a team id). */
  botMemory(botId: string): Promise<Memory>;
  /** Adds a fact the user typed (`source: "user"`). */
  addMemoryItem(botId: string, kind: MemoryKind, text: string, pinned?: boolean): Promise<MemoryItem>;
  /**
   * Changes a fact's text, kind and/or pin; returns memory after the change
   * (TASK-011). Rejects with `MEMORY_CHANGED` if `expectedVersion` is stale.
   */
  updateMemoryItem(botId: string, itemId: string, patch: MemoryItemPatch, expectedVersion?: number): Promise<Memory>;
  /** Removes a fact from memory (archived for undo); returns memory after it (TASK-011). */
  deleteMemoryItem(botId: string, itemId: string): Promise<Memory>;
  /** Replaces the summary (`""` clears it); rejects with `MEMORY_CHANGED` if `expectedVersion` is stale. */
  setMemorySummary(botId: string, summary: string, expectedVersion?: number): Promise<Memory>;
  /** Empties the memory (summary and all facts) for good: no undo. */
  forgetMemory(botId: string): Promise<void>;
  /**
   * Folds every message not in memory yet into it now and waits (at most
   * 60 s). Resolves without a call when memory is off or nothing is pending;
   * rejects with `Couldn't update memory: {reason}`. TASK-006 uses it for
   * "Update now" and before Clear History.
   */
  flushMemory(botId: string): Promise<void>;
  /**
   * Undo (TASK-006): memory as it was before the latest change (any: an
   * edit, `/remember`, Update now, an automatic update), one step further
   * back on each call, up to 10. Rejects `Nothing to undo.` or, with a stale
   * `expectedVersion`, `MEMORY_CHANGED`. The watermark doesn't move back.
   */
  undoMemory(botId: string, expectedVersion?: number): Promise<Memory>;
  /**
   * `/remember <text>` (TASK-006): adds a `user` fact of kind `fact` and
   * posts the chat note "Remembered: {text}" (the stored text). Rejects when
   * the bot's saved config has memory off, over 300 chars or at 60 facts.
   */
  remember(botId: string, text: string): Promise<MemoryItem>;
  /** A bot's memory changed (`kbot://memory`). */
  onMemory(cb: (e: MemoryEvent) => void): () => void;
  onBots(cb: (bots: Bot[]) => void): () => void;
  /** All teams, with what running ones are doing (`kbot://teams`). */
  onTeams(cb: (teams: Team[]) => void): () => void;
  /** All tags, after one is added, renamed, recolored or deleted (`kbot://tags`). */
  onTags(cb: (tags: Tag[]) => void): () => void;
  onMessage(cb: (e: MessageEvent) => void): () => void;
  /** A bot's chat history was cleared (`kbot://cleared`). */
  onCleared(cb: (botId: string) => void): () => void;
  onRun(cb: (e: RunEvent) => void): () => void;
  onClaudeStatus(cb: (status: ClaudeStatus) => void): () => void;
  onCodexStatus(cb: (status: CodexStatus) => void): () => void;
  onAntigravityStatus(cb: (status: AntigravityStatus) => void): () => void;
  /** Kbot > Settings… were saved (`kbot://settings`). */
  onAppSettings(cb: (settings: AppSettings) => void): () => void;
  /** Kbot > Settings… in the macOS menu bar (`kbot://open-settings`). */
  onOpenSettings(cb: () => void): () => void;
  // Connectors (TASK-018). Error texts are in `src/lib/connectors.ts`.
  /** The Gmail connector: `[]` when no Google client is imported, else one. */
  connectors(): Promise<Connector[]>;
  /**
   * Checks and saves a Google client file's text; resolves `client_only`.
   * Replaces an existing client, disconnecting Gmail first. Rejects with
   * `NOT_A_CLIENT`, `WEB_CLIENT` or `Couldn't save to the keychain: …`;
   * nothing changes then.
   */
  importGoogleClient(json: string): Promise<Connector>;
  /**
   * "Import client JSON…" / "Change…" (TASK-019): picks a `.json` file in the
   * system file dialog and imports it like `importGoogleClient`; the file is
   * read in Rust, so the client secret never reaches the webview. Resolves
   * `null` when the dialog was closed without a file (nothing changes).
   * Rejects like `importGoogleClient`; a file that is too big, not UTF-8 or
   * unreadable rejects `NOT_A_CLIENT`.
   */
  importGoogleClientFile(): Promise<Connector | null>;
  /**
   * Opens a help page in the system browser (TASK-019): `setup` →
   * README `#connect-gmail`, `publish` → `#publish-your-app`, `search` →
   * Google's Gmail search help (TASK-021). Rejects
   * `Unknown help topic` for anything else, or `Couldn't open your browser: …`.
   */
  openConnectorHelp(topic: HelpTopic): Promise<void>;
  /**
   * Signs in to Gmail in the system browser and waits (at most 5 minutes).
   * A second call cancels a waiting one. Rejects with `NO_CLIENT`,
   * `CANCELLED`, `TIMED_OUT`, `STATE_MISMATCH`, `ACCESS_DENIED`,
   * `NO_GMAIL_SCOPE`, `INVALID_CLIENT`, `GMAIL_API_OFF`, `OFFLINE`,
   * `Couldn't save to the keychain: …` or `Google returned an error: …`;
   * nothing is saved then. If a failed or cancelled attempt can't put the
   * saved sign-in back, it rejects `Kbot couldn't undo a change to Gmail (…).
   * It will try again before the next change.` instead; import, disconnect
   * and remove can reject the same way, and while that undo still fails.
   */
  connectGmail(): Promise<ConnectResult>;
  /** Cancels a waiting `connectGmail` (it rejects `CANCELLED`); whether one was waiting. */
  cancelConnect(): Promise<boolean>;
  /**
   * Forgets the sign-in (also at Google, if reachable) and keeps the client:
   * `client_only`. Rejects `NO_CLIENT` with nothing imported, or
   * `Couldn't remove from the keychain: …`.
   */
  disconnectGmail(): Promise<Connector>;
  /** Disconnects if needed, then deletes the client. Rejects `Couldn't remove from the keychain: …`. */
  removeGoogleClient(): Promise<void>;
  /** The connector list after every change (`kbot://connectors`). */
  onConnectors(cb: (connectors: Connector[]) => void): () => void;
  /**
   * What bots may do with each Gmail tool (TASK-024): every tool of
   * `GMAIL_TOOL_ROWS` once, `allow` when nothing is saved.
   */
  gmailPermissions(): Promise<Record<string, ToolPermission>>;
  /**
   * Saves one Gmail tool's permission and resolves the whole map. Rejects
   * `NO_CLIENT` with nothing imported, or `Unknown Gmail tool: {tool}`.
   */
  setGmailPermission(tool: string, permission: ToolPermission): Promise<Record<string, ToolPermission>>;
}

export const isTauri = "__TAURI_INTERNALS__" in window;

function subscribe<T>(event: string, cb: (payload: T) => void): () => void {
  const unlisten = listen<T>(event, (e) => cb(e.payload));
  return () => void unlisten.then((off) => off());
}

const KBOT_FILES = { name: "Kbot agent or team", extensions: ["json"] };

const tauriBackend: Backend = {
  listBots: () => invoke("list_bots"),
  getMessages: (botId) => invoke("get_messages", { botId }),
  createBot: (name, image) => invoke("create_bot", { name, image }),
  sendMessage: (botId, text) => invoke("send_message", { botId, text }),
  setComputerControl: (botId, messageId, control) =>
    invoke("set_computer_control", { botId, messageId, control }),
  answerPermission: (botId, messageId, answer) => invoke("answer_permission", { botId, messageId, answer }),
  claudeStatus: (refresh) => invoke("claude_status", { refresh }),
  codexStatus: (refresh) => invoke("codex_status", { refresh }),
  codexModels: () => invoke("codex_models"),
  antigravityStatus: (refresh) => invoke("antigravity_status", { refresh }),
  antigravityModels: () => invoke("antigravity_models"),
  runningBots: () => invoke("running_bots"),
  cancelRun: (botId) => invoke("cancel_run", { botId }),
  ensureSetup: (botId) => invoke("ensure_setup", { botId }),
  answerSetup: (botId, messageId, answer) => invoke("answer_setup", { botId, messageId, answer }),
  skipSetup: (botId) => invoke("skip_setup", { botId }),
  exitSetup: (botId) => invoke("exit_setup", { botId }),
  redoSetup: (botId) => invoke("redo_setup", { botId }),
  clearChat: (botId) => invoke("clear_chat", { botId }),
  deleteBot: (botId) => invoke("delete_bot", { botId }),
  updateBotConfig: (botId, config) => invoke("update_bot_config", { botId, config }),
  renameBot: (botId, name) => invoke("rename_bot", { botId, name }),
  runNow: (botId) => invoke("run_now", { botId }),
  listTags: () => invoke("list_tags"),
  createTag: (name, botId) => invoke("create_tag", { name, botId: botId ?? null }),
  renameTag: (tagId, name) => invoke("rename_tag", { tagId, name }),
  setTagColor: (tagId, color) => invoke("set_tag_color", { tagId, color }),
  deleteTag: (tagId) => invoke("delete_tag", { tagId }),
  setBotTag: (botId, tagId, on) => invoke("set_bot_tag", { botId, tagId, on }),
  setViewing: (botId) => invoke("set_viewing", { botId }),
  getAppSettings: () => invoke("get_app_settings"),
  updateAppSettings: (settings) => invoke("update_app_settings", { settings }),
  getSidebarTag: () => invoke("get_sidebar_tag"),
  setSidebarTag: (tagId) => invoke("set_sidebar_tag", { tagId }),
  listTeams: () => invoke("list_teams"),
  createTeam: (team) => invoke("create_team", { team }),
  updateTeam: (teamId, info) => invoke("update_team", { teamId, info }),
  setTeamCollapsed: (teamId, collapsed) => invoke("set_team_collapsed", { teamId, collapsed }),
  addTeamMember: (teamId, botId, role) => invoke("add_team_member", { teamId, botId, role: role ?? null }),
  createTeamMember: (teamId, name, image, role) => invoke("create_team_member", { teamId, name, image, role }),
  setMemberRole: (botId, role) => invoke("set_member_role", { botId, role }),
  removeTeamMember: (teamId, botId) => invoke("remove_team_member", { teamId, botId }),
  makeLead: (teamId, botId) => invoke("make_lead", { teamId, botId }),
  disbandTeam: (teamId) => invoke("disband_team", { teamId }),
  sendTeamMessage: (teamId, text, memberId) => invoke("send_team_message", { teamId, text, memberId: memberId ?? null }),
  pauseTeam: (teamId, paused) => invoke("pause_team", { teamId, paused }),
  editTeamPlan: (teamId, edits) => invoke("edit_team_plan", { teamId, edits }),
  answerTeamTask: (teamId, taskId, action) => invoke("answer_team_task", { teamId, taskId, action }),
  pickFolder: async () => {
    const picked = await open({ directory: true, multiple: false });
    return typeof picked === "string" ? picked : null;
  },
  exportBot: async (botId, name) => {
    const path = await save({ defaultPath: exportFileName(name, "agent"), filters: [KBOT_FILES] });
    if (!path) return false;
    await invoke("export_bot", { botId, path });
    return true;
  },
  exportTeam: async (teamId, name) => {
    const path = await save({ defaultPath: exportFileName(name, "team"), filters: [KBOT_FILES] });
    if (!path) return false;
    await invoke("export_team", { teamId, path });
    return true;
  },
  pickImport: async () => {
    const path = await open({ directory: false, multiple: false, filters: [KBOT_FILES] });
    return typeof path === "string" ? invoke<ImportPreview>("read_import", { path }) : null;
  },
  importKbot: (file) => invoke("import_kbot", { file }),
  botMemory: (botId) => invoke("bot_memory", { botId }),
  addMemoryItem: (botId, kind, text, pinned) => invoke("add_memory_item", { botId, kind, text, pinned: pinned ?? false }),
  updateMemoryItem: (botId, itemId, patch, expectedVersion) =>
    invoke("update_memory_item", { botId, itemId, patch, expectedVersion: expectedVersion ?? null }),
  deleteMemoryItem: (botId, itemId) => invoke("delete_memory_item", { botId, itemId }),
  setMemorySummary: (botId, summary, expectedVersion) =>
    invoke("set_memory_summary", { botId, summary, expectedVersion: expectedVersion ?? null }),
  forgetMemory: (botId) => invoke("forget_memory", { botId }),
  flushMemory: (botId) => invoke("flush_memory", { botId }),
  undoMemory: (botId, expectedVersion) => invoke("undo_memory", { botId, expectedVersion: expectedVersion ?? null }),
  remember: (botId, text) => invoke("remember", { botId, text }),
  onMemory: (cb) => subscribe("kbot://memory", cb),
  onBots: (cb) => subscribe("kbot://bots", cb),
  onTeams: (cb) => subscribe("kbot://teams", cb),
  onTags: (cb) => subscribe("kbot://tags", cb),
  onMessage: (cb) => subscribe("kbot://message", cb),
  onCleared: (cb) => subscribe("kbot://cleared", cb),
  onRun: (cb) => subscribe("kbot://run", cb),
  onClaudeStatus: (cb) => subscribe("kbot://claude", cb),
  onCodexStatus: (cb) => subscribe("kbot://codex", cb),
  onAntigravityStatus: (cb) => subscribe("kbot://antigravity", cb),
  onAppSettings: (cb) => subscribe("kbot://settings", cb),
  onOpenSettings: (cb) => subscribe("kbot://open-settings", cb),
  connectors: () => invoke("connectors"),
  importGoogleClient: (json) => invoke("import_google_client", { json }),
  importGoogleClientFile: () => invoke("import_google_client_file"),
  openConnectorHelp: (topic) => invoke("open_connector_help", { topic }),
  connectGmail: () => invoke("connect_gmail"),
  cancelConnect: () => invoke("cancel_connect"),
  disconnectGmail: () => invoke("disconnect_gmail"),
  removeGoogleClient: () => invoke("remove_google_client"),
  onConnectors: (cb) => subscribe("kbot://connectors", cb),
  gmailPermissions: () => invoke("gmail_permissions"),
  setGmailPermission: (tool, permission) => invoke("set_gmail_permission", { tool, permission }),
};

export const backend: Backend = isTauri ? tauriBackend : mockBackend;

/** Error text from a rejected `invoke` (Rust returns `Err(String)`). */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
