import { createAuthClient } from "better-auth/client";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { claudeBillingClient } from "../src/client";
import { env } from "./helpers/link";

async function setup() {
  const e = await env();
  const headers = await e.signIn();
  const client = createAuthClient({
    baseURL: "http://localhost:3000",
    plugins: [claudeBillingClient()],
    fetchOptions: {
      customFetchImpl: (input, init) => e.auth.handler(new Request(input, init)),
    },
  });
  const cookie = headers.get("cookie") as string;
  return { e, client, fetchOptions: { headers: { cookie } } };
}

afterEach(() => vi.unstubAllGlobals());

describe("claudeBillingClient", () => {
  it("has the plugin id and infers the server plugin", () => {
    expect(claudeBillingClient().id).toBe("claudeBilling");
  });

  it("exposes link/status/unlink/accessToken with inferred types, and not the callback", async () => {
    const { client } = await setup();
    expectTypeOf(client.claudeBilling.status).toBeFunction();
    expectTypeOf(client.claudeBilling.unlink).toBeFunction();
    expectTypeOf(client.claudeBilling.accessToken).toBeFunction();
    expectTypeOf(client.claudeBilling.link).toBeFunction();
    // Type-level only (never called): the link input and result are typed.
    const typed = async () => {
      const r = await client.claudeBilling.link({ callbackURL: "/x", disableRedirect: true });
      expectTypeOf(r.data?.url).toEqualTypeOf<string | undefined>();
      // @ts-expect-error callbackURL is required
      await client.claudeBilling.link({});
    };
    void typed;
    // @ts-expect-error the OAuth callback is for Anthropic's redirect, not for app code
    client.claudeBilling.callback;
    // @ts-expect-error server-only
    client.claudeBilling.getContext;
  });

  it("status() reads the link status over HTTP", async () => {
    const { client, fetchOptions } = await setup();
    const res = await client.claudeBilling.status({ fetchOptions });
    expect(res.error).toBeNull();
    expect(res.data?.status).toBe("not_linked");
  });

  it("link redirects the browser to the Anthropic authorize URL", async () => {
    const { client, fetchOptions } = await setup();
    const window = { location: { href: "" } };
    vi.stubGlobal("window", window);
    const res = await client.claudeBilling.link({ callbackURL: "/done", fetchOptions });
    expect(res.error).toBeNull();
    expect(window.location.href.startsWith("https://fake-anthropic.test/oauth/authorize?")).toBe(
      true,
    );
    expect(res.data?.url).toBe(window.location.href);
  });

  it("link with disableRedirect returns the URL and does not navigate", async () => {
    const { client, fetchOptions } = await setup();
    const window = { location: { href: "" } };
    vi.stubGlobal("window", window);
    const res = await client.claudeBilling.link({
      callbackURL: "/done",
      disableRedirect: true,
      fetchOptions,
    });
    expect(res.data?.url).toContain("/oauth/authorize");
    expect(window.location.href).toBe("");
  });

  it("link does not redirect on an error response", async () => {
    const { client } = await setup();
    const window = { location: { href: "" } };
    vi.stubGlobal("window", window);
    const res = await client.claudeBilling.link({ callbackURL: "/done" }); // no session
    expect(res.error).not.toBeNull();
    expect(window.location.href).toBe("");
  });
});
