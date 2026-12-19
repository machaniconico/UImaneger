import type { LlmProviderId, LlmSettingsView } from "../src/lib/types.ts";

export function view(
  activeProvider: LlmProviderId = "anthropic",
): LlmSettingsView {
  const defaults = { modelSource: "default", hasKey: true } as const;
  return {
    activeProvider,
    storage: { status: "ok", displayPath: "~/llm-settings.json" },
    providers: {
      anthropic: {
        ...defaults,
        label: "Anthropic",
        model: "claude-custom",
        defaultModel: "claude-default",
        modelSource: "file",
        keySource: "file",
        envVar: "ANTHROPIC_API_KEY",
      },
      openai: {
        ...defaults,
        label: "OpenAI",
        model: "gpt-default",
        defaultModel: "gpt-default",
        keySource: "env",
        envVar: "OPENAI_API_KEY",
      },
      gemini: {
        ...defaults,
        label: "Gemini",
        model: "gemini-default",
        defaultModel: "gemini-default",
        hasKey: false,
        keySource: "none",
        envVar: "GEMINI_API_KEY",
      },
    },
  };
}
