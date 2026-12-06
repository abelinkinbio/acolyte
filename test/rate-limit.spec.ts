import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("RateLimiter", () => {
  it("allows a burst and then rejects until the window moves", async () => {
    const stub = env.RATE_LIMITER.getByName(`user:${crypto.randomUUID()}`);
    const first = await stub.attempt(2, 60_000);
    const second = await stub.attempt(2, 60_000);
    const third = await stub.attempt(2, 60_000);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(0);
    expect(third.allowed).toBe(false);
    expect(third.remaining).toBe(0);
    expect(third.resetAt).toBeGreaterThan(Date.now());
  });
});
