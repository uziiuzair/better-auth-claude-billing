---
name: better-auth-claude-billing
description: Use when adding "Link your Claude account" / Claude Platform linked billing to an app that uses Better Auth, when wiring better-auth-claude-billing (claudeBilling, createBilledAnthropic, claudeBillingClient), or when debugging its errors such as ANTHROPIC_CONFIG_ERROR, NOT_LINKED, BILLING_NOT_AUTHORIZED, "redirect_uri is not registered" or "No active Claude billing signing key".
---

# Adding Claude linked billing with better-auth-claude-billing

Customers link their own Claude organization; Claude calls made for them are billed to them.
The rules in `node_modules/better-auth-claude-billing/CLAUDE.md` always apply; this skill is
the integration recipe. Full reference: the package README.

## 1. Decide who pays

| The app's customer is                                      | `customer` option  | Bill a request with                       |
| ---------------------------------------------------------- | ------------------ | ----------------------------------------- |
| A user                                                     | `"user"` (default) | `{ headers }`                             |
| A team (Better Auth `organization` plugin), the active one | `"organization"`   | `{ headers }`                             |
| A team named in the URL                                    | `"organization"`   | `{ headers, referenceId: params.teamId }` |
| Anyone, from a job with no session                         | either             | `{ referenceId }` from your database only |

Ask the developer only if this is unclear from the code.

## 2. Server config

```ts
// auth.ts
import { claudeBilling } from "better-auth-claude-billing";

claudeBilling({
  clientId: env.CLAUDE_CLIENT_ID, // clid_...
  organizationId: env.CLAUDE_ORGANIZATION_ID, // the app owner's Anthropic org UUID
  federationRuleId: env.CLAUDE_FEDERATION_RULE_ID, // fdrl_...
  serviceAccountId: env.CLAUDE_SERVICE_ACCOUNT_ID, // svac_... (optional)
  clientAssertionAudience: env.CLAUDE_CLIENT_ASSERTION_AUDIENCE, // the app's "Expected audience"
  federationAudience: env.CLAUDE_FEDERATION_AUDIENCE, // the federation rule's audience
  // organization mode only; must return exactly true
  customer: "organization",
  authorizeCustomer: async ({ user, referenceId, action }) => {
    // with Better Auth's organization plugin: the `member` row for (referenceId, user.id)
    const role = await memberRole(user.id, referenceId); // your own lookup; default roles owner/admin/member
    if (!role) return false;
    return action === "link" || action === "unlink"
      ? role === "owner" || role === "admin"
      : true;
  },
  // user mode: avoid sending emails as profile names
  // profileName: ({ referenceId }) => `Customer ${referenceId}`,
});
```

Then run the app's usual Better Auth migration (CLI `generate`/`migrate`, or
`getMigrations(auth.options)`); it adds `claudeBillingLink` and `claudeBillingKey`.

Runs on Node, Bun and Cloudflare Workers (`nodejs_compat`). On Workers, bindings are not
available at module scope: build `betterAuth(...)` from the request's `env` (cache one
instance per isolate) or read `process.env` under `nodejs_compat`.

Token mode only: the refresh lock needs a database adapter whose `updateMany` returns a row
count (the plugin checks at startup). Tested adapters: memory and SQLite via Kysely (D1
in the demo); others (Drizzle, Prisma, Postgres dialects) are expected to work but untested.

## 3. Client

```ts
import { claudeBillingClient } from "better-auth-claude-billing/client";
// createAuthClient({ plugins: [claudeBillingClient()] })

await authClient.claudeBilling.link({ callbackURL: "/settings/billing" }); // navigates away
await authClient.claudeBilling.status(); // { status: "not_linked" | "linked" | ... }
await authClient.claudeBilling.unlink();
// organization mode: link/unlink({ referenceId }), status({ query: { referenceId } })
```

The page reads `?error=<CODE>` on the callback URL after a failed link.

## 4. Billed calls

```ts
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";

const anthropic = await createBilledAnthropic(auth, {
  headers: request.headers,
});
const msg = await anthropic.messages.create({ model, max_tokens, messages });
```

Create one client per request or job. In a job: `createBilledAnthropic(auth, { referenceId:
team.id })` with `team.id` from a database query, inside a per-customer `try/catch` that
skips customers who can't be billed.

## 5. Map errors once

