import { Hono } from "hono";
import { authenticate, type Identity } from "./auth";
import { generateImage, type GenerateDeps } from "./generate";
import { frameTargetFromEnv, imagesBindingResizer, renderFrame, type RenderedImage } from "./frame";
import { galleryPage } from "./gallery";
import { isImageId, newImageId } from "./ids";
import { logError, logInfo } from "./log";
import { parsePromptBody, promptLimitsFromEnv, readPositiveInt } from "./prompt";
import {
  deleteImage,
  deleteStatus,
  getImage,
  getStatus,
  getThumb,
  listImages,
  putImage,
  putStatus,
  recordFromMetadata,
  setPinned,
  type ArtRecord,
} from "./store";

export type AppDeps = {
  generate?: typeof generateImage;
  render?: (source: Uint8Array, env: Env) => Promise<RenderedImage>;
  limits?: { perHour: number; globalPerDay: number; globalName?: string };
};

type Vars = { identity: Identity };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function limitsOf(env: Env, deps: AppDeps) {
  return {
    perHour: deps.limits?.perHour ?? readPositiveInt(env.RATE_LIMIT_PER_HOUR, 8),
    globalPerDay: deps.limits?.globalPerDay ?? readPositiveInt(env.RATE_LIMIT_GLOBAL_PER_DAY, 40),
    globalName: deps.limits?.globalName ?? "global",
  };
}

async function defaultRender(source: Uint8Array, env: Env): Promise<RenderedImage> {
  return renderFrame(source, frameTargetFromEnv(env), imagesBindingResizer(env.IMAGES));
}

function absolute(request: Request, path: string): string {
  return new URL(path, request.url).toString();
}

function withUrls(request: Request, record: ArtRecord) {
  return {
    ...record,
    thumbnail_url: absolute(request, `/thumb/${record.id}`),
    image_url: absolute(request, `/img/${record.id}`),
    status_url: absolute(request, `/status/${record.id}`),
  };
}

function rateLimited(scope: string, resetAt: number): Response {
  const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  return Response.json(
    { error: "rate_limited", scope, retry_after_seconds: retryAfter },
    { status: 429, headers: { "retry-after": String(retryAfter), "cache-control": "no-store" } },
  );
}

function crossSiteBlocked(request: Request): Response | null {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return Response.json({ error: "cross_site_blocked" }, { status: 403 });
  }
  return null;
}

function wantsHtml(request: Request): boolean {
  const type = request.headers.get("content-type") || "";
  return type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data");
}

async function enforceLimit(env: Env, identity: Identity, deps: AppDeps): Promise<Response | { remaining: number }> {
  const limits = limitsOf(env, deps);
  const user = await env.RATE_LIMITER.getByName(`user:${identity.sub}`).attempt(limits.perHour, HOUR_MS);
  if (!user.allowed) return rateLimited("identity", user.resetAt);
  const global = await env.RATE_LIMITER.getByName(`cap:${limits.globalName}`).attempt(limits.globalPerDay, DAY_MS);
  if (!global.allowed) return rateLimited("global", global.resetAt);
  return { remaining: user.remaining };
}

async function readRecord(env: Env, id: string): Promise<ArtRecord | null> {
  const head = await env.ART.head(`img/${id}.jpg`);
  if (!head) return null;
  return recordFromMetadata(id, head.customMetadata);
}

async function finishGeneration(
  env: Env,
  deps: AppDeps,
  id: string,
  input: { prompt: string; style: string; composed: string },
  identity: Identity,
): Promise<ArtRecord> {
  const generate = deps.generate ?? generateImage;
  const render = deps.render ?? defaultRender;
  const generated = await generate(env, input.composed);
  const rendered = await render(generated.bytes, env);
  const record = {
    id,
    prompt: input.prompt,
    style: input.style,
    model: generated.model,
    created_at: new Date().toISOString(),
    requester: identity.requester,
    pinned: false,
    width: rendered.width,
    height: rendered.height,
    native_width: rendered.nativeWidth,
    native_height: rendered.nativeHeight,
    upscaled: rendered.upscaled,
  };
  await putImage(env.ART, { id, full: rendered.full, thumb: rendered.thumb, record });
  await deleteStatus(env.ART, id);
  logInfo("image_stored", {
    id,
    model: record.model,
    width: record.width,
    height: record.height,
    native_width: record.native_width,
    native_height: record.native_height,
    upscaled: record.upscaled,
    requester: record.requester,
    prompt_bytes: new TextEncoder().encode(input.prompt).length,
  });
  return { ...record, status: "ready" };
}

