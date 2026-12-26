import { describe, expect, it } from "vitest";
import { estimateUsageCostUsd, formatTokenCount, formatUsdCost } from "./llm-cost.ts";

describe("estimateUsageCostUsd", () => {
  it.each([
    ["claude-opus-4-8", 5, 25],
    ["claude-opus-4-7", 5, 25],
    ["claude-opus-4-6", 5, 25],
    ["claude-sonnet-5", 2, 10],
    ["claude-sonnet-4-6", 3, 15],
    ["claude-haiku-4-5", 1, 5],
    ["gpt-5.4", 2.5, 15],
    ["gpt-5.4-mini", 0.75, 4.5],
    ["gpt-4o", 2.5, 10],
    ["gpt-4o-mini", 0.15, 0.6],
    ["o3", 2, 8],
    ["gemini-3.6-flash", 0.75, 3.75],
    ["gemini-2.5-flash", 0.3, 2.5],
    ["gemini-2.5-pro", 1.25, 10],
  ])("uses the input and output rates for %s", (model, input, output) => {
    expect(estimateUsageCostUsd({ model, inputTokens: 1_000_000 })).toBe(input);
    expect(estimateUsageCostUsd({ model, outputTokens: 1_000_000 })).toBe(output);
  });

  it("normalizes provider-prefixed snapshots and uses the longest match", () => {
    expect(estimateUsageCostUsd({ model: " Anthropic/Claude-Haiku-4-5-20251001 ", inputTokens: 2000, outputTokens: 1000 })).toBeCloseTo(0.007);
    expect(estimateUsageCostUsd({ model: "openai/gpt-4o-mini-2024-07-18", inputTokens: 1_000_000 })).toBe(0.15);
    expect(estimateUsageCostUsd({ model: "gpt-4o-2024-11-20", inputTokens: 1_000_000 })).toBe(2.5);
  });

  it.each([
    undefined, "", "vendor/custom-model", "gpt-4omini", "constructor",
    "gpt-5.4-pro", "gpt-5.4-nano", "o3-mini", "o3-pro", "gemini-2.5-flash-lite",
    "o3-mini-20250131", "gpt-4o-2024-11-20-preview",
  ])("leaves %s unpriced", model => {
    expect(estimateUsageCostUsd({ model, inputTokens: 10 })).toBeNull();
  });

  it("distinguishes absent tokens from zero tokens", () => {
    expect(estimateUsageCostUsd({ model: "o3" })).toBeNull();
    expect(estimateUsageCostUsd({ model: "o3", inputTokens: 0, outputTokens: 0 })).toBe(0);
  });

  it.each([-1, NaN, Infinity, -Infinity])("rejects %s on either side", count => {
    expect(estimateUsageCostUsd({ model: "o3", inputTokens: count, outputTokens: 10 })).toBeNull();
    expect(estimateUsageCostUsd({ model: "o3", inputTokens: 10, outputTokens: count })).toBeNull();
  });
});

describe("formatUsdCost", () => {
  it.each([
    [-1, ""], [NaN, ""], [Infinity, ""], [-Infinity, ""],
    [0, "$0.0000"], [0.0000999, "<$0.0001"], [0.0001, "$0.0001"],
    [0.0099, "$0.0099"], [0.01, "$0.010"], [0.999, "$0.999"], [1, "$1.00"], [12.346, "$12.35"],
  ])("formats %s as %s", (amount, formatted) => {
    expect(formatUsdCost(amount)).toBe(formatted);
  });
});

describe("formatTokenCount", () => {
  it.each([
    [-1, ""], [NaN, ""], [Infinity, ""], [0, "0"], [123, "123"],
    [999.4, "999"], [999.5, "1,000"], [12_345, "12,345"],
  ])("formats %s as %s", (count, formatted) => {
    expect(formatTokenCount(count)).toBe(formatted);
  });
});