```ts
export function billingErrorCode(err: unknown): string | undefined {
  const e = err as any;
  for (const x of [e, e?.cause])
    if (x?.name === "ClaudeBillingError") return x.code; // before sending
  if (typeof e?.body?.code === "string") return e.body.code; // auth.api.* APIError
  const anthropicCode = e?.error?.error?.details?.error_code; // SDK APIError
  return {
    user_profile_billing_not_authorized: "BILLING_NOT_AUTHORIZED",
    user_profile_not_billable: "NOT_BILLABLE",
    linked_organization_spend_limit_reached: "SPEND_LIMIT_REACHED",
  }[anthropicCode as string];
}
```

| Code                                     | Show the customer                                                                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `NOT_LINKED`, `NEEDS_RELINK`             | "Link your Claude account"                                                                                                 |
| `NOT_BILLABLE`, `BILLING_NOT_AUTHORIZED` | "Your Claude organization can't be billed (it must pay Anthropic directly)"                                                |
| `SPEND_LIMIT_REACHED`                    | "Your organization's Claude spend limit is reached"                                                                        |
| `CUSTOMER_NOT_AUTHORIZED`                | 403                                                                                                                        |
| `ANTHROPIC_UNAVAILABLE`                  | retry later                                                                                                                |
| `ANTHROPIC_CONFIG_ERROR`                 | the developer's setup is wrong; the message (and the server log line starting `claudeBilling:`) carries Anthropic's reason |

## 6. Hand the developer this setup list

Write their real host into every URL. `<base>` = Better Auth's baseURL with its basePath,
e.g. `https://app.example.com/api/auth`.

1. **OAuth app** (https://platform.claude.com/settings/oauth-apps → Create; or open the
   existing app): redirect URI `<base>/claude-billing/callback`;
   "Bill and link to organizations"; accept the terms; **Skip for now** on both auth dialogs.
   Copy the Client ID. Add themselves under **Test users**. An existing app that was set up
   with a client secret is fine: step 4 switches its client authentication to the identity
   provider, and the secret goes unused.
2. **Deploy**, then run `auth.api.claudeBillingSetup()` once from a server script, or on
   serverless hosts (Workers, Vercel) from an admin-only route guarded by a secret token. It prints `issuer`, `jwksUri`, `activeFrom`. Linking fails until
   `activeFrom` (15 minutes).
3. **Connect workload** (https://platform.claude.com/keys/workload-identity): issuer =
   `issuer` from step 2;
   JWKS source **Explicit URL** = `jwksUri` (inline JWKS for non-public hosts); a new service
   account (it must be in the **Default** workspace, which new ones are); a federation rule with subject `better-auth-claude-billing`, an audience they
   choose (e.g. `https://api.anthropic.com`), scope `workspace:developer`. Copy the `fdrl_…`
   and `svac_…` ids.
4. **OAuth app → Client authentication tab** (same app page as step 1): identity provider = that issuer, subject pattern
   `better-auth-claude-billing`, Save. Copy the **Expected audience** shown there. In that
   tab's **Operator service account** section, select the service account, Save.
   Then set the app's **workspace for connection tokens** (its API authentication settings,
   the second dialog skipped in step 1) to the **Default** workspace, Save.
5. Organization UUID: Console settings.
6. Put the six values in the app's secrets, redeploy, link from the settings page.

The Client ID, org UUID, rule id, service account id and audiences are not secrets. An
OAuth client secret is not needed.

## Common mistakes

| Symptom                                                                                             | Cause                                                                                           |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `No active Claude billing signing key`                                                              | Setup not run, or less than 15 minutes since it ran                                             |
| `redirect_uri is not registered for this client`                                                    | Console redirect URI differs (domain changed, trailing slash, wrong app)                        |
| Callback fails: `unauthorized_client: no workspace is set for the tokens of this app's connections` | Step 4's connection-token workspace not set on the app                                          |
| Can't find "Expected audience"                                                                      | Client authentication tab not configured and saved yet                                          |
| `invalid_client` / assertion rejected                                                               | Subject pattern ≠ `better-auth-claude-billing`, or issuer URL ≠ `<base>/claude-billing`         |
| Operator token exchange rejected                                                                    | Federation rule subject/audience ≠ plugin's subject / `federationAudience`, or wrong `fdrl_` id |
| Can't publish the app                                                                               | Homepage on a shared host (`*.workers.dev`) can't take the DNS TXT record                       |
| A team is billed for another team's chat                                                            | `referenceId` taken from input without `headers`                                                |
