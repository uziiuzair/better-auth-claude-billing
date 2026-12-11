import { describe, expect, it } from "vitest";
import { type Demo, guest, linkGuest, MIN, makeDemo } from "./helpers";

// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
type Json = any;

async function send(demo: Demo, headers: Headers | undefined, prompt: unknown) {
  const h = new Headers(headers);
  h.set("content-type", "application/json");
  const res = await demo.app.request(
    "/demo/message",
    { method: "POST", headers: h, body: JSON.stringify({ prompt }) },
    demo.env,
  );
  return { status: res.status, body: (await res.json()) as Json };
}

async function linkedGuest(demo: Demo) {
  const headers = await guest(demo.app, demo.env);
  const { res } = await linkGuest(demo, headers);
  expect(res.status).toBe(302);
  return headers;
}

async function profileOf(demo: Demo, headers: Headers): Promise<string> {
  const session = await demo.auth.api.getSession({ headers });
  const ctx = await demo.auth.$context;
  const row = await ctx.adapter.findOne<{ userProfileId: string }>({
    model: "claudeBillingLink",
    where: [{ field: "referenceId", value: session?.user.id as string }],
  });
  return row?.userProfileId as string;
}

async function messagesLeft(demo: Demo, headers: Headers): Promise<number> {
  const res = await demo.app.request("/demo/state", { headers }, demo.env);
  return ((await res.json()) as Json).messagesLeft;
}

const messageCalls = (demo: Demo) => demo.fake.calls.filter((c) => c.route === "messages");

describe("POST /demo/message", () => {
  it("bills a linked guest's message to their profile and shows the request", async () => {
    const demo = await makeDemo();
    const headers = await linkedGuest(demo);
    const { status, body } = await send(demo, headers, "Haiku about my stack");
    expect(status).toBe(200);
    expect(typeof body.reply).toBe("string");
    expect(body.reply.length).toBeGreaterThan(0);
    expect(body.usage).toEqual({ input_tokens: 1, output_tokens: 1 });
    expect(body.messagesLeft).toBe(9);

    const calls = messageCalls(demo);
    expect(calls).toHaveLength(1);
    const call = calls[0] as (typeof calls)[number];
    expect(call.headers["anthropic-user-profile-id"]).toBe(await profileOf(demo, headers));
    expect(call.body.billing_policy.bill_to).toBe("user_profile");
    expect(call.body.model).toBe("claude-haiku-4-5");
    expect(call.body.max_tokens).toBe(300);

    const inspector = body.inspector;
    expect(inspector.method).toBe("POST");
    expect(inspector.url).toMatch(/\/v1\/messages$/);
    expect(inspector.highlight).toEqual([
      "anthropic-user-profile-id",
      "anthropic-beta",
      "billing_policy",
    ]);
    expect(inspector.body.billing_policy.bill_to).toBe("user_profile");
    expect(inspector.headers["anthropic-user-profile-id"]).toContain("…");
    const text = JSON.stringify(inspector);
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("eyJ");
    expect(text.toLowerCase()).not.toContain("authorization");
  });

  it("answers 401 NO_SESSION without a session", async () => {
    const demo = await makeDemo();
    const { status, body } = await send(demo, undefined, "hi");
    expect(status).toBe(401);
    expect(body.error.code).toBe("NO_SESSION");
  });

  it("passes NOT_LINKED through for a guest who has not linked", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const { status, body } = await send(demo, headers, "hi");
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(body.error.code).toBe("NOT_LINKED");
    expect(await messagesLeft(demo, headers)).toBe(10);
  });

  for (const [name, prompt] of [
    ["empty", ""],
    ["blank", "   "],
    ["501 chars", "x".repeat(501)],
    ["not a string", 42],
  ] as const) {
    it(`rejects a ${name} prompt with 400 BAD_PROMPT`, async () => {
      const demo = await makeDemo();
      const headers = await linkedGuest(demo);
      const { status, body } = await send(demo, headers, prompt);
      expect(status).toBe(400);
      expect(body.error.code).toBe("BAD_PROMPT");
      expect(messageCalls(demo)).toHaveLength(0);
    });
  }

  it("accepts a 500-character prompt", async () => {
    const demo = await makeDemo();
    const headers = await linkedGuest(demo);
    expect((await send(demo, headers, "x".repeat(500))).status).toBe(200);
  });

  it("counts the trimmed prompt: 500 characters padded with spaces is accepted", async () => {
    const demo = await makeDemo();
    const headers = await linkedGuest(demo);
    const padded = `   ${"x".repeat(500)}   `;
    expect((await send(demo, headers, padded)).status).toBe(200);
    const over = await send(demo, headers, `  ${"x".repeat(501)}  `);
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe("BAD_PROMPT");
  });

  it("refuses the 11th message with 429 OUT_OF_MESSAGES", async () => {
    const demo = await makeDemo();
    const headers = await linkedGuest(demo);
    for (let i = 0; i < 10; i++) {
      const { status, body } = await send(demo, headers, `message ${i}`);
      expect(status).toBe(200);
      expect(body.messagesLeft).toBe(9 - i);
    }
    const { status, body } = await send(demo, headers, "one more");
    expect(status).toBe(429);
    expect(body.error.code).toBe("OUT_OF_MESSAGES");
    expect(messageCalls(demo)).toHaveLength(10);
  });

  it("holds the cap under 12 concurrent sends", async () => {
    const demo = await makeDemo();
    const headers = await linkedGuest(demo);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => send(demo, headers, `burst ${i}`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    const refused = results.filter((r) => r.status !== 200);
    expect(refused).toHaveLength(2);
    for (const r of refused) expect(r.body.error.code).toBe("OUT_OF_MESSAGES");
    expect(messageCalls(demo)).toHaveLength(10);
    expect(await messagesLeft(demo, headers)).toBe(0);
  });

  it("maps Anthropic's billing refusal to BILLING_NOT_AUTHORIZED and refunds the message", async () => {
    const demo = await makeDemo();
    const headers = await linkedGuest(demo);
    expect((await send(demo, headers, "first")).body.messagesLeft).toBe(9);
    demo.fake.fail(
      "messages",
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "permission_error",
            message: "profile is not connected",
            details: { error_code: "user_profile_billing_not_authorized" },
          },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    );
    const { status, body } = await send(demo, headers, "second");
    expect(status).toBe(403);
    expect(body.error.code).toBe("BILLING_NOT_AUTHORIZED");
    expect(typeof body.error.message).toBe("string");
    expect(await messagesLeft(demo, headers)).toBe(9);
  });
});

