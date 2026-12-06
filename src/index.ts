import { createApp } from "./app";

export { createApp } from "./app";
export { RateLimiter } from "./rate-limit";

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return Promise.resolve(app.fetch(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
