import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBilledAnthropic } from "../src/anthropic-client";
import { ClaudeBillingError, handleClaudeBillingError } from "../src/index";
import { FAKE_ORIGIN } from "./helpers/fake-anthropic";
import {
  BASE,
  callback,
  calls,
  type Db,
  DONE,
  type Env,
  env,
  fullLink,
  ISS,
  row,
  startLink,
  userId,
} from "./helpers/link";

const BILLING_BETA = "user-profiles-billing-2026-10-01";
const POLICY = { type: "billing_policy", bill_to: "user_profile" };

async function linked(opts: Parameters<typeof env>[0] = {}, db: Db = "memory") {
  const e = await env(opts, db);
  const headers = await e.signIn();
  const uid = await userId(e, headers);
  await fullLink(e, headers);
  return { e, headers, uid };
}

const ask = (client: Anthropic) =>
  client.messages.create({
    model: "claude-fake",
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  });

const lastMessage = (e: Env) => calls(e, "messages").at(-1);

describe("billing context", () => {
  it("context from session has exact headers and billingPolicy", async () => {
    const { e, headers, uid } = await linked();
    const r = await row(e, uid);
    const c = await e.auth.api.getClaudeBillingContext({ headers });
    expect(c.referenceId).toBe(uid);
    expect(c.userProfileId).toBe(r.userProfileId);
    expect(c.userProfileId.startsWith("uprof_")).toBe(true);
    expect(e.fake.state.operatorTokens.has(c.operatorToken)).toBe(true);
    expect(c.headers).toEqual({
      authorization: `Bearer ${c.operatorToken}`,
      "anthropic-version": "2026-10-21",
      "anthropic-beta": BILLING_BETA,
      "anthropic-user-profile-id": r.userProfileId,
    });
    expect(c.billingPolicy).toEqual(POLICY);

    // The context works as-is for a raw fetch.
    const res = await e.fake.fetch("https://fake-anthropic.test/v1/messages", {
      method: "POST",
      headers: { ...c.headers, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-fake",
        max_tokens: 1,
        messages: [],
        billing_policy: c.billingPolicy,
      }),
    });
    expect(res.status).toBe(200);
  });

  it("context endpoint is not reachable over HTTP", async () => {
    const { e, headers } = await linked();
    const res = await e.auth.handler(
      new Request(`${BASE}/claude-billing/context`, {
        method: "POST",
        headers: { ...Object.fromEntries(headers), "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(404);
  });

  it("referenceId form works without session", async () => {
    const { e, uid } = await linked();
    const c = await e.auth.api.getClaudeBillingContext({ body: { referenceId: uid } });
    expect(c.referenceId).toBe(uid);
    expect(c.headers["anthropic-user-profile-id"]).toBe((await row(e, uid)).userProfileId);
  });

  it("user mode: headers + the session user's referenceId bills them; another referenceId → 403", async () => {
    const { e, headers, uid } = await linked();
    const c = await e.auth.api.getClaudeBillingContext({ headers, body: { referenceId: uid } });
    expect(c.referenceId).toBe(uid);
    const second = await e.signIn();
    const secondId = await userId(e, second);
    await fullLink(e, second);
    await expect(
      e.auth.api.getClaudeBillingContext({ headers, body: { referenceId: secondId } }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "CUSTOMER_NOT_AUTHORIZED" } });
  });

  it("headers without a session + referenceId → 401, never the trusted form", async () => {
    const { e, uid } = await linked();
    await expect(
      e.auth.api.getClaudeBillingContext({ headers: new Headers(), body: { referenceId: uid } }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("neither headers nor referenceId → 400", async () => {
    const { e } = await linked();
    await expect(e.auth.api.getClaudeBillingContext({})).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("not linked → NOT_LINKED", async () => {
    const e = await env();
    const headers = await e.signIn();
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      body: { code: "NOT_LINKED" },
    });
    // A row that exists but never completed linking.
    await startLink(e, headers);
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      body: { code: "NOT_LINKED" },
    });
    await expect(
      e.auth.api.getClaudeBillingContext({ body: { referenceId: "nobody" } }),
    ).rejects.toMatchObject({ body: { code: "NOT_LINKED" } });
    expect(calls(e, "operator")).toHaveLength(1); // only the profile creation's
  });

  it("needs_relink → NEEDS_RELINK; suspended → NOT_BILLABLE; unlinked → NOT_LINKED", async () => {
    const { e, headers, uid } = await linked();
    const ctx = await e.auth.$context;
    const set = (status: string) =>
      ctx.adapter.update({
        model: "claudeBillingLink",
        where: [{ field: "referenceId", value: uid }],
        update: { status },
      });
    await set("needs_relink");
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      body: { code: "NEEDS_RELINK" },
    });
    await set("suspended");
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      body: { code: "NOT_BILLABLE" },
    });
    await set("unlinked");
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      body: { code: "NOT_LINKED" },
    });
  });

  it("session without login → 401", async () => {
    const { e } = await linked();
    await expect(
      e.auth.api.getClaudeBillingContext({ headers: new Headers() }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("org mode uses the active organization and authorizeCustomer with action bill", async () => {
    const authorizeCustomer = vi.fn(() => true);
    const e = await env({ customer: "organization", authorizeCustomer });
    const headers = await e.signIn();
    const s = await startLink(e, headers, { callbackURL: DONE, referenceId: "org_1" });
    const code = e.fake.approve(s.requestUri);
    await callback(e, { code, state: s.state, iss: ISS }, s.browser);
    expect((await row(e, "org_1")).status).toBe("linked");

    const ctx = await e.auth.$context;
    await ctx.adapter.updateMany({
      model: "session",
      where: [{ field: "userId", value: await userId(e, headers) }],
      update: { activeOrganizationId: "org_1" },
    });
    const c = await e.auth.api.getClaudeBillingContext({ headers });
    expect(c.referenceId).toBe("org_1");
    expect(authorizeCustomer).toHaveBeenLastCalledWith(
      expect.objectContaining({ referenceId: "org_1", action: "bill" }),
    );

    authorizeCustomer.mockReturnValue(false);
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "CUSTOMER_NOT_AUTHORIZED" },
    });
  });
});

