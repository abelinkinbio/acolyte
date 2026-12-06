import { env } from "cloudflare:workers";
import type { JWK } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../src/app";
import { newImageId } from "../src/ids";
import { putImage } from "../src/store";
import { makeTestKeys, signAccessJwt, testContext, TINY_JPEG, useAccess } from "./helpers";

let privateJwk: JWK;
let issuer = "";

const rendered = {
  full: TINY_JPEG,
  thumb: TINY_JPEG,
  width: 3840,
  height: 2160,
  nativeWidth: 1,
  nativeHeight: 1,
  upscaled: true,
};

function appFor(extra: AppDeps = {}) {
  return createApp({
    generate: async () => ({ bytes: TINY_JPEG, model: "replicate:test-model" }),
    render: async () => rendered,
    limits: { perHour: 30, globalPerDay: 1000, globalName: `suite-${crypto.randomUUID()}` },
    ...extra,
  });
}

async function jwtFor(sub: string, email?: string, commonName?: string): Promise<string> {
  return signAccessJwt(privateJwk, { iss: issuer, aud: env.POLICY_AUD, sub, email, commonName });
}

type Json = Record<string, unknown>;

async function readJson(response: Response): Promise<Json> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new Error("expected a json object");
  return body as Json;
}

async function call(app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}, jwt?: string) {
  const headers = new Headers(init.headers);
  if (jwt) headers.set("Cf-Access-Jwt-Assertion", jwt);
  const ctx = testContext();
  const response = await app.fetch(new Request(`https://frame.example${path}`, { ...init, headers }), env, ctx);
  await ctx.flush();
  return response;
}

beforeAll(async () => {
  const keys = await makeTestKeys();
  privateJwk = keys.privateJwk;
  useAccess(keys.publicJwk);
  issuer = new URL(env.TEAM_DOMAIN).origin;
});

beforeEach(async () => {
  let cursor: string | undefined;
  do {
    const listed = await env.ART.list({ cursor });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length > 0) await env.ART.delete(keys);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
});

