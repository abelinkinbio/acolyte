import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { authenticate } from "../src/auth";
import type { JWK } from "jose";
import { makeTestKeys, signAccessJwt, useAccess } from "./helpers";

let privateJwk: JWK;
let issuer = "";

beforeAll(async () => {
  const keys = await makeTestKeys();
  privateJwk = keys.privateJwk;
  useAccess(keys.publicJwk);
  issuer = new URL(env.TEAM_DOMAIN).origin;
});

function request(jwt?: string): Request {
  const headers = new Headers();
  if (jwt) headers.set("Cf-Access-Jwt-Assertion", jwt);
  return new Request("https://frame.example/list", { headers });
}

function rejectionStatus(result: Awaited<ReturnType<typeof authenticate>>): number {
  if (!(result instanceof Response)) throw new Error("expected a rejection");
  return result.status;
}

describe("authenticate", () => {
  it("rejects a missing or invalid assertion", async () => {
    expect(rejectionStatus(await authenticate(request(), env))).toBe(403);
    const wrong = await signAccessJwt(privateJwk, { iss: issuer, aud: "someone-else", email: "a@example.com" });
    expect(rejectionStatus(await authenticate(request(wrong), env))).toBe(403);
    const expired = await signAccessJwt(privateJwk, {
      iss: issuer,
      aud: env.POLICY_AUD,
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    expect(rejectionStatus(await authenticate(request(expired), env))).toBe(403);
  });

  it("accepts a family email and a service token name", async () => {
    const emailJwt = await signAccessJwt(privateJwk, {
      iss: issuer,
      aud: env.POLICY_AUD,
      sub: "sawyer-id",
      email: "sawyer@example.com",
    });
    const emailId = await authenticate(request(emailJwt), env);
    expect(emailId).toMatchObject({ sub: "sawyer-id", requester: "sawyer@example.com" });

    const serviceJwt = await signAccessJwt(privateJwk, {
      iss: issuer,
      aud: env.POLICY_AUD,
      sub: "svc-m1",
      commonName: "m1-sync",
    });
    const serviceId = await authenticate(request(serviceJwt), env);
    expect(serviceId).toMatchObject({ sub: "svc-m1", requester: "m1-sync" });
  });

  it("accepts a service-token JWT with an empty sub and uses common_name", async () => {
    const jwt = await signAccessJwt(privateJwk, { iss: issuer, aud: env.POLICY_AUD, sub: "", commonName: "abc123.access" });
    const id = await authenticate(request(jwt), env);
    expect(id).toMatchObject({ sub: "abc123.access", requester: "abc123.access" });
  });

  it("rejects a JWT with neither sub nor common_name", async () => {
    const jwt = await signAccessJwt(privateJwk, { iss: issuer, aud: env.POLICY_AUD, sub: "" });
    expect(rejectionStatus(await authenticate(request(jwt), env))).toBe(403);
  });
});
