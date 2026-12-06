import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { logError } from "./log";

export type Identity = {
  sub: string;
  requester: string;
  email?: string;
};

type Jwks = ReturnType<typeof createRemoteJWKSet>;

let cached: { domain: string; jwks: Jwks } | null = null;

export function resetJwksCache(): void {
  cached = null;
}

function teamOrigin(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:") {
    throw new Error("TEAM_DOMAIN must use https");
  }
  return url.origin;
}

function jwksFor(teamDomain: string): Jwks {
  const domain = teamOrigin(teamDomain);
  if (cached?.domain === domain) return cached.jwks;
  const jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", domain));
  cached = { domain, jwks };
  return jwks;
}

// Access service-token JWTs carry an empty `sub` and put the token's client id in
// `common_name`, so the identity falls back to `common_name` when `sub` is empty.
function identityOf(payload: JWTPayload): string {
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const commonName = typeof payload.common_name === "string" ? payload.common_name.trim() : "";
  return sub || commonName;
}

function requesterOf(payload: JWTPayload, sub: string): { requester: string; email?: string } {
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  const commonName = typeof payload.common_name === "string" ? payload.common_name.trim() : "";
  const requester = (email || commonName || sub).slice(0, 200);
  return email ? { requester, email: email.slice(0, 200) } : { requester };
}

export async function authenticate(request: Request, env: Env): Promise<Identity | Response> {
  if (!env.TEAM_DOMAIN || !env.POLICY_AUD) {
    return Response.json({ error: "access_not_configured" }, { status: 503 });
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) {
    return Response.json({ error: "unauthorized" }, { status: 403 });
  }
  try {
    const domain = teamOrigin(env.TEAM_DOMAIN);
    const { payload } = await jwtVerify(token, jwksFor(domain), {
      issuer: domain,
      audience: env.POLICY_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iss", "aud"],
    });
    const id = identityOf(payload);
    if (!id) {
      return Response.json({ error: "unauthorized" }, { status: 403 });
    }
    const who = requesterOf(payload, id);
    return { sub: id.slice(0, 200), ...who };
  } catch (err) {
    logError("access_jwt_rejected", err);
    return Response.json({ error: "unauthorized" }, { status: 403 });
  }
}
