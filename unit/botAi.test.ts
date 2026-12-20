// Unit tests for the bot AI helpers shared by Edit > AI Provider and the chat
// box's AI chip. Run with `npm run test:unit` (Node runs the .ts files as is).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { antigravityOptions, claudeModelName, codexOptions, withSaved } from "../src/lib/aiModels.ts";
import {
  AI_FIELDS,
  aiHeading,
  aiOf,
  appSummary,
  type BotAi,
  botAntigravityOptions,
  botClaudeOptions,
  botCodexOptions,
  chipLabel,
  chipText,
  effectiveAi,
  FOLLOW_APP,
  isOwn,
  markDefault,
  mergeUntouchedAi,
  pickPatch,
  sameAi,
  teamLead,
} from "../src/lib/botAi.ts";
import { type AgentConfig, type AntigravityModels, type AppSettings, type Bot, type CodexModels, EMPTY_CONFIG } from "../src/lib/types.ts";

const APP: AppSettings = {
  provider: "claude",
  defaultModel: "claude-sonnet-5-5",
  codexModel: null,
  antigravityModel: null,
  effort: "medium",
  theme: "light",
  memoryRotateTokens: 100000,
};

const CODEX: CodexModels = {
  configured: "Qwen3.8-27B-MLX-4bit",
  models: [
    { id: "gpt-5.2-codex", description: "Tuned for agentic work" },
    { id: "gpt-5.2", description: "General reasoning" },
  ],
};

const AGY: AntigravityModels = {
  configured: "Gemini 4 Hydrogen (High)",
  models: [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ],
};

const bot = (ai: Partial<BotAi>): BotAi => ({ ...FOLLOW_APP, ...ai });
const app = (patch: Partial<AppSettings>): AppSettings => ({ ...APP, ...patch });
const ids = (options: { id: string | null }[]) => options.map((o) => o.id);
const badges = (options: { id: string | null; badge?: string }[]) =>
  options.filter((o) => o.badge).map((o) => [o.id, o.badge]);

describe("isOwn / sameAi / aiOf", () => {
  test("FOLLOW_APP is all null and not the bot's own choice", () => {
    assert.deepEqual(Object.values(FOLLOW_APP), [null, null, null, null, null]);
    assert.equal(isOwn(FOLLOW_APP), false);
  });

  test("any one field set makes it the bot's own choice", () => {
    assert.equal(isOwn(bot({ effort: "high" })), true);
    assert.equal(isOwn(bot({ codexModel: "gpt-5.2" })), true);
  });

  test("isOwn ignores fields other than the five AI ones", () => {
    assert.equal(isOwn({ ...FOLLOW_APP, instructions: "x" } as BotAi), false);
  });

  test("sameAi compares the five fields", () => {
    assert.equal(sameAi(bot({ model: "a" }), bot({ model: "a" })), true);
    assert.equal(sameAi(bot({ model: "a" }), bot({ model: "b" })), false);
    assert.equal(sameAi(bot({ effort: "low" }), bot({})), false);
    assert.equal(sameAi(bot({ provider: "codex" }), bot({ provider: "antigravity" })), false);
    assert.equal(sameAi(bot({ antigravityModel: "x" }), bot({})), false);
  });

  test("aiOf keeps only the AI fields", () => {
    const config = { ...bot({ model: "m" }), instructions: "keep out", webAccess: true };
    assert.deepEqual(aiOf(config as BotAi), bot({ model: "m" }));
  });
});

describe("effectiveAi", () => {
  test("a following bot runs on Kbot Settings", () => {
    assert.deepEqual(effectiveAi(FOLLOW_APP, APP), { provider: "claude", model: "claude-sonnet-5-5", effort: "medium" });
  });

  test("own provider with Kbot's model for it", () => {
    assert.deepEqual(effectiveAi(bot({ provider: "codex" }), app({ codexModel: "gpt-5.2" })), {
      provider: "codex",
      model: "gpt-5.2",
      effort: "medium",
    });
  });

  test("Codex with no model anywhere leaves it to Codex", () => {
    assert.equal(effectiveAi(bot({ provider: "codex" }), APP).model, null);
  });

  test("own Antigravity model and effort", () => {
    assert.deepEqual(effectiveAi(bot({ antigravityModel: "gemini-4-neon", effort: "high" }), app({ provider: "antigravity" })), {
      provider: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    });
  });

  test("the model of the effective provider, not another one", () => {
    assert.equal(effectiveAi(bot({ model: "claude-opus-5-5", codexModel: "gpt-5.2" }), APP).model, "claude-opus-5-5");
  });
});

