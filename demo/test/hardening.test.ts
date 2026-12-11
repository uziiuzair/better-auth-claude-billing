/** Error handling, security headers and setup guards of the Worker-served routes. */
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { guest, linkGuest, makeDemo, testEnv } from "./helpers";

// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
type Json = any;

describe("errors", () => {
  it("answers an unexpected error with JSON, never a stack trace", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    vi.spyOn(demo.auth.api, "claudeBillingStatus").mockRejectedValue(
      new Error("D1_ERROR: secret detail at /src/app.ts:42"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await demo.app.request("/demo/state", { headers }, demo.env);
    vi.restoreAllMocks();
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/json");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: { code: "INTERNAL", message: "Something went wrong" },
    });
    expect(text).not.toContain("secret");
    expect(error).toHaveBeenCalled();
  });

  it("keeps the original error when the refund itself fails", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    expect((await linkGuest(demo, headers)).res.status).toBe(302);
    demo.fake.fail("messages", "network");
    const ctx = await demo.auth.$context;
    const real = ctx.adapter.incrementOne.bind(ctx.adapter);
    vi.spyOn(ctx.adapter, "incrementOne").mockImplementation(async (args) => {
      if (args.increment.count === -1) throw new Error("D1 refund failed");
      return real(args);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = new Headers(headers);
    h.set("content-type", "application/json");
    const res = await demo.app.request(
      "/demo/message",
      { method: "POST", headers: h, body: JSON.stringify({ prompt: "hi" }) },
      demo.env,
    );
    vi.restoreAllMocks();
    expect(res.status).toBe(503);
    expect(((await res.json()) as Json).error.code).toBe("ANTHROPIC_UNAVAILABLE");
    expect(error).toHaveBeenCalledWith("demo: refund failed", expect.any(Error));
  });
});

describe("security headers", () => {
  it("are set on /demo, /api and /admin responses, redirects included", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const { res: redirect } = await linkGuest(demo, headers);
    const responses = [
      await demo.app.request("/demo/state", {}, demo.env),
      await demo.app.request("/api/auth/get-session", { headers }, demo.env),
      await demo.app.request("/admin/setup", { method: "POST" }, demo.env),
      redirect,
    ];
    for (const res of responses) {
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    }
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBeTruthy();
  });
});

describe("POST /admin/setup", () => {
  const post = (env: ReturnType<typeof testEnv>) =>
    createApp(env, { database: null }).request(
      "/admin/setup",
      { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` } },
      env,
    );

  it("refuses a non-https BETTER_AUTH_URL in production", async () => {
    const env = testEnv();
    delete env.FAKE_ORIGIN;
    const res = await post(env);
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error.code).toBe("BAD_BETTER_AUTH_URL");
  });
});

describe("guest limit", () => {
  it("ignores x-forwarded-for: without cf-connecting-ip every guest shares one bucket", async () => {
    const demo = await makeDemo();
    const statuses: number[] = [];
    let last: Json;
    for (let i = 0; i < 6; i++) {
      demo.advance(11_000); // past Better Auth's own sign-in rate-limit window
      const res = await demo.app.request(
        "/api/auth/sign-in/anonymous",
        {
          method: "POST",
          headers: { origin: demo.env.BETTER_AUTH_URL, "x-forwarded-for": `192.0.2.${i}` },
        },
        demo.env,
      );
      statuses.push(res.status);
      last = await res.json();
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(last.code).toBe("TOO_MANY_GUESTS");
  });
});
