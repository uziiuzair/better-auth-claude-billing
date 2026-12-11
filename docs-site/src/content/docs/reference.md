---
title: Configuration & server API
description: Every option, HTTP endpoint, server-only function, client method and export.
---

Tables for looking things up. For a guided path, start at the [Quickstart](/docs/quickstart/).
IDs and audiences in the first table come from the [Console setup](/docs/console-setup/).

## Options

Pass these to `claudeBilling({ ... })`.

### Required

| Option                    | What it is                                                       |
| ------------------------- | ---------------------------------------------------------------- |
| `clientId`                | The OAuth app's client ID. Must start with `clid_`.              |
| `organizationId`          | Your Anthropic organization's UUID.                              |
| `federationRuleId`        | The operator service account's federation rule. Must start with `fdrl_`. |
| `clientAssertionAudience` | The OAuth app's **Expected audience** (Client authentication tab). |
| `federationAudience`      | The audience you chose for the federation rule.                  |

### Optional

| Option              | Default                      | What it does                                                                                                                                                                                   |
| ------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceAccountId`  | none                         | Must start with `svac_`.                                                                                                                                                                       |
| `workspaceId`       | none                         | Must start with `wrkspc_`.                                                                                                                                                                     |
| `customer`          | `"user"`                     | `"user"` bills the session user; `"organization"` bills an organization. See [Choosing a mode](/docs/choosing-a-mode/).                                                                             |
| `authorizeCustomer` | none                         | `({ user, session, referenceId, action }) => boolean \| Promise<boolean>`. **Required** when `customer` is `"organization"`. Return exactly `true` to allow. `action`: `link`, `unlink`, `status`, `access-token`, `bill`. |
| `profileName`       | user's name, else email, else ID | `(ctx) => string`: the name sent to Anthropic for the customer's profile. `ctx` has `referenceId`, `referenceType`, `userId`, `user`, `session`. See [privacy](/docs/production/#profile-names-and-privacy). |
| `tokenMode`         | `false`                      | Adds `offline_access` and stores customer tokens. See [token mode](/docs/choosing-a-mode/#if-you-turn-on-token-mode).                                                                                 |
| `identity`          | built-in issuer              | `{ type: "builtin", subject?, keyAlgorithm?: "ES256" \| "RS256" }` (subject default `better-auth-claude-billing`, algorithm default `ES256`) or `{ type: "custom", getAssertion({ audience }) => Promise<string> }`. With `custom`, the issuer routes are not served (404). |
| `redirectPath`      | `"/claude-billing/callback"` | Must start with `/`. A custom value must also be registered on the OAuth app.                                                                                                                  |
| `hooks`             | none                         | `onLinked`, `onUnlinked`, `onRefreshFailed`, `onBillingError`. Each gets an event with `referenceId`. A hook that throws is logged and ignored.                                                 |
| `fetch`             | `globalThis.fetch`           | For tests and custom transports. **It must not retry**: it also carries token refreshes, and a refresh token resent outside Anthropic's 30-second window silently revokes the customer's link. |
| `rateLimit`         | see [Rate limits](#rate-limits) | `false`, or `{ link?, status?, accessToken? }`, each `{ window, max }` (seconds, requests per client IP). `false` adds no rules of its own; Better Auth's global limit still applies. |
| `schema`            | none                         | Rename tables and columns. See [Custom table names](#custom-table-names). |
| `authHost`          | `https://auth.claude.com`    | Tests only.                                                                                                                                                                                    |
| `apiHost`           | `https://api.anthropic.com`  | Tests only.                                                                                                                                                                                    |

Startup checks: the ID prefixes above, non-empty `organizationId` and audiences, a valid
`customer`, `authorizeCustomer` in organization mode, `redirectPath` starting with `/`, and a
valid `identity`. A failed check throws an error starting `claudeBilling:` when your app
starts.

## Rate limits

The plugin adds rules to Better Auth's rate limiter for the endpoints that call Anthropic or hand out tokens:

| Endpoint                            | Default     | Option key    |
| ----------------------------------- | ----------- | ------------- |
| `POST /claude-billing/link`         | 5 per 60 s  | `link`        |
| `GET /claude-billing/status`        | 30 per 60 s | `status`      |
| `POST /claude-billing/access-token` | 30 per 60 s | `accessToken` |

```ts
claudeBilling({
  // ...
  rateLimit: { link: { window: 60, max: 10 } }, // the others keep their defaults
});
```

Good to know:

- Better Auth's limiter is **off by default outside production**. Set `rateLimit: { enabled: true }` in `betterAuth()` to try it locally.
- It counts per client IP and path. Behind a proxy or on Cloudflare, set `advanced.ipAddress` so it sees the real IP, or every visitor shares one bucket.
- It sees only the path, so the `status` rule counts plain reads and `?refresh=true` alike.
- It covers HTTP requests only, not `auth.api.*` calls from your server.
- `POST /claude-billing/unlink` and the link callback also call Anthropic but get no rule of their own; Better Auth's global limit covers them. To tighten them, or to override the plugin's rules from Better Auth's side, use `rateLimit.customRules` in `betterAuth()` with the full path, for example `"/claude-billing/unlink": { window: 60, max: 5 }`.

## Custom table names

Rename either table and any of its columns with the `schema` option, the same way as Better Auth's own plugins. Keys are the plugin's names; values are yours:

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

