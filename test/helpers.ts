import { exportJWK, importJWK, SignJWT, type JWK } from "jose";
import { resetJwksCache } from "../src/auth";

export const TINY_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

export const TINY_JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x00, 0x11, 0x00, 0xff, 0xd9,
]);

export async function makeTestKeys(): Promise<{ privateJwk: JWK; publicJwk: JWK }> {
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in key) || !("publicKey" in key)) {
    throw new Error("expected an RSA key pair");
  }
  const privateJwk = await exportJWK(key.privateKey);
  const publicJwk = await exportJWK(key.publicKey);
  privateJwk.alg = "RS256";
  privateJwk.kid = "test-key";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";
  publicJwk.kid = "test-key";
  return { privateJwk, publicJwk };
}

export async function signAccessJwt(
  privateJwk: JWK,
  options: { iss: string; aud: string; sub?: string; email?: string; commonName?: string; exp?: number },
): Promise<string> {
  const key = await importJWK(privateJwk, "RS256");
  const claims: Record<string, string> = {};
  if (options.email) claims.email = options.email;
  if (options.commonName) claims.common_name = options.commonName;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(options.iss)
    .setAudience(options.aud)
    .setSubject(options.sub ?? "user-1")
    .setIssuedAt()
    .setExpirationTime(options.exp ?? "2h")
    .sign(key);
}

export function installCertsFetch(publicJwk: JWK): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/cdn-cgi/access/certs")) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return original(input, init);
  };
  return () => {
    globalThis.fetch = original;
  };
}

export function testContext(): ExecutionContext & { flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
    async flush() {
      await Promise.all(pending);
    },
  };
  return ctx as ExecutionContext & { flush: () => Promise<void> };
}

export function useAccess(publicJwk: JWK): void {
  resetJwksCache();
  installCertsFetch(publicJwk);
}
