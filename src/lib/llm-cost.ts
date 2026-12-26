import type { GenerationUsage } from "./types.ts";

// Standard API rates in USD per million tokens, without cache discounts or context surcharges.
// https://platform.claude.com/docs/en/about-claude/pricing
// https://developers.openai.com/api/docs/pricing
// https://aistudio.google.com/docs/pricing
const ratesPerMillion: Record<string, { input: number; output: number }> = {
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  "gpt-5.4": { input: 2.5, output: 15 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5 },
  "gpt-4o": { input: 2.5, output: 10 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  o3: { input: 2, output: 8 },
  "gemini-3.6-flash": { input: 0.75, output: 3.75 }, // Standard rate through 2026-12-31.
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10 },
};
const modelIds = Object.keys(ratesPerMillion).sort((a, b) => b.length - a.length);
const snapshotSuffix = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export function estimateUsageCostUsd({
  model, inputTokens, outputTokens,
}: Pick<GenerationUsage, "model" | "inputTokens" | "outputTokens">): number | null {
  if (!model || (inputTokens === undefined && outputTokens === undefined)) return null;
  const input = inputTokens === undefined ? 0 : inputTokens;
  const output = outputTokens === undefined ? 0 : outputTokens;
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return null;

  const normalized = model.trim().toLowerCase().replace(/^[^/]+\//, "");
  const id = modelIds.find(id => normalized.startsWith(id) && (
    normalized === id || snapshotSuffix.test(normalized.slice(id.length))
  ));
  if (!id) return null;
  const rate = ratesPerMillion[id];
  return (input / 1_000_000) * rate.input + (output / 1_000_000) * rate.output;
}

export function formatUsdCost(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return "";
  if (usd > 0 && usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "";
  return Math.round(count).toLocaleString("en-US");
}
