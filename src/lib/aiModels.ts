import type { AntigravityModels, CodexModels, Effort, Provider } from "./types";

// The AI agents, models and efforts Kbot offers, as plain data: shared by
// Kbot Settings, a bot's Edit > AI Provider and the chat box's AI chip.
// No JSX and no backend here, so unit tests can load it in Node.

/** One radio row of a model list; `id` null = "whatever the CLI is set up to use". */
export interface ModelOption {
  id: string | null;
  name: string;
  description: string;
  /** A tag at the end of the row, like "Default". */
  badge?: string;
}

/** The AI agents to pick from; Claude is the default. */
export const PROVIDERS: { id: Provider; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
];

export const providerLabel = (provider: Provider) => PROVIDERS.find((p) => p.id === provider)?.label ?? provider;

export const CLAUDE_MODELS: ModelOption[] = [
  { id: "claude-opus-5-5", name: "Opus 5.5", description: "Most capable, for complex, long-running work" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", description: "Balanced speed and quality for everyday bots" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", description: "Fastest and cheapest, for light tasks" },
];

export const EFFORTS: { id: Effort; label: string }[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];

/** "Sonnet 5.5" for a listed Claude model, else the id as typed. */
export const claudeModelName = (id: string) => CLAUDE_MODELS.find((m) => m.id === id)?.name ?? id;

/** The model from the Codex config (or Codex's own pick) as the default, then the models Codex offers. */
export function codexOptions({ configured, models }: CodexModels, badge = "Default"): ModelOption[] {
  const fallback: ModelOption = configured
    ? { id: null, name: configured, description: "From your Codex config", badge }
    : { id: null, name: "Codex default", description: "The model Codex picks", badge };
  return [
    fallback,
    ...models.filter((m) => m.id !== configured).map((m) => ({ id: m.id, name: m.id, description: m.description })),
  ];
}

/** Antigravity's own pick (from its settings) as the default, then the models it offers. */
export function antigravityOptions({ configured, models }: AntigravityModels, badge = "Default"): ModelOption[] {
  const fallback: ModelOption = configured
    ? { id: null, name: configured, description: "From your Antigravity settings", badge }
    : { id: null, name: "Antigravity default", description: "The model Antigravity picks", badge };
  return [fallback, ...models.map((m) => ({ id: m.id, name: m.name, description: m.id }))];
}

/** "Gemini 4 Neon" for a listed Antigravity model, else the id as typed. */
export const antigravityModelName = (id: string, models: AntigravityModels | undefined) =>
  models?.models.find((m) => m.id === id)?.name ?? id;

/** Adds a row for a saved model that isn't listed (typed in before, or no longer offered). */
export function withSaved(options: ModelOption[], saved: string | null): ModelOption[] {
  if (saved === null || options.some((o) => o.id === saved)) return options;
  return [...options, { id: saved, name: saved, description: "Custom model" }];
}
