import { logError, logInfo } from "./log";

export const WORKERS_AI_MODEL = "@cf/black-forest-labs/flux-1-schnell" as const;

const REPLICATE_MODEL =
  /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const MAX_SOURCE_BYTES = 15_000_000;

export type GeneratedImage = {
  bytes: Uint8Array;
  model: string;
};

export type GenerateDeps = {
  fetch?: typeof fetch;
  aiRun?: (prompt: string) => Promise<unknown>;
};

type Prediction = {
  status?: string;
  error?: unknown;
  output?: unknown;
  urls?: { get?: string };
};

function replicateModel(env: Env): string | null {
  const model = env.REPLICATE_MODEL || "black-forest-labs/flux-2-pro";
  if (!REPLICATE_MODEL.test(model)) return null;
  return model;
}

function allowedDeliveryHost(hostname: string): boolean {
  return (
    hostname === "replicate.delivery" ||
    hostname.endsWith(".replicate.delivery") ||
    hostname === "replicate.com" ||
    hostname.endsWith(".replicate.com")
  );
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function bytesFromAiResult(result: unknown): Promise<Uint8Array> {
  if (result instanceof Uint8Array) return result;
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (result instanceof Response) return new Uint8Array(await result.arrayBuffer());
  if (result instanceof ReadableStream) {
    return new Uint8Array(await new Response(result).arrayBuffer());
  }
  if (result && typeof result === "object" && "image" in result) {
    const image = (result as { image: unknown }).image;
    if (typeof image === "string" && image.length > 0) return decodeBase64(image);
  }
  throw new Error("unexpected workers ai image result");
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.ok) throw new Error(`image download failed: ${response.status}`);
  const advertised = Number(response.headers.get("content-length") || "0");
  if (Number.isFinite(advertised) && advertised > maxBytes) throw new Error("image too large");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error("image too large");
  if (bytes.byteLength < 32) throw new Error("image too small");
  return bytes;
}

async function replicateOnce(
  env: Env,
  prompt: string,
  doFetch: typeof fetch,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const token = env.REPLICATE_API_TOKEN;
  const model = replicateModel(env);
  if (!token || !model) throw new Error("replicate unavailable");
  const waitSeconds = Math.min(55, Math.max(5, Number(env.REPLICATE_WAIT_SECONDS || "45")));
  const created = await doFetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      prefer: `wait=${waitSeconds}`,
    },
    body: JSON.stringify({
      input: {
        prompt,
        // Largest 16:9 frame inside FLUX.2 Pro's 2048px edge, multiples of 32.
        aspect_ratio: "custom",
        width: 2048,
        height: 1152,
        output_format: "jpg",
        output_quality: 90,
        safety_tolerance: 2,
      },
    }),
    signal,
  });
  if (!created.ok) throw new Error(`replicate http ${created.status}`);
  let prediction = (await created.json()) as Prediction;
  const deadline = Date.now() + waitSeconds * 1000;
  while (prediction.status === "starting" || prediction.status === "processing") {
    if (Date.now() > deadline) throw new Error("replicate timed out");
    const pollUrl = prediction.urls?.get;
    if (!pollUrl) throw new Error("replicate missing poll url");
    const pollHost = new URL(pollUrl).hostname;
    if (pollHost !== "api.replicate.com") throw new Error("replicate poll host rejected");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const polled = await doFetch(pollUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal,
    });
    if (!polled.ok) throw new Error(`replicate poll http ${polled.status}`);
    prediction = (await polled.json()) as Prediction;
  }
  if (prediction.status !== "succeeded") {
    const detail = typeof prediction.error === "string" ? prediction.error.slice(0, 180) : prediction.status;
    throw new Error(`replicate ${detail || "failed"}`);
  }
  const output = Array.isArray(prediction.output) ? prediction.output[0] : prediction.output;
  if (typeof output !== "string") throw new Error("replicate output missing");
  const fileUrl = new URL(output);
  if (fileUrl.protocol !== "https:" || !allowedDeliveryHost(fileUrl.hostname)) {
    throw new Error(`replicate delivery host rejected: ${fileUrl.hostname}`);
  }
  return readLimited(await doFetch(fileUrl, { signal }), MAX_SOURCE_BYTES);
}

async function workersAi(env: Env, prompt: string, deps?: GenerateDeps): Promise<Uint8Array> {
  const result = deps?.aiRun
    ? await deps.aiRun(prompt)
    : await env.AI.run(WORKERS_AI_MODEL, { prompt, steps: 4 });
  const bytes = await bytesFromAiResult(result);
  if (bytes.byteLength > MAX_SOURCE_BYTES) throw new Error("workers ai image too large");
  return bytes;
}

export async function generateImage(env: Env, prompt: string, deps?: GenerateDeps): Promise<GeneratedImage> {
  const doFetch = deps?.fetch ?? fetch;
  const model = replicateModel(env);
  if (env.REPLICATE_API_TOKEN && model) {
    const waitSeconds = Math.min(55, Math.max(5, Number(env.REPLICATE_WAIT_SECONDS || "45")));
    try {
      const bytes = await replicateOnce(env, prompt, doFetch, AbortSignal.timeout(waitSeconds * 1000));
      return { bytes, model: `replicate:${model}` };
    } catch (err) {
      logError("replicate_failed", err, { model });
    }
  } else {
    logInfo("replicate_skipped", { reason: env.REPLICATE_API_TOKEN ? "invalid_model" : "missing_token" });
  }
  const bytes = await workersAi(env, prompt, deps);
  return { bytes, model: WORKERS_AI_MODEL };
}
