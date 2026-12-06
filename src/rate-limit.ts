import { DurableObject } from "cloudflare:workers";

export type RateDecision = {
  allowed: boolean;
  remaining: number;
  resetAt: number;
};

function asNumber(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  return Number(value);
}

export class RateLimiter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS hits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at_ms INTEGER NOT NULL
        )
      `);
      this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS hits_at ON hits (at_ms)`);
    });
  }

  async attempt(limit: number, windowMs: number): Promise<RateDecision> {
    const now = Date.now();
    const windowStart = now - windowMs;
    return this.ctx.storage.transaction(async () => {
      this.ctx.storage.sql.exec(`DELETE FROM hits WHERE at_ms < ?`, windowStart);
      const countRow = this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM hits`).one();
      const count = asNumber(countRow.n);
      if (count >= limit) {
        const oldest = this.ctx.storage.sql
          .exec<{ at_ms: number }>(`SELECT at_ms FROM hits ORDER BY at_ms ASC LIMIT 1`)
          .one();
        return { allowed: false, remaining: 0, resetAt: asNumber(oldest.at_ms) + windowMs };
      }
      this.ctx.storage.sql.exec(`INSERT INTO hits (at_ms) VALUES (?)`, now);
      return { allowed: true, remaining: Math.max(0, limit - count - 1), resetAt: now + windowMs };
    });
  }
}
