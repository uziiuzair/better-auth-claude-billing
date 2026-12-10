import { describe, expect, it } from "vitest";
import { claudeBilling } from "../src/index";
import { type ClaudeBillingOptions, resolveOptions } from "../src/options";

const valid: ClaudeBillingOptions = {
  clientId: "clid_abc",
  organizationId: "00000000-0000-0000-0000-000000000000",
  federationRuleId: "fdrl_abc",
  clientAssertionAudience: "https://client.example",
  federationAudience: "https://fed.example",
};

describe("resolveOptions", () => {
  it("rejects clientId without clid_ prefix", () => {
    expect(() => resolveOptions({ ...valid, clientId: "abc" })).toThrow(/clientId/);
  });
  it("rejects federationRuleId without fdrl_ prefix", () => {
    expect(() => resolveOptions({ ...valid, federationRuleId: "abc" })).toThrow(/federationRuleId/);
  });
  it("rejects serviceAccountId without svac_ prefix when present", () => {
    expect(() => resolveOptions({ ...valid, serviceAccountId: "abc" })).toThrow(/serviceAccountId/);
    expect(() => resolveOptions({ ...valid, serviceAccountId: "svac_1" })).not.toThrow();
  });
  it("rejects workspaceId without wrkspc_ prefix when present", () => {
    expect(() => resolveOptions({ ...valid, workspaceId: "abc" })).toThrow(/workspaceId/);
    expect(() => resolveOptions({ ...valid, workspaceId: "wrkspc_1" })).not.toThrow();
  });
  it("customer organization requires authorizeCustomer", () => {
    expect(() => resolveOptions({ ...valid, customer: "organization" })).toThrow(
      /authorizeCustomer/,
    );
    expect(() =>
      resolveOptions({ ...valid, customer: "organization", authorizeCustomer: () => true }),
    ).not.toThrow();
  });
  it("fills defaults", () => {
    const r = resolveOptions(valid);
    expect(r.customer).toBe("user");
    expect(r.tokenMode).toBe(false);
    expect(r.identity).toEqual({
      type: "builtin",
      subject: "better-auth-claude-billing",
      keyAlgorithm: "ES256",
    });
    expect(r.redirectPath).toBe("/claude-billing/callback");
    expect(r.authHost).toBe("https://auth.claude.com");
    expect(r.apiHost).toBe("https://api.anthropic.com");
    expect(r.fetch).toBe(globalThis.fetch);
    expect(r._now).toBe(Date.now);
  });
  it("redirectPath must start with /", () => {
    expect(() => resolveOptions({ ...valid, redirectPath: "callback" })).toThrow(/redirectPath/);
    expect(() => resolveOptions({ ...valid, redirectPath: "https://x/cb" })).toThrow(
      /redirectPath/,
    );
    expect(() => resolveOptions({ ...valid, redirectPath: "/cb" })).not.toThrow();
  });
  it("custom identity requires getAssertion function", () => {
    expect(() =>
      // biome-ignore lint/suspicious/noExplicitAny: testing invalid runtime input
      resolveOptions({ ...valid, identity: { type: "custom" } as any }),
    ).toThrow(/getAssertion/);
    expect(() =>
      resolveOptions({
        ...valid,
        identity: { type: "custom", getAssertion: async () => "jwt" },
      }),
    ).not.toThrow();
  });
  it("builtin identity fills subject and keyAlgorithm defaults", () => {
    const r = resolveOptions({ ...valid, identity: { type: "builtin", keyAlgorithm: "RS256" } });
    expect(r.identity).toEqual({
      type: "builtin",
      subject: "better-auth-claude-billing",
      keyAlgorithm: "RS256",
    });
  });
});

describe("claudeBilling plugin", () => {
  it("plugin id", () => {
    const p = claudeBilling(valid);
    expect(p.id).toBe("claudeBilling");
    expect(p.schema).toHaveProperty("claudeBillingLink");
    expect(p.schema).toHaveProperty("claudeBillingKey");
    expect(Object.keys(p.$ERROR_CODES)).toHaveLength(11);
  });
  it("link schema has unique ids and an epoch lock default", () => {
    const f = claudeBilling(valid).schema.claudeBillingLink.fields;
    expect(f.referenceId.unique).toBe(true);
    expect(f.userProfileId.unique).toBe(true);
    expect(f.status.defaultValue).toBe("not_linked");
    expect(f.refreshLockUntil.required).toBe(true);
    expect(f.refreshLockUntil.defaultValue()).toEqual(new Date(0));
  });
});
