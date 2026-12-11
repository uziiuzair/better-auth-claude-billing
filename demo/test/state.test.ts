import { describe, expect, it } from "vitest";
import { guest, linkGuest, MIN, makeDemo } from "./helpers";

const ADMIN = "test-admin-token";

async function state(demo: Awaited<ReturnType<typeof makeDemo>>, headers?: Headers) {
  const res = await demo.app.request("/demo/state", { headers }, demo.env);
  expect(res.status).toBe(200);
  // biome-ignore lint/suspicious/noExplicitAny: JSON body in tests
  return (await res.json()) as any;
}

describe("GET /demo/state", () => {
  it("answers { guest: null } without a session", async () => {
    const demo = await makeDemo();
    expect(await state(demo)).toEqual({ guest: null });
  });

  it("describes a fresh guest", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const body = await state(demo, headers);
    expect(typeof body.guest.id).toBe("string");
    expect(body.guest.id.length).toBeGreaterThan(0);
    expect(body.link.status).toBe("not_linked");
    expect(body.messagesLeft).toBe(10);
    expect(body.resetsInSeconds).toBeGreaterThanOrEqual(1790);
    expect(body.resetsInSeconds).toBeLessThanOrEqual(1800);
  });

  it("floors resetsInSeconds at 0 once the guest's 30 minutes are up", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    demo.advance(31 * MIN);
    const body = await state(demo, headers);
    expect(body.resetsInSeconds).toBe(0);
  });

  it("shows a linked guest as linked (linkGuest drives the fake OAuth flow)", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const { res } = await linkGuest(demo, headers);
    expect(res.status).toBe(302);
    const body = await state(demo, headers);
    expect(body.link.status).toBe("linked");
  });
});

describe("admin routes", () => {
  for (const path of ["/admin/migrate", "/admin/setup"]) {
    it(`${path} rejects a missing or wrong token`, async () => {
      const demo = await makeDemo();
      const none = await demo.app.request(path, { method: "POST" }, demo.env);
      expect(none.status).toBe(401);
      const wrong = await demo.app.request(
        path,
        { method: "POST", headers: { authorization: `Bearer ${ADMIN}x` } },
        demo.env,
      );
      expect(wrong.status).toBe(401);
      const raw = await demo.app.request(
        path,
        { method: "POST", headers: { authorization: ADMIN } },
        demo.env,
      );
      expect(raw.status).toBe(401);
    });
  }

  it("/admin/migrate runs with the right token", async () => {
    const demo = await makeDemo();
    const res = await demo.app.request(
      "/admin/migrate",
      { method: "POST", headers: { authorization: `Bearer ${ADMIN}` } },
      demo.env,
    );
    expect(res.status).toBe(200);
  });

  it("/admin/setup returns the issuer, JWKS URL and pending unlinks", async () => {
    const demo = await makeDemo();
    const res = await demo.app.request(
      "/admin/setup",
      { method: "POST", headers: { authorization: `Bearer ${ADMIN}` } },
      demo.env,
    );
    expect(res.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: JSON body in tests
    const body = (await res.json()) as any;
    expect(body.issuer).toBe("http://localhost:8787/api/auth/claude-billing");
    expect(body.jwksUrl).toBe("http://localhost:8787/api/auth/claude-billing/jwks");
    expect(body.pendingUnlinks).toBe(0);
  });

  it("/admin/setup counts link rows whose guest is gone", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    await linkGuest(demo, headers);
    const ctx = await demo.auth.$context;
    const s = await demo.auth.api.getSession({ headers });
    await ctx.adapter.delete({
      model: "user",
      where: [{ field: "id", value: s?.user.id as string }],
    });
    const res = await demo.app.request(
      "/admin/setup",
      { method: "POST", headers: { authorization: `Bearer ${ADMIN}` } },
      demo.env,
    );
    // biome-ignore lint/suspicious/noExplicitAny: JSON body in tests
    expect(((await res.json()) as any).pendingUnlinks).toBe(1);
  });
});

describe("everything else", () => {
  it("falls through to static assets", async () => {
    const demo = await makeDemo();
    const res = await demo.app.request("/nope.txt", {}, demo.env);
    expect(res.status).toBe(404);
  });
});
