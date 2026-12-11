import { createApp } from "./app";
import type { DemoEnv } from "./env";

export default {
  fetch(req, env, ctx) {
    return createApp(env, { database: env.DB }).fetch(req, env, ctx);
  },
} satisfies ExportedHandler<DemoEnv>;
