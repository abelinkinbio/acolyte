import { describe, expect, it } from "vitest";
import { parsePromptBody, promptLimitsFromEnv, utf8Size } from "../src/prompt";

const limits = { maxPromptBytes: 1800, maxStyleBytes: 200 };

describe("parsePromptBody", () => {
  it("trims and composes an optional style", () => {
    const parsed = parsePromptBody({ prompt: "  a quiet harbor  ", style: " oil paint " }, limits);
    expect(parsed).toEqual({
      prompt: "a quiet harbor",
      style: "oil paint",
      composed: "a quiet harbor, oil paint",
    });
  });

  it("rejects an empty prompt and a prompt over the byte cap", () => {
    expect(parsePromptBody({ prompt: "   " }, limits)).toEqual({ error: "prompt_required" });
    const huge = "é".repeat(1000);
    expect(utf8Size(huge)).toBeGreaterThan(1800);
    expect(parsePromptBody({ prompt: huge }, limits)).toMatchObject({ error: "prompt_too_long" });
  });

  it("rejects control characters and a non-object body", () => {
    expect(parsePromptBody({ prompt: "hello\u0000" }, limits)).toEqual({ error: "invalid_prompt" });
    expect(parsePromptBody(["nope"], limits)).toEqual({ error: "invalid_json" });
    expect(parsePromptBody({ prompt: "ok", style: 4 }, limits)).toEqual({ error: "invalid_prompt" });
  });

  it("defaults the caps used in production", () => {
    expect(promptLimitsFromEnv({})).toEqual({ maxPromptBytes: 1800, maxStyleBytes: 200 });
  });
});