describe("frame-art routes", () => {
  it("requires a valid Access JWT", async () => {
    const app = appFor();
    expect((await call(app, "/list")).status).toBe(403);
    expect((await call(app, "/list", {}, "not-a-jwt")).status).toBe(403);
  });

  it("generates, lists newest first, and serves the jpeg and thumbnail", async () => {
    const app = appFor();
    const token = await jwtFor("sawyer-gen", "sawyer@example.com");
    const created = await call(app, "/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "moon over the ridge", style: "woodblock" }),
    }, token);
    expect(created.status).toBe(200);
    const body = await readJson(created);
    expect(body.status).toBe("ready");
    expect(body.model).toBe("replicate:test-model");
    expect(body.width).toBe(3840);
    expect(body.height).toBe(2160);
    expect(body.upscaled).toBe(true);
    expect(body.thumbnail_url).toContain(`/thumb/${body.id}`);
    expect(body.requester).toBe("sawyer@example.com");

    const image = await call(app, `/img/${body.id}`, {}, token);
    expect(image.headers.get("content-type")).toContain("image/jpeg");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(TINY_JPEG);
    const thumb = await call(app, `/thumb/${body.id}`, {}, token);
    expect(thumb.status).toBe(200);

    const latest = await call(app, "/latest", {}, token);
    expect((await readJson(latest)).id).toBe(body.id);
  });

  it("rejects an over-long prompt before spending the rate limit", async () => {
    const app = appFor();
    const token = await jwtFor("long-prompt", "a@example.com");
    const response = await call(app, "/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a".repeat(2000) }),
    }, token);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "prompt_too_long" });
  });

  it("rate limits a stuck caller per identity and across the household", async () => {
    const token = await jwtFor("stuck-shortcut", "stuck@example.com");
    const identityApp = appFor({ limits: { perHour: 2, globalPerDay: 50, globalName: "identity-cap" } });
    const post = () =>
      call(identityApp, "/generate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "again" }),
      }, token);
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    const blocked = await post();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    expect(await blocked.json()).toMatchObject({ error: "rate_limited", scope: "identity" });

    const globalApp = appFor({ limits: { perHour: 10, globalPerDay: 1, globalName: "house-cap" } });
    const first = await jwtFor("person-a", "a@example.com");
    const second = await jwtFor("person-b", "b@example.com");
    const send = (jwt: string) =>
      call(globalApp, "/generate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "one more" }),
      }, jwt);
    expect((await send(first)).status).toBe(200);
    const household = await send(second);
    expect(household.status).toBe(429);
    expect(await household.json()).toMatchObject({ scope: "global" });
  });

  it("pages newest first and pins, unpins, and deletes only that image", async () => {
    const app = appFor();
    const token = await jwtFor("lister", "lister@example.com");
    const older = newImageId(1_700_000_000_000, "aaaaaaaaaaaa");
    const middle = newImageId(1_700_000_000_100, "bbbbbbbbbbbb");
    const newer = newImageId(1_700_000_000_200, "cccccccccccc");
    for (const [id, prompt] of [
      [older, "older"],
      [middle, "middle"],
      [newer, "newer"],
    ] as const) {
      await putImage(env.ART, {
        id,
        full: TINY_JPEG,
        thumb: TINY_JPEG,
        record: {
          id,
          prompt,
          style: "",
          model: "test",
          created_at: "2026-12-06T00:00:00.000Z",
          requester: "lister@example.com",
          pinned: false,
          width: 3840,
          height: 2160,
          native_width: 1,
          native_height: 1,
          upscaled: true,
        },
      });
    }
    await env.ART.put("notes/keep.txt", "leave me");

    const page = await call(app, "/list?limit=2", {}, token);
    const listed = await readJson(page);
    const listedItems = listed.items as Array<{ id: string }>;
    expect(listedItems.map((item) => item.id)).toEqual([newer, middle]);
    expect(listed.has_more).toBe(true);
    const rest = await call(app, `/list?limit=2&cursor=${encodeURIComponent(String(listed.cursor))}`, {}, token);
    const restBody = await readJson(rest);
    const restItems = restBody.items as Array<{ id: string }>;
    expect(restItems.map((item) => item.id)).toContain(older);

    const pinned = await call(app, `/img/${older}/pin`, { method: "POST" }, token);
    expect((await readJson(pinned)).pinned).toBe(true);
    const unpinned = await call(app, `/img/${older}/unpin`, { method: "POST" }, token);
    expect((await readJson(unpinned)).pinned).toBe(false);

    const removed = await call(app, `/img/${middle}`, { method: "DELETE" }, token);
    expect(removed.status).toBe(200);
    expect((await call(app, `/img/${middle}`, {}, token)).status).toBe(404);
    expect(await (await env.ART.get("notes/keep.txt"))?.text()).toBe("leave me");
  });

  it("escapes prompts in the gallery and blocks cross-site posts", async () => {
    const app = appFor();
    const token = await jwtFor("gallery", "gallery@example.com");
    const id = newImageId(1_700_000_100_000, "dddddddddddd");
    await putImage(env.ART, {
      id,
      full: TINY_JPEG,
      thumb: TINY_JPEG,
      record: {
        id,
        prompt: `<script>alert(1)</script>`,
        style: "",
        model: "test",
        created_at: "2026-12-06T00:00:00.000Z",
        requester: "gallery@example.com",
        pinned: false,
        width: 3840,
        height: 2160,
        native_width: 1,
        native_height: 1,
        upscaled: true,
      },
    });
    const html = await (await call(app, "/", {}, token)).text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("Resend to TV");

    const blocked = await call(app, `/img/${id}/pin`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    }, token);
    expect(blocked.status).toBe(403);
    const form = await call(app, `/img/${id}/pin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      body: "",
    }, token);
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toContain("resent=");
  });

  it("returns 202 and finishes in the background when asked not to wait", async () => {
    let ran = false;
    const app = appFor({
      generate: async () => {
        ran = true;
        return { bytes: TINY_JPEG, model: "background" };
      },
    });
    const token = await jwtFor("async-user", "async@example.com");
    const response = await call(app, "/generate?wait=0", {
      method: "POST",
      headers: { "content-type": "application/json", prefer: "respond-async" },
      body: JSON.stringify({ prompt: "later" }),
    }, token);
    expect(response.status).toBe(202);
    const pending = await readJson(response);
    expect(pending.status).toBe("pending");
    expect(ran).toBe(true);
    const ready = await call(app, `/status/${String(pending.id)}`, {}, token);
    expect((await readJson(ready)).status).toBe("ready");
  });

  it("names a service token as the requester", async () => {
    const app = appFor();
    const token = await jwtFor("svc-shortcut", undefined, "shortcut");
    const response = await call(app, "/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "from the phone" }),
    }, token);
    expect((await readJson(response)).requester).toBe("shortcut");
  });
});
