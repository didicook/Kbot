import {
  appSummary,
  type BotAi,
  botAntigravityOptions,
  botClaudeOptions,
  botCodexOptions,
  effortLabel,
  FOLLOW_APP,
  isOwn,
} from "../lib/botAi";
import { useProviderStatus } from "../lib/hooks";
import type { AppSettings, Effort, Provider } from "../lib/types";
import {
  EFFORTS,
  ModelList,
  ModelsLoading,
  PROVIDERS,
  SectionLabel,
  Segmented,
  SettingCard,
  StatusLine,
  useAntigravityModels,
  useCodexModels,
} from "./aiFields";

export { aiOf, type BotAi, FOLLOW_APP } from "../lib/botAi";

/**
 * Edit > AI Provider: what this bot runs on. It shows Kbot Settings until the
 * user picks something here, which then sticks to this bot.
 */
export function BotAiFields({
  app,
  value,
  onChange,
}: {
  app: AppSettings;
  value: BotAi;
  onChange: (patch: Partial<BotAi>) => void;
}) {
  const provider = value.provider ?? app.provider;
  const cli = useProviderStatus(provider);
  const codexModels = useCodexModels(provider === "codex" || app.provider === "codex");
  const agyModels = useAntigravityModels(provider === "antigravity" || app.provider === "antigravity");
  const own = isOwn(value);
  const summary = appSummary(app, codexModels, agyModels);

  return (
    <>
      <div
        data-testid="bot-ai-source"
        className="flex shrink-0 items-center justify-between gap-4 rounded-xl border border-modal-line py-3 pr-3 pl-4"
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-[14px] font-medium text-ink">{own ? "This bot's own choice" : "Same as Kbot Settings"}</p>
          <p className="truncate text-[12px] text-hint">{own ? `Kbot Settings: ${summary}` : summary}</p>
        </div>
        {own && (
          <button
            type="button"
            onClick={() => onChange(FOLLOW_APP)}
            className="shrink-0 rounded-[14px] border border-cancel-line bg-surface px-3 py-[5px] text-[13px] font-medium text-ink"
          >
            Use Kbot Settings
          </button>
        )}
      </div>

      <div className="flex flex-col gap-2.5">
        <SectionLabel>AI agent</SectionLabel>
        <Segmented<Provider> label="AI agent" value={provider} options={PROVIDERS} onChange={(p) => onChange({ provider: p })} />
        <StatusLine
          status={cli.status}
          checking={cli.checking}
          onCheck={cli.check}
          setupHint="Choose it in Kbot Settings to see the setup steps."
        />
      </div>

      <div className="flex flex-col gap-2.5">
        {provider === "claude" ? (
          <>
            <SectionLabel>Claude model</SectionLabel>
            <ModelList
              label="Claude model"
              options={botClaudeOptions(app, value.model)}
              value={value.model ?? app.defaultModel}
              onChange={(model) => model && onChange({ model })}
            />
          </>
        ) : provider === "codex" ? (
          <>
            <SectionLabel>Codex model</SectionLabel>
            {codexModels && (
              <ModelList
                label="Codex model"
                options={botCodexOptions(codexModels, app, value.codexModel)}
                value={value.codexModel ?? app.codexModel}
                onChange={(codexModel) => onChange({ codexModel })}
              />
            )}
          </>
        ) : (
          <>
            <SectionLabel>Antigravity model</SectionLabel>
            {agyModels ? (
              <ModelList
                label="Antigravity model"
                options={botAntigravityOptions(agyModels, app, value.antigravityModel)}
                value={value.antigravityModel ?? app.antigravityModel}
                onChange={(antigravityModel) => onChange({ antigravityModel })}
              />
            ) : (
              <ModelsLoading />
            )}
          </>
        )}
      </div>

      <SettingCard label="Reasoning effort" description={`Higher thinks longer. Kbot default: ${effortLabel(app.effort)}`}>
        <Segmented<Effort>
          label="Reasoning effort"
          small
          value={value.effort ?? app.effort}
          options={EFFORTS}
          onChange={(effort) => onChange({ effort })}
        />
      </SettingCard>
    </>
  );
}
