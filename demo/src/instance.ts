/**
 * One app and one Better Auth instance per isolate. Bindings and secrets do
 * not change within an isolate, so building once lets the plugin's operator
 * token cache (keyed on the plugin instance) work across requests, and spares
 * every request the cost of `betterAuth()` construction. Keyed by the env
 * object's identity: a new env (another isolate, or a test) gets its own.
 */
import { createApp } from "./app";
import { createAuth, type DemoAuth } from "./auth";
import type { DemoEnv } from "./env";

export interface Instance {
  app: ReturnType<typeof createApp>;
  auth: DemoAuth;
}

const instances = new WeakMap<DemoEnv, Instance>();

export function instanceFor(env: DemoEnv): Instance {
  let instance = instances.get(env);
  if (!instance) {
    const deps = { database: env.DB };
    // createApp and createAuth share one auth for the same deps object.
    instance = { app: createApp(env, deps), auth: createAuth(env, deps) };
    instances.set(env, instance);
  }
  return instance;
}
