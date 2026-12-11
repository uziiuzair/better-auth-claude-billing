import { getMigrations } from "better-auth/db/migration";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth";
import { MIN, testEnv } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
});

/** How far ahead of Date.now() a freshly set up signing key activates, in ms. */
async function activationDelay(env: ReturnType<typeof testEnv>) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 11) });
  const auth = createAuth(env, { database: new Database(":memory:") });
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  const setup = await auth.api.claudeBillingSetup();
  return new Date(setup.activeFrom).getTime() - Date.now();
}

describe("DEV_CLOCK_OFFSET_MS", () => {
  it("is ignored without FAKE_ORIGIN (production)", async () => {
    const env = { ...testEnv(), DEV_CLOCK_OFFSET_MS: String(16 * MIN) };
    delete env.FAKE_ORIGIN;
    expect(await activationDelay(env)).toBe(15 * MIN);
  });

  it("shifts the plugin's clock when FAKE_ORIGIN is set", async () => {
    const env = { ...testEnv(), DEV_CLOCK_OFFSET_MS: String(16 * MIN) };
    expect(await activationDelay(env)).toBe(31 * MIN);
  });
});

describe("POST /admin/setup in fake mode with an offset", () => {
  it("creates the key on the real clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 11) });
    const env = { ...testEnv(), DEV_CLOCK_OFFSET_MS: String(16 * MIN) };
    const deps = { database: new Database(":memory:") };
    const { runMigrations } = await getMigrations(createAuth(env, deps).options);
    await runMigrations();
    const res = await createApp(env, deps).request(
      "/admin/setup",
      { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { activeFrom: string };
    expect(new Date(body.activeFrom).getTime() - Date.now()).toBe(15 * MIN);
  });
});
