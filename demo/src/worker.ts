import { createApp } from "./app";
import { createAuth } from "./auth";
import type { DemoEnv } from "./env";
import { sweep } from "./sweep";

// Workers' fetch throws "Illegal invocation" when called as a method of another
// object, which is how the plugin calls its `fetch` option (default: globalThis.fetch).
const workersFetch: typeof fetch = (input, init) => fetch(input, init);

export default {
  fetch(req, env, ctx) {
    return createApp(env, { database: env.DB, fetch: workersFetch }).fetch(req, env, ctx);
  },
  /** Cron Trigger (every 30 minutes): remove guests older than 30 minutes. */
  scheduled(_event, env, ctx) {
    ctx.waitUntil(
      sweep(createAuth(env, { database: env.DB, fetch: workersFetch }), Date.now()).then((result) =>
        console.log("sweep", result),
      ),
    );
  },
} satisfies ExportedHandler<DemoEnv>;
