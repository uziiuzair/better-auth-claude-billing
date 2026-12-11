# better-auth-claude-billing

[![npm](https://img.shields.io/npm/v/better-auth-claude-billing)](https://www.npmjs.com/package/better-auth-claude-billing) · [Docs](https://billing-demo.uziiuzair.com/docs/) · [Live demo](https://billing-demo.uziiuzair.com)

A [Better Auth](https://better-auth.com) plugin for **Claude Platform linked billing**.

Linked billing lets your app offer "Link your Claude account". Your customers connect their own Claude Platform organization to your app, and their Claude API usage is billed to them, not to you. No API key changes hands.

Anthropic's side of this is heavy: OAuth 2 with PAR and PKCE, client authentication by signed JWT through Workload Identity Federation, per-customer user profiles, special headers on every billed request, and rotating refresh tokens with strict rules. This plugin does all of it.

> **Beta.** Linked billing is a beta feature of Claude Platform, and so is this plugin. Anthropic can change the API. Where this README and [Anthropic's docs](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing) disagree, the docs win.

## Contents

- [Who can and cannot link](#who-can-and-cannot-link)
- [Install](#install)
- [Quick start](#quick-start)
- [Anthropic setup checklist](#anthropic-setup-checklist)
- [First run: set up the signing key](#first-run-set-up-the-signing-key)
- [Linking a customer (client)](#linking-a-customer-client)
- [Billing a request](#billing-a-request)
- [Operator mode vs token mode](#operator-mode-vs-token-mode)
- [Background jobs](#background-jobs)
- [Configuration reference](#configuration-reference)
- [Endpoints and server API](#endpoints-and-server-api)
- [Status and unlinking](#status-and-unlinking)
- [Security notes](#security-notes)
- [Key rotation and the Better Auth secret](#key-rotation-and-the-better-auth-secret)
- [Token mode limits](#token-mode-limits)
- [Error codes](#error-codes)
- [Database, migrations and adapters](#database-migrations-and-adapters)

## Who can and cannot link

Read this before you build a button.

- A customer's Claude organization must **pay Anthropic directly**, by prepaid credits or invoice.
- **Subscription-only** organizations cannot link.
- **Cloud-marketplace** organizations (billed through a cloud provider's marketplace) cannot link.
- **Promotional credits do not pay** for linked usage.
- The customer's own **ZDR, BAA, CMEK and IP allowlist settings are not applied** to linked requests. Do not promise them to your customers.
- Spend caps are set by the customer in Anthropic's Console, not by this plugin.
- Message Batches, Managed Agents and code execution are not supported for linked billing.

## Install

```sh
pnpm add better-auth-claude-billing
# optional, only for createBilledAnthropic:
pnpm add @anthropic-ai/sdk
```

Peer dependencies: `better-auth` `^1.7.0`; `@anthropic-ai/sdk` `>=1.18.0 <2`, optional. The billed client relies on SDK middleware, and 1.18.0 is the first version that does not retry errors thrown from middleware (that is what keeps token refreshes from being retried).

`@better-auth/core` `^1.7.0` is a peer too. `better-auth` already depends on it, and the plugin's types use it to register the plugin, so `ctx.context.getPlugin("claudeBilling")` is typed. With pnpm's strict layout, add it to your app if your package manager does not install peers for you:

```sh
pnpm add @better-auth/core
```

## Quick start

```ts
// auth.ts
import { betterAuth } from "better-auth";
import { claudeBilling } from "better-auth-claude-billing";

export const auth = betterAuth({
  // ...your config
  plugins: [
    claudeBilling({
      clientId: "clid_...", // OAuth app client id
      organizationId: "...", // your Anthropic organization UUID
      federationRuleId: "fdrl_...", // the operator service account's rule
      clientAssertionAudience: "...", // the OAuth app's "Expected audience"
      federationAudience: "...", // the federation rule's audience
    }),
  ],
});
```

```ts
// auth-client.ts
import { createAuthClient } from "better-auth/client";
import { claudeBillingClient } from "better-auth-claude-billing/client";

export const authClient = createAuthClient({ plugins: [claudeBillingClient()] });
```

```ts
// somewhere on the server, in a request with the user's session
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";

const anthropic = await createBilledAnthropic(auth, { headers: request.headers });
const message = await anthropic.messages.create({
  model: "claude-haiku-4-5",
  max_tokens: 256,
  messages: [{ role: "user", content: "Hello" }],
});
```

Then run Better Auth's migrations (see [Database](#database-migrations-and-adapters)), finish the Anthropic setup below, and run the [first-run setup](#first-run-set-up-the-signing-key).

## Anthropic setup checklist

The plugin does not call Anthropic's Admin API. You create these once, in Anthropic's Console.

1. **OAuth app** for linked billing. Note its client id (`clid_...`) and its **Expected audience** value.
   - Register the redirect URI: `<baseURL>/claude-billing/callback`, where `<baseURL>` is Better Auth's base URL including its base path. For example `https://app.example.com/api/auth/claude-billing/callback`. It must match exactly.
   - If you set a custom `redirectPath`, the redirect URI changes to `<baseURL><redirectPath>` and **that exact URI must also be registered in the OAuth app**. The plugin only checks that `redirectPath` starts with `/`; it cannot tell whether Anthropic knows the URI.
2. **Operator service account** in the app's **default workspace**. This is the account whose token the plugin uses to create user profiles, check status and send billed requests. Its credentials never leave your server.
3. **Federation issuer.** Anthropic must trust your server to issue identity assertions. The plugin acts as its own OIDC issuer at `<baseURL>/claude-billing` (it does not reuse Better Auth's `jwt` plugin). Register it one of two ways:
   - `explicit_url`: JWKS URL `<baseURL>/claude-billing/jwks`. Needs a public HTTPS URL on port 443. The plugin also serves `<baseURL>/claude-billing/.well-known/openid-configuration`.
   - `inline`: paste the JWKS JSON itself. Works for localhost and private hosts. Get it from `auth.api.claudeBillingSetup()` (see below). You must re-paste it after every key rotation.
4. **Federation rule** for the service account, with scope `workspace:developer`. Note its id (`fdrl_...`) and its audience.
5. Put the values in your config:

   | Anthropic value                 | Option                    |
   | ------------------------------- | ------------------------- |
   | OAuth app client id             | `clientId`                |
   | OAuth app **Expected audience** | `clientAssertionAudience` |
   | Federation rule id              | `federationRuleId`        |
   | Federation rule audience        | `federationAudience`      |
   | Your organization UUID          | `organizationId`          |
   | Service account id (optional)   | `serviceAccountId`        |
   | Workspace id (optional)         | `workspaceId`             |

Identifier prefixes (`clid_`, `fdrl_`, `svac_`, `wrkspc_`) are checked at startup.

## First run: set up the signing key

The built-in issuer signs with its own key. Anthropic requires a new signing key to be **published at least 15 minutes before first use**, so a new key becomes active **15 minutes after it is created**. On a brand-new install nothing can be signed for those 15 minutes.

So do this once, before you let customers link:

```ts
const setup = await auth.api.claudeBillingSetup(); // server-only, not mounted over HTTP
console.log(setup.issuer); // issuer URL to register at Anthropic
console.log(setup.jwksUri); // JWKS URL for an explicit_url issuer
console.log(setup.jwks); // JWKS to paste for an inline issuer
console.log(setup.activeFrom); // the key can sign from this time
```

Register the issuer, wait until `activeFrom`, then start linking. `claudeBillingSetup` is idempotent: it creates a key only if none exists.

## Linking a customer (client)

```ts
const { data, error } = await authClient.claudeBilling.link({
  callbackURL: "/settings/billing",
  errorCallbackURL: "/settings/billing", // optional
});
```

`link` asks the server for an approval URL and **navigates the browser to it** (`window.location.href = url`). Pass `disableRedirect: true` to get `{ url }` back and navigate yourself. Anthropic then redirects the customer to your callback, and the plugin redirects on to your `callbackURL`. On failure it redirects to `errorCallbackURL` (or `callbackURL`) with `?error=<CODE>`; see [Error codes](#error-codes).

`callbackURL` and `errorCallbackURL` must pass Better Auth's trusted-origins check (otherwise `link` fails with `INVALID_CALLBACK_URL` or `INVALID_ERROR_CALLBACK_URL`). A **relative** URL (`/settings/billing`) is resolved by the browser against the **auth server's origin**, because the final redirect comes from the callback on your Better Auth server. If your app and your auth server are on different origins, pass absolute URLs.

Other client methods:

```ts
await authClient.claudeBilling.status(); // { status, linkedAt, unlinkedAt, unlinkReason }
await authClient.claudeBilling.status({ query: { refresh: true } }); // reconcile with Anthropic
await authClient.claudeBilling.unlink();
await authClient.claudeBilling.accessToken(); // token mode only: { accessToken, expiresAt }
```

For `customer: "organization"`, name the organization with `referenceId`, or let it default to the session's active organization. `link` and `unlink` take it in the body (`{ referenceId }`); `status` takes it as a query parameter (`status({ query: { referenceId } })`). `authorizeCustomer` is asked every time.

## Billing a request

### `createBilledAnthropic` (recommended)

`better-auth-claude-billing/anthropic` returns an `@anthropic-ai/sdk` client whose requests are billed to the linked customer.

```ts
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";

const anthropic = await createBilledAnthropic(auth, { headers }); // customer from the session
```

With `customer: "organization"`, `{ headers }` alone bills the session's **active organization**. If the organization comes from somewhere else (a URL like `/[team]/chat`, a request parameter), name it together with the session, and `authorizeCustomer` (action `bill`) decides:

```ts
const anthropic = await createBilledAnthropic(auth, { headers, referenceId: params.team });
```

In user mode a `referenceId` given with `headers` must be the session user's own id, or the call fails with `CUSTOMER_NOT_AUTHORIZED`. `getClaudeBillingContext` and `getClaudeBillingAccessToken` accept the same `{ headers, body: { referenceId } }` form (the latter checks action `access-token`).

What you need to know:

- **Only these endpoints work:** `POST /v1/messages`, `POST /v1/messages/count_tokens`, `GET /v1/models` and `GET /v1/models/{id}`. Anything else throws `NOT_BILLABLE` before any network call, because it could go out without billing information and bill you instead of the customer. Use a normal Anthropic client for other endpoints (and do not expect them to be billed to the customer).
- **The client captures the customer at creation.** Create one per request or job, not one for the lifetime of the process. If the customer unlinks later, the old client still names the old profile and Anthropic will refuse it.
- **The SDK's default retries still apply** to billed requests. Set `options.client.maxRetries` if you want different behavior. (Token refreshes are never retried by the SDK; the plugin makes sure of that.)
- Failed billing responses are passed through `handleClaudeBillingError` for you (updating the link and firing hooks), then returned unchanged so the SDK raises its usual error.
- Credentials, `baseURL` and `fetch` are set by the plugin. Other SDK options go in `options.client`.

### Raw fetch

```ts
const ctx = await auth.api.getClaudeBillingContext({ headers });
// ctx = { referenceId, userProfileId, operatorToken, headers, billingPolicy }
await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: { ...ctx.headers, "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 1, messages, billing_policy: ctx.billingPolicy }),
});
```

When you use the raw form, call `handleClaudeBillingError(auth, errorBody, ctx.referenceId)` yourself on failures.

The user profile is always read from the customer's link row. It is never taken from a request.

## Operator mode vs token mode

|                           | Operator mode (default)                                                                               | Token mode (`tokenMode: true`)                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Who calls Claude          | Your server only                                                                                      | Your server, or code you hand a token to (browsers, sandboxes, other runtimes) |
| Credential on the request | The operator service account's short-lived token, plus the customer's profile id and `billing_policy` | The customer's own short-lived access token                                    |
| Stored per customer       | Profile id and connection id                                                                          | Also an encrypted refresh token and cached access token                        |
| Extra work                | None                                                                                                  | Refresh tokens rotate; the plugin refreshes under a database lock              |
| Allowed endpoints         | `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`                                             | Same through this plugin                                                       |

Start with operator mode. Turn on token mode only if Claude must run outside your server.

Token mode adds the `offline_access` scope, so customers see it when they approve. Customers who linked before you enabled it must link again to get a refresh token.

With token mode on:

```ts
// an access token for the session's customer (HTTP, for your own client code)
await authClient.claudeBilling.accessToken();

// on the server
const { accessToken, expiresAt } = await auth.api.getClaudeBillingAccessToken({ headers });
// organization mode, a named organization (authorizeCustomer, action "access-token")
await auth.api.getClaudeBillingAccessToken({ headers, body: { referenceId: orgId } });

// an SDK client using the customer's own token instead of the operator's
const anthropic = await createBilledAnthropic(auth, { headers }, { as: "customer" });
```

Operator tokens are never exposed over HTTP. Customer access tokens are, to that customer only.

## Background jobs

With no session, name the customer yourself:

```ts
const anthropic = await createBilledAnthropic(auth, { referenceId: job.organizationId });
```

`getClaudeBillingContext` and `getClaudeBillingAccessToken` take `body: { referenceId }` for the same purpose. These are server-only (never mounted over HTTP). With `headers` as well, the call is a session call that names the customer (checked by `authorizeCustomer`, see [above](#createbilledanthropic-recommended)); with `headers` that carry no session it fails with 401 and never falls back to the unchecked form. With neither, it fails with 400.

> **Warning.** The `{ referenceId }` form (without `headers`) bills whichever customer you name, and `authorizeCustomer` is not consulted. The id must come from **trusted server state** (your database, your job queue), **never from request input**. Anthropic bills whichever linked profile you name, with no error, so a spoofable id is a billing-fraud bug.

## Configuration reference

| Option                    | Default                      | Notes                                                                                                                                                                                                           |
| ------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clientId`                | required                     | OAuth app client id (`clid_...`).                                                                                                                                                                               |
| `organizationId`          | required                     | Your Anthropic organization UUID.                                                                                                                                                                               |
| `federationRuleId`        | required                     | `fdrl_...`.                                                                                                                                                                                                     |
| `clientAssertionAudience` | required                     | The app's "Expected audience".                                                                                                                                                                                  |
| `federationAudience`      | required                     | The federation rule's audience.                                                                                                                                                                                 |
| `serviceAccountId`        | none                         | `svac_...`.                                                                                                                                                                                                     |
| `workspaceId`             | none                         | `wrkspc_...`.                                                                                                                                                                                                   |
| `customer`                | `"user"`                     | `"user"` bills the session user. `"organization"` bills an organization.                                                                                                                                        |
| `authorizeCustomer`       | none                         | `({ user, session, referenceId, action }) => boolean`. **Required** when `customer` is `"organization"`. Return exactly `true` to allow. `action` is `link`, `unlink`, `status`, `access-token` or `bill`.      |
| `profileName`             | see below                    | `(ctx) => string`, the name sent to Anthropic for the customer's user profile. `ctx` has `referenceId`, `referenceType`, `userId`, `user`, `session`.                                                           |
| `tokenMode`               | `false`                      | See [token mode](#operator-mode-vs-token-mode).                                                                                                                                                                 |
| `identity`                | built-in                     | `{ type: "builtin", subject?, keyAlgorithm?: "ES256" \| "RS256" }` or `{ type: "custom", getAssertion({ audience }) => Promise<string> }`. With `custom`, the issuer endpoints are not mounted (404).           |
| `redirectPath`            | `"/claude-billing/callback"` | Must start with `/`. A custom value must also be registered in the Anthropic OAuth app.                                                                                                                         |
| `hooks`                   | none                         | `onLinked`, `onUnlinked`, `onRefreshFailed`, `onBillingError`. Each receives an event with `referenceId`. A hook that throws is logged and ignored.                                                             |
| `rateLimit`               | see below                    | `false`, or `{ link?, status?, accessToken? }`, each `{ window, max }` (seconds, requests per client IP). Overrides the plugin's rules one by one. `false` adds none; Better Auth's global limit still applies. |
| `schema`                  | none                         | Custom table and column names: `{ claudeBillingLink?: { modelName?, fields?: { referenceId?: "reference_id", ... } }, claudeBillingKey?: ... }`. See [custom table names](#custom-table-names).                 |
| `fetch`                   | `globalThis.fetch`           | For tests and custom transports. **It must not retry**: it also carries token refreshes, and a refresh token resent outside Anthropic's 30-second window silently revokes the customer's link.                  |
| `authHost`, `apiHost`     | Anthropic production         | Overridable for tests only.                                                                                                                                                                                     |

### Rate limits

The plugin adds rules to Better Auth's rate limiter for the endpoints that cost a call to Anthropic or hand out tokens:

| Endpoint                            | Default     | Option key    |
| ----------------------------------- | ----------- | ------------- |
| `POST /claude-billing/link`         | 5 per 60 s  | `link`        |
| `GET /claude-billing/status`        | 30 per 60 s | `status`      |
| `POST /claude-billing/access-token` | 30 per 60 s | `accessToken` |

Better Auth's limiter counts per client IP and path, sees only the path (so the `status` rule covers plain reads and `refresh=true` alike), and applies to HTTP requests only, not to `auth.api.*` calls. It is **off by default outside production**; set `rateLimit: { enabled: true }` in `betterAuth()` to turn it on elsewhere. Behind a proxy, set `advanced.ipAddress` so it sees the real client IP.

```ts
claudeBilling({
  // ...
  rateLimit: { link: { window: 60, max: 10 } }, // status and accessToken keep their defaults
});
```

### The default profile name may include a personal detail

Anthropic shows the profile name to the customer, and it is sent to Anthropic. The default is the user's `name`, **falling back to their email address if the name is empty**, then to the id. For an organization it is the organization's name, or its id. If that could leak something you do not want to send, set your own:

```ts
claudeBilling({
  // ...
  profileName: ({ referenceType, referenceId }) =>
    referenceType === "user" ? `Customer ${referenceId}` : `Organization ${referenceId}`,
});
```

The profile is created once per customer and the name is not updated afterwards.

## Endpoints and server API

HTTP endpoints, under Better Auth's base path:

| Method and path                                        | Auth                          | Does                                                                        |
| ------------------------------------------------------ | ----------------------------- | --------------------------------------------------------------------------- |
| `POST /claude-billing/link`                            | session                       | Body `{ callbackURL, errorCallbackURL?, referenceId? }`. Returns `{ url }`. |
| `GET <redirectPath>`                                   | public (Anthropic's redirect) | Completes the link. Not for app code.                                       |
| `GET /claude-billing/status`                           | session                       | Query `?referenceId=&refresh=true`; `refresh` reconciles with Anthropic.    |
| `POST /claude-billing/unlink`                          | session                       | Body `{ referenceId? }`. Revokes the connection. Idempotent.                |
| `POST /claude-billing/access-token`                    | session                       | Body `{ referenceId? }`. Token mode only.                                   |
| `GET /claude-billing/jwks`                             | public                        | Built-in issuer only.                                                       |
| `GET /claude-billing/.well-known/openid-configuration` | public                        | Built-in issuer only.                                                       |

Server-only functions (callable as `auth.api.*`, never mounted over HTTP):

| Function                                                                                        | Does                                                                                           |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `claudeBillingSetup()`                                                                          | Creates the first signing key if none exists; returns `{ issuer, jwksUri, jwks, activeFrom }`. |
| `claudeBillingRotateKey()`                                                                      | Publishes a new key; same return shape.                                                        |
| `getClaudeBillingContext({ headers, body?: { referenceId } } \| { body: { referenceId } })`     | Everything for one operator-mode billed request.                                               |
| `getClaudeBillingAccessToken({ headers, body?: { referenceId } } \| { body: { referenceId } })` | Token mode: `{ referenceId, accessToken, expiresAt }`.                                         |
| `claudeBillingUnlinkCustomer({ body: { referenceId } })`                                        | Unlinks that customer without a session; returns `{ status }` (`not_linked` if none).          |

Exports: `claudeBilling`, `handleClaudeBillingError`, `ClaudeBillingError`, `CLAUDE_BILLING_ERROR_CODES`, `claudeBillingSchema` and the option types from `better-auth-claude-billing`; `claudeBillingClient` from `/client`; `createBilledAnthropic` from `/anthropic`.

## Status and unlinking

A customer's link has one of these statuses: `not_linked`, `linked`, `unlinked`, `needs_relink`, `suspended`.

There are no webhooks, so the plugin learns about unlinks three ways: a billed request fails with Anthropic's "not authorized" error, a token refresh fails, or you call `status` with `refresh: true`.

- **`status` reconcile never re-links.** It can move a `linked` customer to unlinked (Anthropic says disconnected or not connected). It will never mark someone linked because Anthropic says "connected"; only the callback does that.
- **`suspended`** (Anthropic reports the customer's organization is suspended) **leaves only via unlink or relink.** Billed requests are refused with `NOT_BILLABLE` until then.
- `needs_relink` means the refresh token is dead, expired or its state is unknown; the customer must link again (just call `link`).
- Anthropic can take about 10 seconds to learn about a new link. A "not authorized" error within 15 seconds of linking is ignored rather than treated as an unlink.
- `unlink` revokes at Anthropic first. If Anthropic is down it fails with `ANTHROPIC_UNAVAILABLE` and the link stays, so the user can retry.

**When Anthropic still holds a connection this plugin no longer counts as linked.** That happens after an unlink recorded only here (a "not authorized" answer, a customer-token 401), after `needs_relink`, or when a code exchange worked at Anthropic but its answer was lost. Anthropic keeps an existing connection on re-approval (with `offline_access` it even refuses the new code), so the plugin cleans up:

- `link` on a customer who was linked before first calls Anthropic's unlink API for their user profile (idempotent), then starts the approval.
- `unlink` on a customer who is not linked here still calls Anthropic's unlink API for their profile and returns their current status unchanged. Use it to clear a connection left behind.
- In token mode, if Anthropic refuses the code because the profile is already connected, the callback redirects with `?error=NEEDS_RELINK`: call `unlink`, then `link` again.
- If the database write fails after a successful code exchange, the new connection is revoked (best effort) and the callback redirects with `?error=ANTHROPIC_UNAVAILABLE`.

## Security notes

- **Link flow.** `link` sets a signed, httpOnly state cookie and stores single-use state (with the PKCE verifier) for 10 minutes. The callback only completes in the **same browser** (cookie matches) and for the **same signed-in user** who started it. Otherwise someone could send their own approval URL to a victim and get the victim's Claude account linked to the attacker's row.
- **One link flow per browser at a time; the newest wins.** Starting a second link in the same browser replaces the cookie, so the first flow's callback fails with `LINK_STATE_INVALID`.
- The callback checks Anthropic's issuer (`iss`) and rejects replays.
- Operator tokens and signing keys never leave the server. Tokens, assertions and code verifiers are kept out of logs and error messages.
- Refresh and access tokens and private signing keys are stored **encrypted** with the Better Auth secret (its versioned form when you use `secrets`; see [below](#key-rotation-and-the-better-auth-secret)).
- Background jobs: see the [warning above](#background-jobs).
- The plugin never falls back to billing you when a customer cannot be billed; Anthropic refuses and so do we.

## Key rotation and the Better Auth secret

Rotate the built-in signing key by calling this from a script or scheduled job. It is not automatic.

```ts
const next = await auth.api.claudeBillingRotateKey(); // server-only
```

The new key is published immediately and becomes the signing key 15 minutes later (`next.activeFrom`); the old one keeps signing until then and stays in the JWKS for 2 more hours so tokens already issued still verify. **Inline issuers must re-paste the new JWKS** (`next.jwks`) into Anthropic before `activeFrom`. `explicit_url` issuers pick it up on their own.

**Rotate the Better Auth secret with Better Auth's versioned secrets** (`secrets: [{ version, value }]` or `BETTER_AUTH_SECRETS`, newest first). The plugin encrypts with Better Auth's `secretConfig`, as Better Auth's own `jwt` plugin does: new data is written under the current version and data written under an older version still decrypts as long as that version stays in the list. Data written while you used a plain `secret` also still decrypts after you switch, as long as the old value is one of the versions.

**Replacing the secret outright** (or dropping a version that data was written under) makes those stored signing keys and customer tokens undecryptable. Then run `claudeBillingRotateKey()` (re-register the issuer, wait 15 minutes) and have token-mode customers link again.

## Token mode limits

- **The refresh lock is in the database, so it works across instances.** One refresh per customer at a time; waiters poll for the result for up to about 10 seconds and then get a retryable error. The lock needs an adapter whose `updateMany` returns a count (see [adapters](#database-migrations-and-adapters)); the plugin checks at startup.
- **The circuit breaker is per-process.** After a refresh that "might have worked" (a 5xx, or a dropped connection after sending), the plugin resends once immediately and pauses other refreshes in that process until it resolves, for at most 60 seconds. Other instances are not paused.
- **Refresh calls time out at 12 seconds.** A timeout with no answer is never resent; the link is marked `needs_relink`.
- **Clock skew between instances must stay well under about 18 seconds.** Lock leases and Anthropic's 30-second repeat window are judged on each instance's clock.
- **A double failure ends in a relink, by design.** If the first send gets a 5xx (or drops) and the immediate resend also fails, the plugin cannot know whether the token was consumed. That call fails with `ANTHROPIC_UNAVAILABLE` and the sends stay recorded; a later attempt may only repeat the token inside Anthropic's 30-second window. Once that window has passed unconfirmed, the link is marked `needs_relink` (reason `refresh_unconfirmed`) rather than risk a send that would silently revoke the connection.
- Refresh tokens last at most one year from the code exchange and are not extended; plan for customers to relink yearly. A refresh token past its expiry is not sent: the link goes to `needs_relink` (reason `refresh_token_expired`, `onRefreshFailed` fires), never to `suspended`.
- **Network failures and runtimes.** A refresh that fails before any connection is made (Node/undici `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, connect timeout; Bun `ConnectionRefused`, `FailedToOpenSocket`) does not count as a send and can be retried later. Any other network error counts as "might have been sent" and gets the one immediate resend. **On Cloudflare Workers fetch errors carry no code, so every network failure counts as "might have been sent"**: an outage there can push customers who refresh during it to `needs_relink`. A resend that is refused before use (unreachable, 429, 503 with `retry-after`) is not counted, so one repeat stays available inside the window.
- **A custom `fetch` must not retry** (see the [configuration reference](#configuration-reference)).

## Cloudflare Workers

Works on Workers with the `nodejs_compat` compatibility flag; no extra flags needed.

## Error codes

Plugin errors reach HTTP clients as `{ code, message }` with the status below. Codes are also available as `CLAUDE_BILLING_ERROR_CODES` (and Better Auth's `$ERROR_CODES`). In the link callback they arrive as `?error=<CODE>` on the redirect.

| Code                         | HTTP                      | Meaning                                                                                                                                                           |
| ---------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOT_LINKED`                 | 404                       | This customer has not linked a Claude account.                                                                                                                    |
| `ALREADY_LINKED`             | 409                       | This customer is already linked.                                                                                                                                  |
| `CUSTOMER_NOT_AUTHORIZED`    | 403 (401 with no session) | No session, `authorizeCustomer` refused, no organization given, or (user mode) a `referenceId` that is not the session user.                                      |
| `LINK_STATE_INVALID`         | 400                       | The link state is missing, expired, replayed, or from a different browser or user.                                                                                |
| `LINK_DENIED`                | 403                       | The customer denied the approval.                                                                                                                                 |
| `ANTHROPIC_CONFIG_ERROR`     | 500                       | Misconfiguration: wrong ids or audiences, an unregistered redirect URI or issuer, an undecryptable stored secret.                                                 |
| `ANTHROPIC_UNAVAILABLE`      | 503                       | Anthropic is down, rate limited (429) or the request failed; try again later.                                                                                     |
| `BILLING_NOT_AUTHORIZED`     | 403                       | The customer has not authorized billing to this app (usually after they revoked it). The link is marked unlinked.                                                 |
| `NOT_BILLABLE`               | 402                       | The customer's account cannot be billed, the link is suspended, or the request is to an endpoint linked billing does not support.                                 |
| `SPEND_LIMIT_REACHED`        | 402                       | The customer's own spend limit is reached.                                                                                                                        |
| `NEEDS_RELINK`               | 409                       | The link is no longer valid; the customer must link again. In the callback (token mode): the profile is still connected at Anthropic; call `unlink`, then `link`. |
| `TOKEN_MODE_DISABLED`        | 400                       | The endpoint needs `tokenMode: true`.                                                                                                                             |
| `INVALID_CALLBACK_URL`       | 400                       | `link`: `callbackURL` does not pass Better Auth's trusted-origins check.                                                                                          |
| `INVALID_ERROR_CALLBACK_URL` | 400                       | `link`: `errorCallbackURL` does not pass Better Auth's trusted-origins check.                                                                                     |

`INVALID_CALLBACK_URL` and `INVALID_ERROR_CALLBACK_URL` come only from `link` (as an HTTP error, never as a redirect) and are not in `CLAUDE_BILLING_ERROR_CODES`; they use the same codes as Better Auth's own callback-URL checks.

`BILLING_NOT_AUTHORIZED`, `NOT_BILLABLE` and `SPEND_LIMIT_REACHED` also fire the `onBillingError` hook. Anthropic's raw error bodies are kept on `error.cause` with tokens removed.

## Database, migrations and adapters

The plugin adds two tables through Better Auth's schema: **`claudeBillingLink`** (one row per customer) and **`claudeBillingKey`** (built-in issuer signing keys). Pending link state uses Better Auth's existing `verification` table.

Create them with Better Auth's CLI, as for any plugin:

```sh
npx auth@latest generate   # or: npx @better-auth/cli generate
npx auth@latest migrate    # Kysely adapter only; otherwise apply the generated schema yourself
```

**Tested adapters:** memory and SQLite (via Kysely). Other adapters (Drizzle, Prisma, MongoDB, other SQL dialects) go through the same Better Auth adapter interface and are expected to work, but are not tested here.

**Both modes need an adapter whose `updateMany` returns the number of rows changed.** Linking, unlinking and the status reconcile are conditional `updateMany` calls whose count decides who won a race (and fires hooks once); in token mode the refresh lock is one too. With an adapter that returns no count, every link would look lost. Better Auth's built-in adapters return counts. The plugin checks for `updateMany` at startup in token mode only.

### Custom table names

To fit your naming scheme, rename either table and any of its columns with the `schema` option, as with Better Auth's own plugins. Keys are the plugin's names; values are yours:

```ts
claudeBilling({
  // ...
  schema: {
    claudeBillingLink: {
      modelName: "claude_billing_link",
      fields: { referenceId: "reference_id", userProfileId: "user_profile_id" },
    },
    claudeBillingKey: { modelName: "claude_billing_key" },
  },
});
```

Set it before you run `generate` or `migrate`. The plugin still uses its own names in code, and Better Auth maps them to yours. Changing names on a database that already has the tables is a rename you migrate yourself.

## Live smoke test

`test/live.smoke.test.ts` runs the whole flow against the real beta. It is skipped unless `CLAUDE_BILLING_LIVE=1`, reads its configuration from `CLAUDE_BILLING_*` environment variables (see the file header), prints an approval URL, waits for you to paste the callback URL, then sends one 1-token billed message. Run it by hand only.

## License

MIT
