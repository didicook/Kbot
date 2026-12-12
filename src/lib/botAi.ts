import {
  antigravityModelName,
  antigravityOptions,
  CLAUDE_MODELS,
  claudeModelName,
  codexOptions,
  EFFORTS,
  type ModelOption,
  providerLabel,
  withSaved,
} from "./aiModels.ts";
import type { AgentConfig, AntigravityModels, AppSettings, Bot, CodexModels, Effort, Provider, Team } from "./types";

// A bot's own AI agent, model and effort against Kbot Settings: shared by
// Edit > AI Provider and the chat box's AI chip. No JSX and no backend here,
// so unit tests can load it in Node.

/** A bot's own AI agent, model and effort; null fields follow Kbot Settings. */
export type BotAi = Pick<AgentConfig, "provider" | "model" | "codexModel" | "antigravityModel" | "effort">;

/** The five AI fields of `AgentConfig`. */
export const AI_FIELDS = ["provider", "model", "codexModel", "antigravityModel", "effort"] as const satisfies (keyof BotAi)[];

/**
 * What the chat settings panel saves: its `draft`, except that AI fields it
 * didn't change (still equal to `base`, the config the draft started from)
 * take their latest `saved` value, so a pick made in the AI chip meanwhile is
 * kept. Non-AI fields always come from the draft.
 */
export function mergeUntouchedAi(draft: AgentConfig, base: AgentConfig, saved: AgentConfig): AgentConfig {
  const ai = Object.fromEntries(AI_FIELDS.map((f) => [f, draft[f] === base[f] ? saved[f] : draft[f]])) as BotAi;
  return { ...draft, ...ai };
}

export const FOLLOW_APP: BotAi = { provider: null, model: null, codexModel: null, antigravityModel: null, effort: null };

export const aiOf = ({ provider, model, codexModel, antigravityModel, effort }: BotAi): BotAi => ({
  provider,
  model,
  codexModel,
  antigravityModel,
  effort,
});

/** Whether the bot has its own choice for any AI field (else it follows Kbot Settings). */
export const isOwn = (ai: BotAi) => Object.values(aiOf(ai)).some((v) => v !== null);

/** The same five AI fields. */
export const sameAi = (a: BotAi, b: BotAi) =>
  a.provider === b.provider &&
  a.model === b.model &&
  a.codexModel === b.codexModel &&
  a.antigravityModel === b.antigravityModel &&
  a.effort === b.effort;

export const KBOT_DEFAULT = "Kbot default";

export const effortLabel = (effort: Effort) => EFFORTS.find((e) => e.id === effort)?.label ?? effort;

/** The Codex model a `codexModel` of null leaves to Codex. */
export const codexFallback = (models: CodexModels | undefined) => models?.configured ?? "Codex default";

/** The Antigravity model an `antigravityModel` of null leaves to Antigravity. */
export const antigravityFallback = (models: AntigravityModels | undefined) => models?.configured ?? "Antigravity default";

/** "Claude · Opus 5.5 · Medium effort": what Kbot Settings run bots on. */
export function appSummary(app: AppSettings, codexModels: CodexModels | undefined, agyModels: AntigravityModels | undefined) {
  const model = {
    claude: () => claudeModelName(app.defaultModel),
    codex: () => app.codexModel ?? codexFallback(codexModels),
    antigravity: () =>
      app.antigravityModel ? antigravityModelName(app.antigravityModel, agyModels) : antigravityFallback(agyModels),
  }[app.provider]();
  return `${providerLabel(app.provider)} · ${model} · ${effortLabel(app.effort)} effort`;
}

/** Marks the row Kbot Settings would pick. */
export const markDefault = (options: ModelOption[], id: string | null) =>
  options.map((o) => (o.id === id ? { ...o, badge: KBOT_DEFAULT } : { ...o, badge: undefined }));

/** The Claude rows for a bot: the listed models, plus Kbot's and the bot's own if they aren't listed. */
export const botClaudeOptions = (app: AppSettings, saved: string | null): ModelOption[] =>
  markDefault(withSaved(withSaved(CLAUDE_MODELS, app.defaultModel), saved), app.defaultModel);

/**
 * The Codex rows for a bot. A bot's null `codexModel` follows Kbot Settings,
 * so when those name a model, Codex's own pick can't be a null row: it's
 * listed by name instead.
 */