describe("guest creation limit", () => {
  async function signIn(demo: Demo, ip: string) {
    return demo.app.request(
      "/api/auth/sign-in/anonymous",
      { method: "POST", headers: { origin: demo.env.BETTER_AUTH_URL, "cf-connecting-ip": ip } },
      demo.env,
    );
  }

  it("allows 5 guests per IP an hour", async () => {
    const demo = await makeDemo();
    const ip = "203.0.113.7";
    for (let i = 0; i < 5; i++) {
      expect((await signIn(demo, ip)).status).toBe(200);
      // Better Auth's own limit: 3 sign-ins per 10 s per IP.
      demo.advance(11_000);
    }
    const sixth = await signIn(demo, ip);
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as Json).code).toBe("TOO_MANY_GUESTS");

    expect((await signIn(demo, "203.0.113.8")).status).toBe(200);

    demo.advance(61 * MIN);
    expect((await signIn(demo, ip)).status).toBe(200);
  });

  it("keeps Better Auth's rate limit in the database", async () => {
    const demo = await makeDemo();
    expect((await signIn(demo, "192.0.2.1")).status).toBe(200);
    const ctx = await demo.auth.$context;
    const rows = await ctx.adapter.findMany<{ key: string }>({ model: "rateLimit" });
    expect(rows.length).toBeGreaterThan(0);
  });

  it("stores only a hash of the IP", async () => {
    const demo = await makeDemo();
    const ip = "198.51.100.23";
    expect((await signIn(demo, ip)).status).toBe(200);
    const ctx = await demo.auth.$context;
    const rows = await ctx.adapter.findMany<{ ipHash: string }>({ model: "demoGuestIp" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(ip);
  });
});
