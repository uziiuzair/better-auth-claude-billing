/**
 * Live smoke test against the real Claude Platform beta. Run by hand only:
 *
 *   CLAUDE_BILLING_LIVE=1 \
 *   CLAUDE_BILLING_CLIENT_ID=clid_... CLAUDE_BILLING_ORGANIZATION_ID=... \
 *   CLAUDE_BILLING_FEDERATION_RULE_ID=fdrl_... \
 *   CLAUDE_BILLING_CLIENT_ASSERTION_AUDIENCE=... CLAUDE_BILLING_FEDERATION_AUDIENCE=... \
 *   CLAUDE_BILLING_BASE_URL=https://your-public-host   # must serve the JWKS (or use an inline issuer)
 *   pnpm vitest run test/live.smoke.test.ts
 *
 * Optional: CLAUDE_BILLING_SERVICE_ACCOUNT_ID, CLAUDE_BILLING_WORKSPACE_ID,
 * CLAUDE_BILLING_MODEL (default claude-haiku-4-5).
 *
 * It prints the Anthropic authorize URL, waits for you to approve it and paste the
 * callback URL (the address your browser lands on), then sends one 1-token
 * /v1/messages billed to that profile. Secrets come from the environment only.
 */
import { createInterface } from "node:readline/promises";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { claudeBilling } from "../src/index";

const live = process.env.CLAUDE_BILLING_LIVE === "1";
const env = (k: string) => {
  const v = process.env[`CLAUDE_BILLING_${k}`];
  if (!v) throw new Error(`CLAUDE_BILLING_${k} is required`);
  return v;
};

describe.skipIf(!live)("live smoke (real Claude Platform)", () => {
  it("links a customer and sends one billed 1-token message", {
    timeout: 15 * 60_000,
  }, async () => {
    const { createBilledAnthropic } = await import("../src/anthropic-client");
    const baseURL = env("BASE_URL").replace(/\/+$/, "");
    const auth = betterAuth({
      baseURL,
      secret: process.env.BETTER_AUTH_SECRET ?? "live-smoke-secret-live-smoke-secret-1234",
      database: memoryAdapter({}),
      emailAndPassword: { enabled: true },
      plugins: [
        claudeBilling({
          clientId: env("CLIENT_ID"),
          organizationId: env("ORGANIZATION_ID"),
          federationRuleId: env("FEDERATION_RULE_ID"),
          clientAssertionAudience: env("CLIENT_ASSERTION_AUDIENCE"),
          federationAudience: env("FEDERATION_AUDIENCE"),
          ...(process.env.CLAUDE_BILLING_SERVICE_ACCOUNT_ID
            ? { serviceAccountId: process.env.CLAUDE_BILLING_SERVICE_ACCOUNT_ID }
            : {}),
          ...(process.env.CLAUDE_BILLING_WORKSPACE_ID
            ? { workspaceId: process.env.CLAUDE_BILLING_WORKSPACE_ID }
            : {}),
        }),
      ],
    });

    const setup = await auth.api.claudeBillingSetup();
    console.log("\nIssuer:", setup.issuer, "\nJWKS:", setup.jwksUri);
    console.log("Signing key is usable from:", setup.activeFrom);

    const email = `live-${Date.now()}@example.com`;
    await auth.api.signUpEmail({
      body: { email, password: "password-1234567", name: "Live Smoke" },
    });
    const res = await auth.api.signInEmail({
      body: { email, password: "password-1234567" },
      returnHeaders: true,
    });
    const headers = new Headers({
      cookie: res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    });

    const { response, headers: out } = await auth.api.claudeBillingLink({
      body: { callbackURL: `${baseURL}/done` },
      headers,
      returnHeaders: true,
    });
    console.log("\nOpen this URL, approve, then paste the full callback URL you land on:\n");
    console.log(response.url, "\n");

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const pasted = (await rl.question("Callback URL: ")).trim();
    rl.close();

    const cookie = [headers.get("cookie"), ...out.getSetCookie().map((c) => c.split(";")[0])].join(
      "; ",
    );
    const cb = await auth.handler(new Request(pasted, { headers: new Headers({ cookie }) }));
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).not.toContain("error=");

    const status = await auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(status.status).toBe("linked");

    // Anthropic may take ~10 s to see a new link.
    await new Promise((r) => setTimeout(r, 12_000));
    const client = await createBilledAnthropic(auth, { headers });
    const msg = await client.messages.create({
      model: process.env.CLAUDE_BILLING_MODEL ?? "claude-haiku-4-5",
      max_tokens: 1,
      messages: [{ role: "user", content: "Hi" }],
    });
    console.log("Billed message id:", msg.id);
    expect(msg.id).toBeTruthy();
  });
});