export function botCodexOptions(models: CodexModels, app: AppSettings, saved: string | null): ModelOption[] {
  let options = codexOptions(models);
  if (app.codexModel !== null) {
    const [, ...rest] = options;
    options = models.configured
      ? [{ id: models.configured, name: models.configured, description: "From your Codex config" }, ...rest]
      : rest;
  }
  return markDefault(withSaved(withSaved(options, app.codexModel), saved), app.codexModel);
}

/**
 * The Antigravity rows for a bot. Like Codex, Antigravity's own pick can only
 * be a row while Kbot Settings leave the model to Antigravity too; its
 * settings name the model by display name, so it can't be listed by id.
 */
export function botAntigravityOptions(models: AntigravityModels, app: AppSettings, saved: string | null): ModelOption[] {
  let options = antigravityOptions(models);
  if (app.antigravityModel !== null) options = options.slice(1);
  return markDefault(withSaved(withSaved(options, app.antigravityModel), saved), app.antigravityModel);
}

/** The bot field that holds the model for `provider`. */
export const MODEL_FIELD = { claude: "model", codex: "codexModel", antigravity: "antigravityModel" } as const satisfies Record<
  Provider,
  keyof BotAi
>;

/**
 * What runs next: mirrors `AppSettings::provider_for` / `model_for` /
 * `effort_for` in models.rs. A null model is left to the CLI (Codex,
 * Antigravity).
 */
export function effectiveAi(ai: BotAi, app: AppSettings): { provider: Provider; model: string | null; effort: Effort } {
  const provider = ai.provider ?? app.provider;
  const model = {
    claude: ai.model ?? app.defaultModel,
    codex: ai.codexModel ?? app.codexModel,
    antigravity: ai.antigravityModel ?? app.antigravityModel,
  }[provider];
  return { provider, model, effort: ai.effort ?? app.effort };
}

/** The AI chip's parts, e.g. { provider: "Claude", model: "Opus 5.5", effort: "High" }. */
export function chipText(
  ai: BotAi,
  app: AppSettings,
  codex?: CodexModels,
  agy?: AntigravityModels,
): { provider: string; model: string; effort: string } {
  const eff = effectiveAi(ai, app);
  const model =
    eff.provider === "claude"
      ? claudeModelName(eff.model ?? app.defaultModel)
      : eff.provider === "codex"
        ? (eff.model ?? codexFallback(codex))
        : eff.model
          ? antigravityModelName(eff.model, agy)
          : antigravityFallback(agy);
  return { provider: providerLabel(eff.provider), model, effort: effortLabel(eff.effort) };
}

/** "Claude · Opus 5.5 High": the chip's whole label, as its tooltip shows it. */
export const chipLabel = ({ provider, model, effort }: { provider: string; model: string; effort: string }) =>
  `${provider} · ${model} ${effort}`;

/** The team's orchestrator (the lead bot), or undefined when that bot is gone. */
export const teamLead = (team: Pick<Team, "leadId">, bots: Bot[]): Bot | undefined => bots.find((b) => b.id === team.leadId);

/** The AI popover's heading: "AI for Nova", or "AI for Nova (orchestrator)" in a team chat. */
export const aiHeading = (name: string, orchestrator = false) => `AI for ${name}${orchestrator ? " (orchestrator)" : ""}`;

export type AiPick = { provider: Provider } | { model: string | null } | { effort: Effort };

/**
 * The patch a pick in the AI chip makes to the bot, or null when it changes
 * nothing that runs (picking what is already in effect). A model pick is for
 * the effective provider's model field; the other fields keep following
 * Kbot Settings (like Edit > AI Provider).
 */
export function pickPatch(ai: BotAi, app: AppSettings, pick: AiPick): Partial<BotAi> | null {
  const eff = effectiveAi(ai, app);
  if ("provider" in pick) return eff.provider === pick.provider ? null : { provider: pick.provider };
  if ("effort" in pick) return eff.effort === pick.effort ? null : { effort: pick.effort };
  // Claude always runs a named model: its rows never pick null.
  if (eff.provider === "claude" && pick.model === null) return null;
  if (eff.model === pick.model) return null;
  return { [MODEL_FIELD[eff.provider]]: pick.model };
}
