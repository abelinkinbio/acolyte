export const DEFAULT_MAX_PROMPT_BYTES = 1800;
export const DEFAULT_MAX_STYLE_BYTES = 200;

export function utf8Size(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export type PromptLimits = {
  maxPromptBytes: number;
  maxStyleBytes: number;
};

export function promptLimitsFromEnv(env: {
  MAX_PROMPT_BYTES?: string;
  MAX_STYLE_BYTES?: string;
}): PromptLimits {
  return {
    maxPromptBytes: readPositiveInt(env.MAX_PROMPT_BYTES, DEFAULT_MAX_PROMPT_BYTES),
    maxStyleBytes: readPositiveInt(env.MAX_STYLE_BYTES, DEFAULT_MAX_STYLE_BYTES),
  };
}

export type PromptInput = {
  prompt: string;
  style: string;
  composed: string;
};

export type PromptRejection = {
  error: "prompt_required" | "prompt_too_long" | "style_too_long" | "invalid_json" | "invalid_prompt";
  limit_bytes?: number;
};

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function clean(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/ +/g, " ").trim();
}

export function parsePromptBody(body: unknown, limits: PromptLimits): PromptInput | PromptRejection {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "invalid_json" };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.prompt !== "string") {
    return { error: "invalid_prompt" };
  }
  if (record.style !== undefined && typeof record.style !== "string") {
    return { error: "invalid_prompt" };
  }
  const prompt = clean(record.prompt);
  const style = clean(typeof record.style === "string" ? record.style : "");
  if (!prompt) return { error: "prompt_required" };
  if (CONTROL.test(prompt)) return { error: "invalid_prompt" };
  if (CONTROL.test(style)) return { error: "invalid_prompt" };
  if (utf8Size(prompt) > limits.maxPromptBytes) {
    return { error: "prompt_too_long", limit_bytes: limits.maxPromptBytes };
  }
  if (utf8Size(style) > limits.maxStyleBytes) {
    return { error: "style_too_long", limit_bytes: limits.maxStyleBytes };
  }
  return { prompt, style, composed: style ? `${prompt}, ${style}` : prompt };
}
