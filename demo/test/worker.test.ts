/**
 * The Worker entry: one app and one auth per isolate (env), so the plugin's
 * operator token is cached across requests, and the scheduled sweep reuses it.
 */
import { getMigrations } from "better-auth/db/migration";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeAnthropic } from "../../test/helpers/fake-anthropic";
import type { DemoEnv } from "../src/env";
import { instanceFor } from "../src/instance";
import worker from "../src/worker";
import { type Demo, guest, linkGuest, MIN, testEnv } from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

function workerCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(pending) };
}

/** A Demo whose requests all go through the Worker's default export. */
async function workerDemo(): Promise<Demo> {
  const fake = createFakeAnthropic();
  vi.useFakeTimers({ toFake: ["Date"], now: fake.now() });
  vi.stubGlobal("fetch", fake.fetch);
  const advance = (ms: number) => {
    fake.advance(ms);
    vi.setSystemTime(fake.now());
  };
  const env: DemoEnv = { ...testEnv(), DB: new Database(":memory:") as unknown as D1Database };
  const { auth } = instanceFor(env);
  fake.setJwksSource(() => auth.api.claudeBillingJwks());
  await (await getMigrations(auth.options)).runMigrations();
  await auth.api.claudeBillingSetup();
  advance(16 * MIN);

  const { ctx } = workerCtx();
  const app = {
    request: (path: string, init: RequestInit, e: DemoEnv) =>
      // biome-ignore lint/style/noNonNullAssertion: the Worker defines fetch
      worker.fetch!(new Request(new URL(path, e.BETTER_AUTH_URL), init) as never, e, ctx),
  } as unknown as Demo["app"];
  return { app, auth, fake, env, now: fake.now, advance };
}

const operatorExchanges = (demo: Demo) =>
  demo.fake.calls.filter((c) => c.route === "operator").length;

describe("worker", () => {
  it("builds one app and auth per env", () => {
    const env = { ...testEnv(), DB: new Database(":memory:") as unknown as D1Database };
    expect(instanceFor(env)).toBe(instanceFor(env));
    expect(instanceFor({ ...env })).not.toBe(instanceFor(env));
  });

  it("reuses the operator token across requests and in the scheduled sweep", async () => {
    const demo = await workerDemo();
    const headers = await guest(demo.app, demo.env);
    const { res } = await linkGuest(demo, headers);
    expect(res.status).toBe(302);
    for (let i = 0; i < 2; i++) {
      const h = new Headers(headers);
      h.set("content-type", "application/json");
      const sent = await demo.app.request(
        "/demo/message",
        { method: "POST", headers: h, body: JSON.stringify({ prompt: "hi" }) },
        demo.env,
      );
      expect(sent.status).toBe(200);
    }
    expect(operatorExchanges(demo)).toBe(1);

    demo.advance(31 * MIN);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { ctx, settle } = workerCtx();
    // biome-ignore lint/style/noNonNullAssertion: the Worker defines scheduled
    await worker.scheduled!({} as ScheduledController, demo.env, ctx);
    await settle();
    expect(log).toHaveBeenCalledWith("sweep", expect.objectContaining({ deletedGuests: 1 }));
    log.mockRestore();
    expect(demo.fake.calls.some((c) => c.route === "profiles.unlink" || c.route === "revoke")).toBe(
      true,
    );
    expect(operatorExchanges(demo)).toBe(1);
  });

  it("logs a failed sweep instead of rejecting", async () => {
    const demo = await workerDemo();
    const ctx0 = await demo.auth.$context;
    vi.spyOn(ctx0.adapter, "findMany").mockRejectedValue(new Error("D1 down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, settle } = workerCtx();
    // biome-ignore lint/style/noNonNullAssertion: the Worker defines scheduled
    await worker.scheduled!({} as ScheduledController, demo.env, ctx);
    await expect(settle()).resolves.toBeDefined();
    expect(error).toHaveBeenCalledWith("sweep failed", expect.any(Error));
    vi.restoreAllMocks();
  });
});