Set it **before** you run `generate` or `migrate`. The plugin keeps using its own names in code and Better Auth maps them to yours. Renaming tables that already exist is a migration you write yourself.

## Typed plugin lookup

The package registers itself in Better Auth's plugin registry, so inside your own plugins or hooks `ctx.context.getPlugin("claudeBilling")` is typed. This needs `@better-auth/core` installed, which comes with `better-auth`; the package lists it as a peer dependency.

## HTTP endpoints

Under Better Auth's base URL (`<base>`, for example `https://your-app.example/api/auth`).

| Method and path                                        | Who can call                  | Does                                                                         |
| ------------------------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------- |
| `POST /claude-billing/link`                            | signed-in session             | Body `{ callbackURL, errorCallbackURL?, referenceId? }`. Returns `{ url }`.  |
| `GET <redirectPath>`                                   | public (Anthropic's redirect) | Finishes the link. Not for your code.                                        |
| `GET /claude-billing/status`                           | signed-in session             | Query `?referenceId=&refresh=true`; `refresh` asks Anthropic.                |
| `POST /claude-billing/unlink`                          | signed-in session             | Body `{ referenceId? }`. Revokes the connection. Safe to repeat.             |
| `POST /claude-billing/access-token`                    | signed-in session             | Body `{ referenceId? }`. Token mode only.                                    |
| `GET /claude-billing/jwks`                             | public                        | The JWKS. Built-in issuer only.                                              |
| `GET /claude-billing/.well-known/openid-configuration` | public                        | Issuer metadata. Built-in issuer only.                                       |

## Server-only functions

Call these as `auth.api.*`. They are never reachable over HTTP.

| Function                                                                                        | Does                                                                                               |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `claudeBillingSetup()`                                                                          | Creates the first signing key if none exists. Returns `{ issuer, jwksUri, jwks, activeFrom }`.     |
| `claudeBillingRotateKey()`                                                                      | Publishes a new key. Same return shape. See [rotation](/docs/production/#rotating-the-signing-key).     |
| `getClaudeBillingContext({ headers, body?: { referenceId } } \| { body: { referenceId } })`     | Everything for one operator-mode billed request: `{ referenceId, userProfileId, operatorToken, headers, billingPolicy }`. |
| `getClaudeBillingAccessToken({ headers, body?: { referenceId } } \| { body: { referenceId } })` | Token mode: `{ referenceId, accessToken, expiresAt }`.                                             |
| `claudeBillingUnlinkCustomer({ body: { referenceId } })`                                        | Unlinks that customer without a session. Returns `{ status }` (`not_linked` if none).              |

The `{ body: { referenceId } }` form skips all checks. Use it only with IDs from your own
database: see [Background jobs](/docs/background-jobs/#the-warning).

## `createBilledAnthropic`

```ts
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";

createBilledAnthropic(
  auth,
  { headers } | { headers, referenceId } | { referenceId },
  { as?: "operator" | "customer", client?: ClientOptions },
): Promise<Anthropic>
```

- `as: "operator"` (default): operator token plus billing headers.
- `as: "customer"`: the customer's own access token. Token mode only.
- `client`: other `@anthropic-ai/sdk` options. Credentials, `baseURL` and `fetch` are set by
  the plugin.

See [Billing requests](/docs/billing-requests/).

## Client methods

From `claudeBillingClient()` in `better-auth-claude-billing/client`. Each returns Better
Auth's usual `{ data, error }`.

| Method                                                          | Does                                                                                         |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `link({ callbackURL, errorCallbackURL?, referenceId?, disableRedirect? })` | Starts linking and sends the browser to Anthropic. With `disableRedirect: true`, returns `{ url }` instead. |
| `status({ query?: { referenceId?, refresh? } })`                | `{ status, linkedAt, unlinkedAt, unlinkReason }`.                                            |
| `unlink({ referenceId? })`                                      | Unlinks.                                                                                     |
| `accessToken({ referenceId? })`                                 | Token mode only: `{ accessToken, expiresAt }`.                                               |

## Link statuses

| Status         | Means                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `not_linked`   | Never linked.                                                                                      |
| `linked`       | Linked and billable as far as the plugin knows.                                                    |
| `unlinked`     | Unlinked, here or at Anthropic.                                                                    |
| `needs_relink` | The link can't be used any more (for example a dead refresh token). Call `link` again.            |
| `suspended`    | Anthropic reports the customer's organization is suspended. Billed calls fail with `NOT_BILLABLE` until they unlink or link again. |

## Database tables

| Table               | Holds                                         |
| ------------------- | --------------------------------------------- |
| `claudeBillingLink` | One row per customer.                         |
| `claudeBillingKey`  | The built-in issuer's signing keys.           |

Pending link attempts use Better Auth's existing `verification` table.

## Exports

| Import from                              | Exports                                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `better-auth-claude-billing`             | `claudeBilling`, `handleClaudeBillingError`, `ClaudeBillingError`, `CLAUDE_BILLING_ERROR_CODES`, `claudeBillingSchema`, `toAPIError`, `resolveOptions`, and the types `ClaudeBillingOptions`, `ClaudeBillingErrorCode`, `BillingContext`, `AccessToken` and others |
| `better-auth-claude-billing/client`      | `claudeBillingClient`                                                                                                                           |
| `better-auth-claude-billing/anthropic`   | `createBilledAnthropic`, type `BillingContext`                                                                                                  |

Error codes and their meanings: [Errors & troubleshooting](/docs/troubleshooting/#every-error-code).