describe("session form naming an organization", () => {
  async function twoOrgs(opts: Parameters<typeof env>[0] = {}) {
    const authorizeCustomer = vi.fn(() => true);
    const e = await env({ customer: "organization", authorizeCustomer, ...opts });
    const headers = await e.signIn();
    for (const org of ["org_1", "org_2"]) {
      const s = await startLink(e, headers, { callbackURL: DONE, referenceId: org });
      const code = e.fake.approve(s.requestUri);
      await callback(e, { code, state: s.state, iss: ISS }, s.browser);
      expect((await row(e, org)).status).toBe("linked");
    }
    const ctx = await e.auth.$context;
    await ctx.adapter.updateMany({
      model: "session",
      where: [{ field: "userId", value: await userId(e, headers) }],
      update: { activeOrganizationId: "org_1" },
    });
    authorizeCustomer.mockClear();
    return { e, headers, authorizeCustomer };
  }

  it("getClaudeBillingContext({ headers, referenceId }) bills the named organization after authorizeCustomer", async () => {
    const { e, headers, authorizeCustomer } = await twoOrgs();
    const c = await e.auth.api.getClaudeBillingContext({
      headers,
      body: { referenceId: "org_2" },
    });
    expect(c.referenceId).toBe("org_2");
    expect(c.userProfileId).toBe((await row(e, "org_2")).userProfileId);
    expect(authorizeCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: "org_2", action: "bill" }),
    );
    authorizeCustomer.mockReturnValue(false);
    await expect(
      e.auth.api.getClaudeBillingContext({ headers, body: { referenceId: "org_2" } }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "CUSTOMER_NOT_AUTHORIZED" } });
  });

  it("createBilledAnthropic({ headers, referenceId }) bills the named organization", async () => {
    const { e, headers, authorizeCustomer } = await twoOrgs();
    const client = await createBilledAnthropic(e.auth, { headers, referenceId: "org_2" });
    await ask(client);
    expect(lastMessage(e)?.headers["anthropic-user-profile-id"]).toBe(
      (await row(e, "org_2")).userProfileId,
    );
    authorizeCustomer.mockReturnValue(false);
    await expect(
      createBilledAnthropic(e.auth, { headers, referenceId: "org_2" }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("getClaudeBillingAccessToken({ headers, referenceId }) uses authorizeCustomer with access-token", async () => {
    const { e, headers, authorizeCustomer } = await twoOrgs({ tokenMode: true });
    const t = await e.auth.api.getClaudeBillingAccessToken({
      headers,
      body: { referenceId: "org_2" },
    });
    expect(t.referenceId).toBe("org_2");
    expect(authorizeCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: "org_2", action: "access-token" }),
    );
    authorizeCustomer.mockReturnValue(false);
    await expect(
      e.auth.api.getClaudeBillingAccessToken({ headers, body: { referenceId: "org_2" } }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("createBilledAnthropic", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("SDK client sends billing headers and body", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-from-env");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://wrong.example");
    const { e, headers, uid } = await linked();
    const r = await row(e, uid);
    const client = await createBilledAnthropic(e.auth, { headers });
    expect(client).toBeInstanceOf(Anthropic);

    const msg = await client.messages.create({
      model: "claude-fake",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
      // A caller-supplied policy is overwritten.
      // @ts-expect-error not in the SDK's params
      billing_policy: { type: "billing_policy", bill_to: "organization" },
    });
    expect(msg.content[0]).toMatchObject({ type: "text", text: "ok" });

    const call = lastMessage(e);
    expect(call?.url).toBe("https://fake-anthropic.test/v1/messages");
    expect(call?.headers.authorization).toMatch(/^Bearer /);
    expect(e.fake.state.operatorTokens.has(call?.headers.authorization?.slice(7) ?? "")).toBe(true);
    expect(call?.headers["x-api-key"]).toBeUndefined();
    expect(call?.headers["anthropic-version"]).toBe("2026-10-21");
    expect(call?.headers["anthropic-beta"]?.split(",")).toContain(BILLING_BETA);
    expect(call?.headers["anthropic-user-profile-id"]).toBe(r.userProfileId);
    expect(call?.body.billing_policy).toEqual(POLICY);
    expect(call?.body.model).toBe("claude-fake");
  });

  it("unsupported endpoints are refused before any token or network call", async () => {
    const { e, uid } = await linked();
    const client = await createBilledAnthropic(e.auth, { referenceId: uid });
    const sent = e.fake.calls.length;
    const minted = calls(e, "operator").length;
    const refused = async (p: Promise<unknown>) => {
      const err = await p.then(
        () => undefined,
        (x) => x,
      );
      // Thrown as-is (not wrapped or retried by the SDK).
      expect(err).toBeInstanceOf(ClaudeBillingError);
      expect(err).toMatchObject({ code: "NOT_BILLABLE" });
      expect(String(err.message)).toMatch(/not supported by linked billing/);
    };
    await refused(
      client.messages.batches.create({
        requests: [
          {
            custom_id: "a",
            params: { model: "claude-fake", max_tokens: 1, messages: [] },
          },
        ],
      }),
    );
    await refused(client.post("/v1/complete", { body: { model: "claude-fake", prompt: "hi" } }));
    await refused(client.post("/v1/messages/", { body: { model: "claude-fake" } }));
    await refused(client.get("/v1/files"));
    expect(e.fake.calls.length).toBe(sent);
    expect(calls(e, "operator")).toHaveLength(minted);
  });

  it("works under an apiHost with a path prefix and forces anthropic-version", async () => {
    const prefix = "/proxy";
    let fetchImpl: typeof fetch = () => Promise.reject(new Error("unset"));
    const stripping: typeof fetch = (input, init) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      if (u.pathname.startsWith(prefix)) u.pathname = u.pathname.slice(prefix.length);
      return fetchImpl(u, init);
    };
    const e = await env({ apiHost: `${FAKE_ORIGIN}${prefix}/`, fetch: stripping });
    fetchImpl = e.fake.fetch;
    const headers = await e.signIn();
    await fullLink(e, headers);
    const client = await createBilledAnthropic(e.auth, { headers });
    await client.messages.create(
      { model: "claude-fake", max_tokens: 1, messages: [{ role: "user", content: "hi" }] },
      { headers: { "anthropic-version": "1999-01-01" } },
    );
    const call = lastMessage(e);
    expect(call?.body.billing_policy).toEqual(POLICY);
    expect(call?.headers["anthropic-version"]).toBe("2026-10-21");
  });

  it("keeps caller betas, injects into count_tokens, not into other paths", async () => {
    const { e, uid } = await linked();
    const client = await createBilledAnthropic(e.auth, { referenceId: uid });
    await client.beta.messages.create({
      model: "claude-fake",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
      betas: ["some-other-beta-2025-01-01"],
    });
    const call = lastMessage(e);
    expect(call?.headers["anthropic-beta"]?.split(",")).toEqual(
      expect.arrayContaining(["some-other-beta-2025-01-01", BILLING_BETA]),
    );
    expect(call?.body.billing_policy).toEqual(POLICY);

    // The fake has no count_tokens route (404), but the request is recorded.
    await expect(
      client.messages.countTokens({
        model: "claude-fake",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toBeInstanceOf(Anthropic.APIError);
    const ct = e.fake.calls.find((c) => c.url.includes("/v1/messages/count_tokens"));
    expect(ct?.body.billing_policy).toEqual(POLICY);

    await expect(client.models.list()).rejects.toBeInstanceOf(Anthropic.APIError);
    const models = e.fake.calls.find((c) => c.url.includes("/v1/models"));
    expect(models?.body).toBeUndefined();
    expect(models?.headers["anthropic-user-profile-id"]).toBeDefined();
  });

  it("uses a fresh operator token on every request", async () => {
    const { e, uid } = await linked();
    const client = await createBilledAnthropic(e.auth, { referenceId: uid });
    await ask(client);
    const first = lastMessage(e)?.headers.authorization;
    const minted = calls(e, "operator").length;
    e.clock.advance(60 * 60_000); // the operator token has expired
    await ask(client);
    expect(calls(e, "operator")).toHaveLength(minted + 1);
    expect(lastMessage(e)?.headers.authorization).not.toBe(first);
  });

  it("401 invalidates the operator token without retrying", async () => {
    const { e, uid } = await linked();
    const client = await createBilledAnthropic(e.auth, { referenceId: uid });
    await ask(client);
    const minted = calls(e, "operator").length;
    const sent = calls(e, "messages").length;
    e.fake.fail(
      "messages",
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: "bad token" },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    );
    await expect(ask(client)).rejects.toBeInstanceOf(Anthropic.AuthenticationError);
    expect(calls(e, "messages")).toHaveLength(sent + 1);
    expect(calls(e, "operator")).toHaveLength(minted);
    await ask(client);
    expect(calls(e, "operator")).toHaveLength(minted + 1);
  });

  it("as customer is not available in operator mode", async () => {
    const { e, uid } = await linked();
    await expect(
      createBilledAnthropic(e.auth, { referenceId: uid }, { as: "customer" }),
    ).rejects.toMatchObject({ code: "TOKEN_MODE_DISABLED" });
  });

  it("not linked → NOT_LINKED, no client", async () => {
    const e = await env();
    const headers = await e.signIn();
    await expect(createBilledAnthropic(e.auth, { headers })).rejects.toMatchObject({
      body: { code: "NOT_LINKED" },
    });
  });

  it("403 within 15 s of link does not unlink", async () => {
    const onUnlinked = vi.fn();
    const onBillingError = vi.fn();
    const e = await env({ hooks: { onUnlinked, onBillingError } });
    e.fake.state.connectLagMs = 10_000;
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    await fullLink(e, headers);
    const client = await createBilledAnthropic(e.auth, { headers });

    e.clock.advance(5_000);
    const err = await ask(client).catch((x) => x);
    expect(err).toBeInstanceOf(Anthropic.APIError);
    expect(err.status).toBe(403);
    expect((await row(e, uid)).status).toBe("linked");
    expect(onUnlinked).not.toHaveBeenCalled();
    expect(onBillingError).toHaveBeenCalledWith({
      referenceId: uid,
      code: "BILLING_NOT_AUTHORIZED",
      errorCode: "user_profile_billing_not_authorized",
    });

    const mapped = await handleClaudeBillingError(e.auth, err, uid);
    expect(mapped?.code).toBe("BILLING_NOT_AUTHORIZED");
    expect((await row(e, uid)).status).toBe("linked");

    e.clock.advance(6_000); // the connection has propagated
    await expect(ask(client)).resolves.toMatchObject({ type: "message" });
  });

  it("403 after 15 s unlinks and fires onUnlinked", async () => {
    const onUnlinked = vi.fn();
    const { e, headers, uid } = await linked({ hooks: { onUnlinked } });
    const client = await createBilledAnthropic(e.auth, { headers });
    await ask(client);
    e.fake.revokeConnection((await row(e, uid)).connectionId);
    e.clock.advance(16_000);

    const err = await ask(client).catch((x) => x);
    expect(err).toBeInstanceOf(Anthropic.PermissionDeniedError);
    const r = await row(e, uid);
    expect(r).toMatchObject({ status: "unlinked", unlinkReason: "billing_not_authorized" });
    expect(r.connectionId ?? null).toBeNull();
    expect(onUnlinked).toHaveBeenCalledTimes(1);
    expect(onUnlinked).toHaveBeenCalledWith({
      referenceId: uid,
      reason: "billing_not_authorized",
    });

    // Again, through the client and by hand: no second transition.
    await expect(ask(client)).rejects.toBeInstanceOf(Anthropic.APIError);
    const mapped = await handleClaudeBillingError(e.auth, err, uid);
    expect(mapped?.code).toBe("BILLING_NOT_AUTHORIZED");
    expect(onUnlinked).toHaveBeenCalledTimes(1);
    await expect(e.auth.api.getClaudeBillingContext({ headers })).rejects.toMatchObject({
      body: { code: "NOT_LINKED" },
    });
  });

  it("spend limit maps to SPEND_LIMIT_REACHED", async () => {
    const onBillingError = vi.fn();
    const { e, headers, uid } = await linked({ hooks: { onBillingError } });
    const client = await createBilledAnthropic(e.auth, { headers });
    e.fake.state.spendLimitReached = true;
    const err = await ask(client).catch((x) => x);
    expect(err).toBeInstanceOf(Anthropic.APIError);
    expect(err.status).toBe(402);
    expect(onBillingError).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: uid, code: "SPEND_LIMIT_REACHED" }),
    );
    const mapped = await handleClaudeBillingError(e.auth, err, uid);
    expect(mapped).toMatchObject({ code: "SPEND_LIMIT_REACHED", status: 402 });
    // Also from a plain response body.
    expect((await handleClaudeBillingError(e.auth, err.error, uid))?.code).toBe(
      "SPEND_LIMIT_REACHED",
    );
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("not billable maps to NOT_BILLABLE; unknown errors map to nothing", async () => {
    const onBillingError = vi.fn();
    const { e, headers, uid } = await linked({ hooks: { onBillingError } });
    const client = await createBilledAnthropic(e.auth, { headers });
    e.fake.state.notBillable.add((await row(e, uid)).userProfileId);
    const err = await ask(client).catch((x) => x);
    expect((await handleClaudeBillingError(e.auth, err, uid))?.code).toBe("NOT_BILLABLE");
    expect(onBillingError).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: uid, code: "NOT_BILLABLE" }),
    );
    onBillingError.mockClear();
    expect(await handleClaudeBillingError(e.auth, new Error("boom"), uid)).toBeUndefined();
    expect(await handleClaudeBillingError(e.auth, undefined, uid)).toBeUndefined();
    expect(onBillingError).not.toHaveBeenCalled();
  });

  it("a throwing onBillingError hook does not break the request path", async () => {
    const onBillingError = vi.fn(() => {
      throw new Error("hook failed");
    });
    const { e, headers } = await linked({ hooks: { onBillingError } });
    const client = await createBilledAnthropic(e.auth, { headers });
    e.fake.state.spendLimitReached = true;
    await expect(ask(client)).rejects.toBeInstanceOf(Anthropic.APIError);
    expect(onBillingError).toHaveBeenCalledTimes(1);
  });
});
