import { describe, expect, it, vi } from "vitest";
import { calls, type Db, DONE, env, fullLink, row, startLink, userId } from "./helpers/link";

async function linked(opts: Parameters<typeof env>[0] = {}, db: Db = "memory") {
  const e = await env(opts, db);
  const headers = await e.signIn();
  const uid = await userId(e, headers);
  await fullLink(e, headers);
  return { e, headers, uid };
}

describe("status and unlink", () => {
  it("status of fresh user is not_linked", async () => {
    const e = await env();
    const headers = await e.signIn();
    const s = await e.auth.api.claudeBillingStatus({ headers, query: {} });
    expect(s).toMatchObject({ status: "not_linked", linkedAt: null, unlinkedAt: null });
    const r = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(r.status).toBe("not_linked");
    expect(calls(e, "profiles.get")).toHaveLength(0);
    await expect(e.auth.api.claudeBillingStatus({ query: {} })).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it("refresh on a never-linked row does not call Anthropic", async () => {
    const e = await env();
    const headers = await e.signIn();
    await startLink(e, headers);
    const s = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(s.status).toBe("not_linked");
    expect(calls(e, "profiles.get")).toHaveLength(0);
  });

  it("status without refresh does not call Anthropic", async () => {
    const { e, headers } = await linked();
    const s = await e.auth.api.claudeBillingStatus({ headers, query: {} });
    expect(s.status).toBe("linked");
    expect(s.linkedAt).toBeTruthy();
    expect(calls(e, "profiles.get")).toHaveLength(0);
  });

  it("refresh reconciles admin revoke", async () => {
    const onUnlinked = vi.fn();
    const { e, headers, uid } = await linked({ hooks: { onUnlinked } });
    const r0 = await row(e, uid);
    e.fake.revokeConnection(r0.connectionId, "revoked_by_admin");

    const s = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(s).toMatchObject({ status: "unlinked", unlinkReason: "revoked_by_admin" });
    expect(s.unlinkedAt).toBeTruthy();
    const r = await row(e, uid);
    expect(r.status).toBe("unlinked");
    expect(r.connectionId ?? null).toBeNull();
    expect(onUnlinked).toHaveBeenCalledTimes(1);
    expect(onUnlinked).toHaveBeenCalledWith({ referenceId: uid, reason: "revoked_by_admin" });

    // Reconciling again does not fire the hook again.
    await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(onUnlinked).toHaveBeenCalledTimes(1);
  });

  it("refresh leaves a connected row alone; unknown keeps local status", async () => {
    const onUnlinked = vi.fn();
    const { e, headers } = await linked({ hooks: { onUnlinked } });
    const s = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(s.status).toBe("linked");
    expect(calls(e, "profiles.get")).toHaveLength(1);

    e.fake.fail(
      "profiles.get",
      new Response(JSON.stringify({ connection_status: { type: "mystery" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const u = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(u.status).toBe("linked");
    expect(onUnlinked).not.toHaveBeenCalled();
  });

  it("refresh never promotes a non-linked row to linked", async () => {
    const { e, headers, uid } = await linked();
    const ctx = await e.auth.$context;
    const set = (update: Record<string, unknown>) =>
      ctx.adapter.update({
        model: "claudeBillingLink",
        where: [{ field: "referenceId", value: uid }],
        update,
      });
    await set({ status: "unlinked" });
    const a = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(a.status).toBe("unlinked");
    await set({ status: "not_linked" }); // linkedAt is still set
    const b = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(b.status).toBe("not_linked");
    expect((await row(e, uid)).status).toBe("not_linked");
  });

  it.each(["suspended", "needs_relink"] as const)(
    "unlink revokes a %s row and clears tokens",
    async (status) => {
      const onUnlinked = vi.fn();
      const { e, headers, uid } = await linked({ tokenMode: true, hooks: { onUnlinked } });
      const ctx = await e.auth.$context;
      await ctx.adapter.update({
        model: "claudeBillingLink",
        where: [{ field: "referenceId", value: uid }],
        update: { status },
      });
      const before = await row(e, uid);
      expect(before.refreshToken).toBeTruthy();
      const res = await e.auth.api.claudeBillingUnlink({ headers, body: {} });
      expect(res).toEqual({ status: "unlinked" });
      expect(calls(e, "revoke")).toHaveLength(1);
      expect(calls(e, "revoke")[0]?.body.connection_id).toBe(before.connectionId);
      const r = await row(e, uid);
      expect(r.status).toBe("unlinked");
      expect(r.unlinkReason).toBe("revoked_by_app_owner");
      expect(r.refreshToken ?? null).toBeNull();
      expect(r.accessToken ?? null).toBeNull();
      expect(onUnlinked).toHaveBeenCalledTimes(1);
    },
  );

  it("hook errors do not fail the request", async () => {
    const onUnlinked = vi.fn(() => {
      throw new Error("boom");
    });
    const { e, headers, uid } = await linked({ hooks: { onUnlinked } });
    await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(onUnlinked).toHaveBeenCalledTimes(1);
    expect((await row(e, uid)).status).toBe("unlinked");
  });

  it("unlink revokes at Anthropic and clears tokens", async () => {
    const onUnlinked = vi.fn();
    const { e, headers, uid } = await linked({ tokenMode: true, hooks: { onUnlinked } });
    const before = await row(e, uid);
    expect(before.refreshToken).toBeTruthy();

    const res = await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(res).toEqual({ status: "unlinked" });
    const revokeCalls = calls(e, "revoke");
    expect(revokeCalls).toHaveLength(1);
    expect(revokeCalls[0]?.body.connection_id).toBe(before.connectionId);

    const r = await row(e, uid);
    expect(r.status).toBe("unlinked");
    expect(r.unlinkReason).toBe("revoked_by_app_owner");
    expect(r.connectionId ?? null).toBeNull();
    expect(r.refreshToken ?? null).toBeNull();
    expect(r.accessToken ?? null).toBeNull();
    expect(onUnlinked).toHaveBeenCalledTimes(1);
    expect(onUnlinked).toHaveBeenCalledWith({ referenceId: uid, reason: "revoked_by_app_owner" });

    const s = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(s).toMatchObject({ status: "unlinked", unlinkReason: "revoked_by_app_owner" });
  });

  it("unlink falls back to the user profile when there is no connection id", async () => {
    const { e, headers, uid } = await linked();
    const ctx = await e.auth.$context;
    await ctx.adapter.update({
      model: "claudeBillingLink",
      where: [{ field: "referenceId", value: uid }],
      update: { connectionId: null },
    });
    const r0 = await row(e, uid);
    await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(calls(e, "revoke")[0]?.body.user_profile_id).toBe(r0.userProfileId);
  });

  it("unlink twice is ok", async () => {
    const onUnlinked = vi.fn();
    const { e, headers } = await linked({ hooks: { onUnlinked } });
    await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    const again = await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(again).toEqual({ status: "unlinked" });
    expect(calls(e, "revoke")).toHaveLength(1);
    expect(onUnlinked).toHaveBeenCalledTimes(1);
  });

  it("unlink of a never-linked user is idempotent and calls nothing", async () => {
    const e = await env();
    const headers = await e.signIn();
    const res = await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(res).toEqual({ status: "not_linked" });
    expect(calls(e, "revoke")).toHaveLength(0);
  });

  it("unlink of a row unlinked only locally still unlinks the profile at Anthropic", async () => {
    const { e, headers, uid } = await linked();
    const r0 = await row(e, uid);
    const ctx = await e.auth.$context;
    await ctx.adapter.update({
      model: "claudeBillingLink",
      where: [{ field: "id", value: r0.id }],
      update: { status: "unlinked", connectionId: null, unlinkReason: "billing_not_authorized" },
    });
    const res = await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(res).toEqual({ status: "unlinked" });
    const unlinks = calls(e, "profiles.unlink");
    expect(unlinks).toHaveLength(1);
    expect(unlinks[0]?.url).toContain(`/v1/user_profiles/${r0.userProfileId}/unlink`);
    expect(unlinks[0]?.headers["anthropic-beta"]).toBe("user-profiles-search-2026-08-30");
    expect(e.fake.state.connections.get(r0.connectionId)?.revoked).toBe(true);
    // The local record (reason, time) is left as it was.
    expect((await row(e, uid)).unlinkReason).toBe("billing_not_authorized");
  });

  it("unlink when Anthropic is down keeps the row linked", async () => {
    const onUnlinked = vi.fn();
    const { e, headers, uid } = await linked({ hooks: { onUnlinked } });
    e.fake.fail("revoke", new Response("{}", { status: 503 }));
    await expect(e.auth.api.claudeBillingUnlink({ headers, body: {} })).rejects.toMatchObject({
      statusCode: 503,
      body: { code: "ANTHROPIC_UNAVAILABLE" },
    });
    expect((await row(e, uid)).status).toBe("linked");
    expect(onUnlinked).not.toHaveBeenCalled();
    await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect((await row(e, uid)).status).toBe("unlinked");
    expect(onUnlinked).toHaveBeenCalledTimes(1);
  });

  it.each(["memory", "sqlite"] as const)(
    "concurrent unlink and reconcile fire the hook once (%s)",
    async (db) => {
      const onUnlinked = vi.fn();
      const { e, headers, uid } = await linked({ hooks: { onUnlinked } }, db);
      e.fake.revokeConnection((await row(e, uid)).connectionId, "revoked_by_admin");
      await Promise.all([
        e.auth.api.claudeBillingUnlink({ headers, body: {} }),
        e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } }),
      ]);
      expect(onUnlinked).toHaveBeenCalledTimes(1);
      expect((await row(e, uid)).status).toBe("unlinked");
    },
  );

  it("can link again after unlinking", async () => {
    const { e, headers, uid } = await linked();
    await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    const { res } = await fullLink(e, headers);
    expect(res.headers.get("location")).toBe(DONE);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("org mode unlink checks authorizeCustomer", async () => {
    const authorizeCustomer = vi.fn(() => true);
    const e = await env({ customer: "organization", authorizeCustomer });
    const headers = await e.signIn();
    await startLink(e, headers, { callbackURL: DONE, referenceId: "org_1" });

    authorizeCustomer.mockReturnValue(false);
    await expect(
      e.auth.api.claudeBillingUnlink({ headers, body: { referenceId: "org_1" } }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "CUSTOMER_NOT_AUTHORIZED" } });
    expect(authorizeCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: "org_1", action: "unlink" }),
    );
    await expect(
      e.auth.api.claudeBillingStatus({ headers, query: { referenceId: "org_1" } }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(authorizeCustomer).toHaveBeenLastCalledWith(
      expect.objectContaining({ referenceId: "org_1", action: "status" }),
    );
    expect(calls(e, "revoke")).toHaveLength(0);
  });
});

describe("claudeBillingUnlinkCustomer", () => {
  it("unlinks a linked customer by referenceId", async () => {
    const onUnlinked = vi.fn();
    const { e, uid } = await linked({ hooks: { onUnlinked } });
    const res = await e.auth.api.claudeBillingUnlinkCustomer({ body: { referenceId: uid } });
    expect(res).toEqual({ status: "unlinked" });
    const r = await row(e, uid);
    expect(r.status).toBe("unlinked");
    expect(r.unlinkReason).toBe("revoked_by_app_owner");
    expect(calls(e, "revoke")).toHaveLength(1);
    expect(onUnlinked).toHaveBeenCalledTimes(1);
    expect(onUnlinked).toHaveBeenCalledWith({ referenceId: uid, reason: "revoked_by_app_owner" });
  });

  it("returns not_linked for an unknown referenceId without calling Anthropic", async () => {
    const e = await env();
    const before = e.fake.calls.length;
    const res = await e.auth.api.claudeBillingUnlinkCustomer({ body: { referenceId: "nobody" } });
    expect(res).toEqual({ status: "not_linked" });
    expect(e.fake.calls).toHaveLength(before);
  });

  it("unlinks the profile at Anthropic for an already unlinked row", async () => {
    const { e, uid } = await linked();
    await e.auth.api.claudeBillingUnlinkCustomer({ body: { referenceId: uid } });
    const res = await e.auth.api.claudeBillingUnlinkCustomer({ body: { referenceId: uid } });
    expect(res).toEqual({ status: "unlinked" });
    expect(calls(e, "profiles.unlink")).toHaveLength(1);
  });

  it("keeps the row linked when Anthropic is unreachable", async () => {
    const { e, uid } = await linked();
    e.fake.fail("revoke", "network");
    await expect(
      e.auth.api.claudeBillingUnlinkCustomer({ body: { referenceId: uid } }),
    ).rejects.toMatchObject({ body: { code: "ANTHROPIC_UNAVAILABLE" } });
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("is not mounted over HTTP", async () => {
    const e = await env();
    const res = await e.auth.handler(
      new Request(`${e.base}/claude-billing/unlink-customer`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ referenceId: "x" }),
      }),
    );
    expect(res.status).toBe(404);
  });
});