export function createApp(deps: AppDeps = {}) {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>();

  app.use("*", async (c, next) => {
    const identity = await authenticate(c.req.raw, c.env);
    if (identity instanceof Response) return identity;
    const blocked = crossSiteBlocked(c.req.raw);
    if (blocked) return blocked;
    c.set("identity", identity);
    await next();
  });

  app.get("/", async (c) => {
    const cursor = c.req.query("cursor") || undefined;
    const page = await listImages(c.env.ART, 24, cursor);
    const html = galleryPage(page.items, { cursor: page.cursor, resent: c.req.query("resent") });
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  });

  app.post("/generate", async (c) => {
    const identity = c.get("identity");
    let body: unknown;
    try {
      const text = await c.req.raw.text();
      if (text.length > 32_000) return Response.json({ error: "invalid_json" }, { status: 400 });
      body = JSON.parse(text);
    } catch {
      return Response.json({ error: "invalid_json" }, { status: 400 });
    }
    const parsed = parsePromptBody(body, promptLimitsFromEnv(c.env));
    if ("error" in parsed) return Response.json(parsed, { status: 400 });
    const limited = await enforceLimit(c.env, identity, deps);
    if (limited instanceof Response) return limited;

    const id = newImageId();
    const wait = c.req.query("wait") !== "0" && !(c.req.header("prefer") || "").includes("respond-async");
    if (!wait) {
      await putStatus(c.env.ART, {
        id,
        status: "pending",
        prompt: parsed.prompt,
        style: parsed.style,
        requester: identity.requester,
      });
      c.executionCtx.waitUntil(
        finishGeneration(c.env, deps, id, parsed, identity).catch(async (err) => {
          logError("generate_async_failed", err, { id });
          await putStatus(c.env.ART, {
            id,
            status: "failed",
            prompt: parsed.prompt,
            style: parsed.style,
            requester: identity.requester,
            error: "generation_failed",
          });
        }),
      );
      return Response.json(
        {
          id,
          status: "pending",
          thumbnail_url: absolute(c.req.raw, `/thumb/${id}`),
          image_url: absolute(c.req.raw, `/img/${id}`),
          status_url: absolute(c.req.raw, `/status/${id}`),
        },
        { status: 202, headers: { "cache-control": "no-store" } },
      );
    }

    try {
      const record = await finishGeneration(c.env, deps, id, parsed, identity);
      return Response.json(
        { ...withUrls(c.req.raw, record), remaining: limited.remaining },
        { headers: { "cache-control": "no-store" } },
      );
    } catch (err) {
      logError("generate_failed", err, { id });
      return Response.json({ error: "generation_failed", id }, { status: 502 });
    }
  });

  app.get("/list", async (c) => {
    const raw = c.req.query("limit");
    let limit = 24;
    if (raw !== undefined) {
      if (!/^\d+$/.test(raw)) return Response.json({ error: "invalid_limit" }, { status: 400 });
      limit = Number(raw);
      if (limit < 1 || limit > 50) return Response.json({ error: "invalid_limit" }, { status: 400 });
    }
    const page = await listImages(c.env.ART, limit, c.req.query("cursor") || undefined);
    return Response.json(
      {
        items: page.items.map((item) => withUrls(c.req.raw, item)),
        cursor: page.cursor ?? null,
        has_more: page.hasMore,
      },
      { headers: { "cache-control": "no-store" } },
    );
  });

  app.get("/latest", async (c) => {
    const page = await listImages(c.env.ART, 1);
    const newest = page.items[0];
    if (!newest) return Response.json({ error: "empty" }, { status: 404 });
    return Response.json(withUrls(c.req.raw, newest), { headers: { "cache-control": "no-store" } });
  });

  app.get("/status/:id", async (c) => {
    const id = c.req.param("id");
    if (!isImageId(id)) return Response.json({ error: "not_found" }, { status: 404 });
    const ready = await readRecord(c.env, id);
    if (ready) return Response.json(withUrls(c.req.raw, ready), { headers: { "cache-control": "no-store" } });
    const pending = await getStatus(c.env.ART, id);
    if (!pending) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json(
      {
        ...pending,
        thumbnail_url: absolute(c.req.raw, `/thumb/${id}`),
        image_url: absolute(c.req.raw, `/img/${id}`),
        status_url: absolute(c.req.raw, `/status/${id}`),
      },
      { headers: { "cache-control": "no-store" } },
    );
  });

  app.get("/img/:id", async (c) => {
    const object = await getImage(c.env.ART, c.req.param("id"));
    if (!object) return Response.json({ error: "not_found" }, { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("cache-control", "private, max-age=3600");
    return new Response(object.body, { headers });
  });

  app.get("/thumb/:id", async (c) => {
    const object = await getThumb(c.env.ART, c.req.param("id"));
    if (!object) return Response.json({ error: "not_found" }, { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("cache-control", "private, max-age=3600");
    return new Response(object.body, { headers });
  });

  app.delete("/img/:id", async (c) => {
    const removed = await deleteImage(c.env.ART, c.req.param("id"));
    if (!removed) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ deleted: true });
  });

  app.post("/img/:id/delete", async (c) => {
    const id = c.req.param("id");
    const removed = await deleteImage(c.env.ART, id);
    if (!removed) return Response.json({ error: "not_found" }, { status: 404 });
    if (wantsHtml(c.req.raw)) return c.redirect("/", 303);
    return Response.json({ deleted: true });
  });

  app.post("/img/:id/pin", async (c) => {
    const id = c.req.param("id");
    const record = await setPinned(c.env.ART, id, true);
    if (!record) return Response.json({ error: "not_found" }, { status: 404 });
    logInfo("image_pinned", { id, requester: c.get("identity").requester });
    if (wantsHtml(c.req.raw)) return c.redirect(`/?resent=${id}`, 303);
    return Response.json(withUrls(c.req.raw, record));
  });

  app.post("/img/:id/unpin", async (c) => {
    const record = await setPinned(c.env.ART, c.req.param("id"), false);
    if (!record) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json(withUrls(c.req.raw, record));
  });

  app.notFound(() => Response.json({ error: "not_found" }, { status: 404 }));

  return app;
}

export type { GenerateDeps };