describe("chipText / chipLabel", () => {
  test("mock defaults: Claude · Sonnet 5.5 Medium", () => {
    const parts = chipText(FOLLOW_APP, APP);
    assert.deepEqual(parts, { provider: "Claude", model: "Sonnet 5.5", effort: "Medium" });
    assert.equal(chipLabel(parts), "Claude · Sonnet 5.5 Medium");
  });

  test("own Opus and High", () => {
    assert.equal(chipLabel(chipText(bot({ model: "claude-opus-5-5", effort: "high" }), APP)), "Claude · Opus 5.5 High");
  });

  test("a custom Claude id shows as saved", () => {
    assert.equal(chipText(bot({ model: "claude-custom-x" }), APP).model, "claude-custom-x");
  });

  test("Codex shows the id", () => {
    assert.equal(chipText(bot({ provider: "codex", codexModel: "gpt-5.2-codex" }), APP, CODEX).model, "gpt-5.2-codex");
  });

  test("Codex null shows the config model, else Codex default", () => {
    assert.equal(chipText(bot({ provider: "codex" }), APP, CODEX).model, "Qwen3.8-27B-MLX-4bit");
    assert.equal(chipText(bot({ provider: "codex" }), APP).model, "Codex default");
    assert.equal(
      chipLabel(chipText(FOLLOW_APP, app({ provider: "codex" }), CODEX)),
      "Codex · Qwen3.8-27B-MLX-4bit Medium",
    );
  });

  test("Kbot Settings' Codex model wins over the config model", () => {
    assert.equal(chipText(bot({ provider: "codex" }), app({ codexModel: "gpt-5.2" }), CODEX).model, "gpt-5.2");
  });

  test("Antigravity id shows its name once the list is in, the id before", () => {
    const ai = bot({ provider: "antigravity", antigravityModel: "gemini-4-neon" });
    assert.equal(chipText(ai, APP, undefined, AGY).model, "Gemini 4 Neon");
    assert.equal(chipText(ai, APP).model, "gemini-4-neon");
  });

  test("Antigravity null shows the configured model, else Antigravity default", () => {
    assert.equal(
      chipLabel(chipText(FOLLOW_APP, app({ provider: "antigravity" }), undefined, AGY)),
      "Antigravity · Gemini 4 Hydrogen (High) Medium",
    );
    assert.equal(chipText(bot({ provider: "antigravity" }), APP).model, "Antigravity default");
  });

  test("Low effort", () => {
    assert.equal(chipText(bot({ effort: "low" }), APP).effort, "Low");
  });
});

describe("pickPatch", () => {
  test("picking what is already in effect does nothing", () => {
    assert.equal(pickPatch(FOLLOW_APP, APP, { provider: "claude" }), null);
    assert.equal(pickPatch(FOLLOW_APP, APP, { model: "claude-sonnet-5-5" }), null);
    assert.equal(pickPatch(FOLLOW_APP, APP, { effort: "medium" }), null);
    assert.equal(pickPatch(bot({ provider: "codex" }), APP, { model: null }), null);
    assert.equal(pickPatch(bot({ effort: "high" }), APP, { effort: "high" }), null);
  });

  test("a different provider sets only the provider", () => {
    assert.deepEqual(pickPatch(FOLLOW_APP, APP, { provider: "codex" }), { provider: "codex" });
    assert.deepEqual(pickPatch(bot({ provider: "codex", model: "claude-opus-5-5" }), APP, { provider: "claude" }), {
      provider: "claude",
    });
  });

  test("a model pick writes the effective provider's model field", () => {
    assert.deepEqual(pickPatch(FOLLOW_APP, APP, { model: "claude-opus-5-5" }), { model: "claude-opus-5-5" });
    assert.deepEqual(pickPatch(bot({ provider: "codex" }), APP, { model: "gpt-5.2" }), { codexModel: "gpt-5.2" });
    assert.deepEqual(pickPatch(FOLLOW_APP, app({ provider: "antigravity" }), { model: "gemini-4-neon" }), {
      antigravityModel: "gemini-4-neon",
    });
  });

  test("the Codex fallback row (null) when the effective model isn't", () => {
    assert.deepEqual(pickPatch(bot({ provider: "codex", codexModel: "gpt-5.2" }), APP, { model: null }), { codexModel: null });
  });

  test("Claude never picks null", () => {
    assert.equal(pickPatch(bot({ model: "claude-opus-5-5" }), APP, { model: null }), null);
  });

  test("a different effort sets only the effort", () => {
    assert.deepEqual(pickPatch(FOLLOW_APP, APP, { effort: "high" }), { effort: "high" });
  });
});

