import { createApp } from "./app";
import { createAuth } from "./auth";
import type { DemoEnv } from "./env";
import { sweep } from "./sweep";

export default {
  fetch(req, env, ctx) {
    return createApp(env, { database: env.DB }).fetch(req, env, ctx);
  },
  /** Cron Trigger (every 30 minutes): remove guests older than 30 minutes. */
  scheduled(_event, env, ctx) {
    ctx.waitUntil(
      sweep(createAuth(env, { database: env.DB }), Date.now()).then((result) =>
        console.log("sweep", result),
      ),
    );
  },
} satisfies ExportedHandler<DemoEnv>;
