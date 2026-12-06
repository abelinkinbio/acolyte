import { describe, expect, it } from "vitest";
import { bytesFromAiResult, generateImage, WORKERS_AI_MODEL } from "../src/generate";
import { TINY_JPEG } from "./helpers";

function env(overrides: Partial<Env> = {}): Env {
  return {
    REPLICATE_API_TOKEN: "test-token",
    REPLICATE_MODEL: "black-forest-labs/flux-2-pro",
    REPLICATE_WAIT_SECONDS: "5",
    ...overrides,
  } as Env;
}

function fetchRecording(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: string[] = [];
  const doFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return handler(url, init);
  };
  return { calls, doFetch };
}

describe("generateImage", () => {
  it("uses Replicate and does not call Workers AI when the prediction succeeds", async () => {
    const replicateJpeg = new Uint8Array(64);
    replicateJpeg.set(TINY_JPEG);
    let aiCalls = 0;
    const { calls, doFetch } = fetchRecording(async (url, init) => {
      if (url.startsWith("https://api.replicate.com/")) {
        const body = JSON.parse(String(init?.body));
        expect(body.input.width).toBe(2048);
        expect(body.input.height).toBe(1152);
        expect(body.input.output_format).toBe("jpg");
        expect(String(init?.headers && (init.headers as Record<string, string>).authorization)).toContain("Bearer");
        return Response.json({
          status: "succeeded",
          output: "https://replicate.delivery/test/out.jpg",
        });
      }
      if (url === "https://replicate.delivery/test/out.jpg") {
        return new Response(replicateJpeg);
      }
      throw new Error(`unexpected ${url}`);
    });
    const generated = await generateImage(env(), "a harbor at dusk", {
      fetch: doFetch,
      aiRun: async () => {
        aiCalls += 1;
        return { image: btoa("nope") };
      },
    });
    expect(generated.model).toBe("replicate:black-forest-labs/flux-2-pro");
    expect(generated.bytes).toEqual(replicateJpeg);
    expect(aiCalls).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("falls back to Workers AI when Replicate fails or the token is missing", async () => {
    const failed = fetchRecording(() => new Response("nope", { status: 500 }));
    const fromFailure = await generateImage(env(), "a harbor", {
      fetch: failed.doFetch,
      aiRun: async () => ({ image: btoa(String.fromCharCode(...TINY_JPEG)) }),
    });
    expect(fromFailure.model).toBe(WORKERS_AI_MODEL);
    expect(fromFailure.bytes).toEqual(TINY_JPEG);

    let fetched = false;
    const skipped = await generateImage(env({ REPLICATE_API_TOKEN: "" }), "a harbor", {
      fetch: async () => {
        fetched = true;
        return new Response("should not run");
      },
      aiRun: async () => ({ image: btoa("abc") }),
    });
    expect(fetched).toBe(false);
    expect(skipped.model).toBe(WORKERS_AI_MODEL);
  });

  it("rejects a delivery host that is not Replicate and then uses Workers AI", async () => {
    const { doFetch } = fetchRecording(() =>
      Response.json({ status: "succeeded", output: "https://evil.example/out.jpg" }),
    );
    const generated = await generateImage(env(), "a harbor", {
      fetch: doFetch,
      aiRun: async () => ({ image: btoa("zzzz") }),
    });
    expect(generated.model).toBe(WORKERS_AI_MODEL);
  });

  it("decodes the Workers AI base64 JPEG shape", async () => {
    const bytes = await bytesFromAiResult({ image: btoa("hi") });
    expect(new TextDecoder().decode(bytes)).toBe("hi");
    await expect(bytesFromAiResult({ nope: true })).rejects.toThrow(/workers ai/);
  });
});
