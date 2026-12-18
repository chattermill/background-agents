import { describe, expect, it } from "vitest";
import { eligibleFallback, subscriptionExhausted } from "./quota-fallback";

it("requires a different subscription for the primary model", () => {
  const accountId = "a".repeat(32);
  const model = "xai/grok-4.7";
  const automation = {
    model,
    quota_fallback: JSON.stringify({ model, harness: "opencode", accountId }),
  };
  const pin = {
    provider: "xai",
    authMode: "provider_account",
    providerAccountId: accountId,
    selectionSource: "explicit",
  } as const;
  expect(eligibleFallback(automation, [pin])).toBeNull();
  expect(eligibleFallback(automation, [{ ...pin, provider: "openai" }])).toBeNull();
  expect(
    eligibleFallback(automation, [
      { provider: "xai", authMode: "api_key", selectionSource: "explicit" },
    ])
  ).toBeNull();
  expect(eligibleFallback(automation, [{ ...pin, providerAccountId: "b".repeat(32) }])).toBe(
    automation.quota_fallback
  );
});

describe("subscriptionExhausted", () => {
  it.each([
    "Anthropic subscription limit reached (five_hour). 429",
    "Anthropic subscription limit reached (seven_day_sonnet). 429",
    "You've hit your limit · resets 3pm (Europe/London)",
    "You’ve reached your weekly limit",
    "OpenAI usage limit reached; retry after it resets.",
  ])("recognizes %s", (error) => expect(subscriptionExhausted(error)).toBe(true));

  it.each([
    "429 Too Many Requests",
    "Context window exceeded",
    "Invalid token",
    "Anthropic rate limit allowed_warning (five_hour)",
    "OpenAI rate limit reached; retry shortly.",
    "Task was cancelled",
    "You've hit your limit on tool calls",
    "Maximum output tokens reached",
  ])("ignores %s", (error) => expect(subscriptionExhausted(error)).toBe(false));
});