describe("moved helpers keep their output", () => {
  test("appSummary", () => {
    assert.equal(appSummary(APP, undefined, undefined), "Claude · Sonnet 5.5 · Medium effort");
    assert.equal(appSummary(app({ provider: "codex" }), CODEX, undefined), "Codex · Qwen3.8-27B-MLX-4bit · Medium effort");
    assert.equal(appSummary(app({ provider: "codex" }), undefined, undefined), "Codex · Codex default · Medium effort");
    assert.equal(
      appSummary(app({ provider: "antigravity", antigravityModel: "gemini-4-neon", effort: "high" }), undefined, AGY),
      "Antigravity · Gemini 4 Neon · High effort",
    );
    assert.equal(appSummary(app({ provider: "antigravity" }), undefined, undefined), "Antigravity · Antigravity default · Medium effort");
  });

  test("claudeModelName", () => {
    assert.equal(claudeModelName("claude-haiku-5-5"), "Haiku 5.5");
    assert.equal(claudeModelName("other"), "other");
  });

  test("markDefault badges only the matching row", () => {
    const options = markDefault(codexOptions(CODEX), "gpt-5.2");
    assert.deepEqual(badges(options), [["gpt-5.2", "Kbot default"]]);
  });

  test("withSaved adds an unlisted saved model once", () => {
    const base = codexOptions(CODEX);
    assert.equal(withSaved(base, null), base);
    assert.equal(withSaved(base, "gpt-5.2"), base);
    assert.deepEqual(withSaved(base, "mine").at(-1), { id: "mine", name: "mine", description: "Custom model" });
  });

  test("botClaudeOptions: listed models, Kbot default badge, custom rows", () => {
    assert.deepEqual(ids(botClaudeOptions(APP, null)), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    assert.deepEqual(badges(botClaudeOptions(APP, null)), [["claude-sonnet-5-5", "Kbot default"]]);
    assert.deepEqual(ids(botClaudeOptions(app({ defaultModel: "kbot-x" }), "mine")).slice(3), ["kbot-x", "mine"]);
  });

  test("botCodexOptions when Kbot Settings leave the model to Codex", () => {
    const options = botCodexOptions(CODEX, APP, null);
    assert.deepEqual(ids(options), [null, "gpt-5.2-codex", "gpt-5.2"]);
    assert.equal(options[0].name, "Qwen3.8-27B-MLX-4bit");
    assert.deepEqual(badges(options), [[null, "Kbot default"]]);
  });

  test("botCodexOptions when Kbot Settings name a Codex model", () => {
    const options = botCodexOptions(CODEX, app({ codexModel: "gpt-5.2" }), "custom-codex");
    assert.deepEqual(ids(options), ["Qwen3.8-27B-MLX-4bit", "gpt-5.2-codex", "gpt-5.2", "custom-codex"]);
    assert.deepEqual(badges(options), [["gpt-5.2", "Kbot default"]]);
  });

  test("botCodexOptions with no config model and Kbot naming one drops the fallback", () => {
    const options = botCodexOptions({ configured: null, models: CODEX.models }, app({ codexModel: "gpt-5.2" }), null);
    assert.deepEqual(ids(options), ["gpt-5.2-codex", "gpt-5.2"]);
  });

  test("botCodexOptions from an empty list keeps a selectable fallback", () => {
    assert.deepEqual(ids(botCodexOptions({ configured: null, models: [] }, APP, null)), [null]);
    assert.deepEqual(ids(botCodexOptions({ configured: null, models: [] }, app({ codexModel: "gpt-5.2" }), "mine")), [
      "gpt-5.2",
      "mine",
    ]);
  });

  test("botAntigravityOptions", () => {
    assert.deepEqual(ids(botAntigravityOptions(AGY, APP, null)), [null, "gemini-4-neon", "gemini-4-hydrogen"]);
    const named = botAntigravityOptions(AGY, app({ antigravityModel: "gemini-4-neon" }), "agy-custom");
    assert.deepEqual(ids(named), ["gemini-4-neon", "gemini-4-hydrogen", "agy-custom"]);
    assert.deepEqual(badges(named), [["gemini-4-neon", "Kbot default"]]);
    assert.deepEqual(ids(botAntigravityOptions({ configured: null, models: [] }, APP, null)), [null]);
  });

  test("antigravityOptions fallback names", () => {
    assert.equal(antigravityOptions(AGY)[0].name, "Gemini 4 Hydrogen (High)");
    assert.equal(antigravityOptions({ configured: null, models: [] })[0].name, "Antigravity default");
  });
});

describe("mergeUntouchedAi (chat settings panel Save vs. AI chip picks)", () => {
  const BASE: AgentConfig = {
    description: "Old description",
    instructions: "Summarize JIRA tickets",
    schedule: null,
    workspaceFolders: ["/tmp/a"],
    webAccess: true,
    provider: null,
    model: null,
    codexModel: null,
    antigravityModel: null,
    effort: null,
    extendedTools: true,
    memory: true,
    connectors: { gmail: false },
  };
  const cfg = (patch: Partial<AgentConfig>): AgentConfig => ({ ...BASE, ...patch });

  test("covers the five AI fields", () => {
    assert.deepEqual([...AI_FIELDS].sort(), Object.keys(FOLLOW_APP).sort());
  });

  test("an AI field the panel didn't touch takes the latest saved value (a chip pick)", () => {
    const draft = cfg({ description: "New description" });
    const saved = cfg({ model: "claude-opus-5-5", effort: "high" });
    assert.deepEqual(mergeUntouchedAi(draft, BASE, saved), cfg({ description: "New description", model: "claude-opus-5-5", effort: "high" }));
  });

  test("an AI field edited in the panel wins over the saved value", () => {
    const draft = cfg({ model: "my-custom-model" });
    const saved = cfg({ model: "claude-opus-5-5", provider: "codex" });
    const merged = mergeUntouchedAi(draft, BASE, saved);
    assert.equal(merged.model, "my-custom-model");
    // Untouched in the panel: the chip's provider is kept.
    assert.equal(merged.provider, "codex");
  });

  test("an AI field cleared in the panel stays cleared", () => {
    const base = cfg({ model: "claude-haiku-5-5" });
    const draft = cfg({ model: null });
    const saved = cfg({ model: "claude-opus-5-5" });
    assert.equal(mergeUntouchedAi(draft, base, saved).model, null);
  });

  test("non-AI fields always come from the draft", () => {
    const draft = cfg({ description: "Mine", instructions: "Mine too", webAccess: false, workspaceFolders: [] });
    const saved = cfg({ description: "Theirs", instructions: "Theirs too", webAccess: true, extendedTools: false });
    const merged = mergeUntouchedAi(draft, BASE, saved);
    assert.equal(merged.description, "Mine");
    assert.equal(merged.instructions, "Mine too");
    assert.equal(merged.webAccess, false);
    assert.deepEqual(merged.workspaceFolders, []);
    assert.equal(merged.extendedTools, true);
  });

  test("the Gmail switch comes from the draft (TASK-023 U14)", () => {
    const draft = cfg({ connectors: { gmail: true } });
    const saved = cfg({ connectors: { gmail: false }, model: "claude-opus-5-5" });
    const merged = mergeUntouchedAi(draft, BASE, saved);
    assert.deepEqual(merged.connectors, { gmail: true });
    assert.equal(merged.model, "claude-opus-5-5");
    assert.deepEqual(mergeUntouchedAi(cfg({}), BASE, cfg({ connectors: { gmail: true } })).connectors, { gmail: false });
  });

  test("EMPTY_CONFIG has Gmail off", () => {
    assert.deepEqual(EMPTY_CONFIG.connectors, { gmail: false });
  });

  test("with nothing saved meanwhile it is the draft", () => {
    const draft = cfg({ description: "New", effort: "low" });
    assert.deepEqual(mergeUntouchedAi(draft, BASE, BASE), draft);
  });

  test("does not change its inputs", () => {
    const draft = cfg({ description: "New" });
    const saved = cfg({ model: "claude-opus-5-5" });
    mergeUntouchedAi(draft, BASE, saved);
    assert.equal(draft.model, null);
    assert.equal(BASE.description, "Old description");
  });
});

describe("teamLead / aiHeading (TASK-002: the team chat's AI chip)", () => {
  // Only `id` and `name` matter to these helpers.
  const member = (id: string, name: string) => ({ id, name }) as Bot;
  const nova = member("b-nova", "Nova");
  const ivy = member("b-ivy", "Ivy");
  const rex = member("b-rex", "Rex");

  test("teamLead is the bot whose id is the team's leadId", () => {
    assert.equal(teamLead({ leadId: "b-nova" }, [ivy, nova, rex]), nova);
    // Members (other bots in the list) are never picked.
    assert.equal(teamLead({ leadId: "b-rex" }, [ivy, nova, rex]), rex);
  });

  test("teamLead is undefined when the lead bot is gone (no chip, AC-8)", () => {
    assert.equal(teamLead({ leadId: "b-gone" }, [ivy, nova, rex]), undefined);
    assert.equal(teamLead({ leadId: "b-nova" }, []), undefined);
    assert.equal(teamLead({ leadId: "" }, [ivy, nova]), undefined);
  });

  test("aiHeading: bot and member chats keep 'AI for {bot}'; the team chat adds (orchestrator)", () => {
    assert.equal(aiHeading("Nova"), "AI for Nova");
    assert.equal(aiHeading("Nova", false), "AI for Nova");
    assert.equal(aiHeading("Nova", true), "AI for Nova (orchestrator)");
    assert.equal(aiHeading("Research Lead", true), "AI for Research Lead (orchestrator)");
  });
});
