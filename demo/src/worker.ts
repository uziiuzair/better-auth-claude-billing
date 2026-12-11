import type { DemoEnv } from "./env";
import { instanceFor } from "./instance";
import { sweep } from "./sweep";

export default {
  fetch(req, env, ctx) {
    return instanceFor(env).app.fetch(req, env, ctx);
  },
  /** Cron Trigger (every 5 minutes): remove guests older than 30 minutes. */
  scheduled(_event, env, ctx) {
    ctx.waitUntil(
      sweep(instanceFor(env).auth, Date.now())
        .then((result) => console.log("sweep", result))
        .catch((err) => console.error("sweep failed", err)),
    );
  },
} satisfies ExportedHandler<DemoEnv>;
