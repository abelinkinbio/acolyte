interface Env {
  // Deployed with `npx wrangler secret put REPLICATE_API_TOKEN`. Not a var, so
  // `wrangler types` does not emit it.
  REPLICATE_API_TOKEN?: string;
}
