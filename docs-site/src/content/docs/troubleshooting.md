---
title: Errors & troubleshooting
description: Every error code, what you see, why it happens and how to fix it - plus the exact messages people hit during setup.
---

Start with [the messages people hit most](#the-messages-people-hit-most) if you are setting
up. Look up a code in [every error code](#every-error-code) if you are handling errors in
your app.

## The messages people hit most

:::tip[Check your server logs first]
When a link fails, the customer only sees `?error=<CODE>` on your callback page. The details
are in your server logs, written through Better Auth's logger: look for lines starting
`claudeBilling: code exchange failed (…)` or
`claudeBilling: Anthropic returned the link with error=…`. `ANTHROPIC_CONFIG_ERROR` messages
also end with Anthropic's own description of what was wrong.
:::

### “No active Claude billing signing key. Run auth.api.claudeBillingSetup(), register the issuer with Anthropic, and wait 15 min for the new key to become active.”

- **Why:** the plugin has no signing key it may use yet. Either the first-run setup never ran
  against this database, or it ran less than 15 minutes ago. Anthropic requires a new key to
  be published 15 minutes before it is used.
- **Fix:** run `auth.api.claudeBillingSetup()` once
  ([how](/console-setup/#2-deploy-then-run-the-first-run-setup)), register the issuer, and
  wait until its `activeFrom` time.
- **You should see** linking work after `activeFrom`.

### “redirect_uri is not registered for this client”

- **Why:** the redirect URI your app sends differs from the one registered on the OAuth app.
  Usual causes: the domain changed, a trailing slash, `http` vs `https`, a different base
  path, a custom `redirectPath`, or a `clientId` from a different OAuth app.
- **Fix:** register exactly `<base>/claude-billing/callback` (or `<base><redirectPath>`) on
  the OAuth app whose Client ID is in your config. See
  [Create the OAuth app](/console-setup/#1-create-the-oauth-app).
- **You should see** Anthropic's approval page instead of the error.

### “no workspace is set for the tokens of this app's connections; set connection_token_workspace_id on the app”

- **What you see:** the customer approves on Anthropic's page, comes back, and the link
  fails with `?error=ANTHROPIC_CONFIG_ERROR`. Your server log shows
  `claudeBilling: code exchange failed (ANTHROPIC_CONFIG_ERROR): Anthropic rejected the code exchange (400 unauthorized_client): no workspace is set for the tokens of this app's connections; set connection_token_workspace_id on the app`.
- **Why:** the OAuth app has no workspace set for its connection tokens.
- **Fix:** in the OAuth app's **API authentication** settings, choose the **Default
  workspace** (the one your operator service account is in) and save. See
  [Set the workspace for connection tokens](/console-setup/#5-set-the-workspace-for-connection-tokens).
- **You should see** the next link attempt succeed.

### I can't find “Expected audience”

- **Why:** it appears on the OAuth app's **Client authentication** tab only after an
  identity provider is chosen and the tab is saved.
- **Fix:** follow [Turn on client authentication](/console-setup/#4-turn-on-client-authentication-for-the-oauth-app):
  choose the identity provider, set the subject pattern, click **Save**.
- **You should see** the Expected audience on the tab.

### “Anthropic rejected the operator token exchange (…)”

- **Why:** the federation rule doesn't match the plugin: its subject isn't
  `better-auth-claude-billing`, its audience isn't your `federationAudience`, or
  `federationRuleId` is the wrong `fdrl_` ID.
- **Fix:** compare the rule in the Console with your config, character by character. See
  [Connect workload](/console-setup/#3-connect-workload-issuer-service-account-and-federation-rule).

### `invalid_client`, or the app's signed assertion is rejected

- **Why:** the OAuth app's subject pattern isn't `better-auth-claude-billing`, its issuer
  isn't exactly `<base>/claude-billing`, or `clientAssertionAudience` isn't the app's
  Expected audience.
- **Fix:** check the [Client authentication tab](/console-setup/#4-turn-on-client-authentication-for-the-oauth-app).

### “Could not decrypt the Claude billing signing key…”

- **Why:** the Better Auth secret changed, so the stored key can't be read.
- **Fix:** see [Rotating the Better Auth secret](/production/#rotating-the-better-auth-secret).

### I can't publish the OAuth app

- **Why:** publishing needs a DNS TXT record on your homepage's domain, and shared hosts such
  as `*.workers.dev` can't take one.
- **Fix:** stay in testing and add **Test users** until you have your own domain. See
  [Testing vs published](/console-setup/#1-create-the-oauth-app).

### A team was billed for another team's usage

- **Why:** a `referenceId` taken from request input was passed **without** `headers`, which
  skips `authorizeCustomer`.
- **Fix:** pass `{ headers, referenceId }`. See [Background jobs](/background-jobs/#the-warning).

## The three error shapes

Errors reach your code in three shapes. Handle them in one place.

1. **`ClaudeBillingError`**, thrown by the plugin before a request is sent (for example
   `NOT_LINKED`). Read `err.code` and `err.status`. It may also arrive as `err.cause`.
   Match it by `err.name === "ClaudeBillingError"`, **not** `instanceof`: the package's entry
   points are bundled separately, so `instanceof` can be false.
2. **Better Auth `APIError`**, from `auth.api.*` calls. Read `err.body.code` and
   `err.statusCode`. Over HTTP, clients get `{ code, message }` with the status in the table
   below.
3. **`@anthropic-ai/sdk` `APIError`**, from a billed call that Anthropic refused. Read
   `err.error?.error?.details?.error_code`:

   | Anthropic's `error_code`                    | Plugin code              |
   | ------------------------------------------- | ------------------------ |
   | `user_profile_billing_not_authorized`       | `BILLING_NOT_AUTHORIZED` |
   | `user_profile_not_billable`                 | `NOT_BILLABLE`           |
   | `linked_organization_spend_limit_reached`   | `SPEND_LIMIT_REACHED`    |

   By the time you catch it, the plugin has already updated the link and fired your hooks.

After a failed **link**, the error arrives as `?error=<CODE>` on your `errorCallbackURL` (or
`callbackURL`). Read it on that page and show a message.

## One helper to read them all

Copy this into your app:

```ts
export function billingErrorCode(err: unknown): string | undefined {
  const e = err as any;
  for (const x of [e, e?.cause]) if (x?.name === "ClaudeBillingError") return x.code; // before sending
  if (typeof e?.body?.code === "string") return e.body.code; // auth.api.* APIError
  const anthropicCode = e?.error?.error?.details?.error_code; // SDK APIError
  return {
    user_profile_billing_not_authorized: "BILLING_NOT_AUTHORIZED",
    user_profile_not_billable: "NOT_BILLABLE",
    linked_organization_spend_limit_reached: "SPEND_LIMIT_REACHED",
  }[anthropicCode as string];
}
```

And what to tell the customer:

| Code                                     | Show the customer                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `NOT_LINKED`, `NEEDS_RELINK`             | "Link your Claude account"                                                 |
| `NOT_BILLABLE`, `BILLING_NOT_AUTHORIZED` | "Your Claude organization can't be billed (it must pay Anthropic directly)" |
| `SPEND_LIMIT_REACHED`                    | "Your organization's Claude spend limit is reached"                        |
| `CUSTOMER_NOT_AUTHORIZED`                | a plain 403 / "you don't have access"                                      |
| `ANTHROPIC_UNAVAILABLE`                  | "Try again in a moment"                                                    |
| `ANTHROPIC_CONFIG_ERROR`                 | a generic error; the message is for you, the developer                     |

All codes except the two `INVALID_*` ones are exported as `CLAUDE_BILLING_ERROR_CODES` (and
Better Auth's `$ERROR_CODES`).

## Every error code

### `NOT_LINKED` (404)

- **You see:** a billed call or `accessToken` fails before anything is sent.
- **Why:** this customer has not linked a Claude account.
- **Fix:** show your **Link your Claude account** button.

### `ALREADY_LINKED` (409)

- **You see:** the link callback redirects with `?error=ALREADY_LINKED`.
- **Why:** this customer is already linked.
- **Fix:** nothing to do; show the linked state. To switch accounts, `unlink` first.

### `CUSTOMER_NOT_AUTHORIZED` (403, or 401 with no session)

- **You see:** `link`, `unlink`, `status`, `accessToken` or a billed call is refused.
- **Why:** no session; `authorizeCustomer` didn't return exactly `true`; organization mode
  with no organization given and no active one; or, in user mode, a `referenceId` that isn't
  the session user.
- **Fix:** check the user is signed in, check your `authorizeCustomer`, and pass the team's
  ID. See [Choosing a mode](/choosing-a-mode/#if-you-bill-teams).

### `LINK_STATE_INVALID` (400)

- **You see:** the link callback redirects with `?error=LINK_STATE_INVALID`.
- **Why:** the link attempt is missing, expired (after 10 minutes), replayed, finished in a
  **different browser**, by a **different signed-in user**, or replaced by a newer link
  attempt in the same browser (the newest one wins).
- **Fix:** start the link again, in one tab, in the same browser, signed in as the same user.

### `LINK_DENIED` (403)

- **You see:** the link callback redirects with `?error=LINK_DENIED`.
- **Why:** the customer clicked deny on Anthropic's page.
- **Fix:** nothing is broken. Let them try again.

### `ANTHROPIC_CONFIG_ERROR` (500)

- **You see:** linking or billing fails; the message starts with something like
  `Anthropic rejected the authorization request (400 …)` and ends with Anthropic's own reason.
- **Why:** something in your setup is wrong: wrong IDs or audiences, an unregistered redirect
  URI or issuer, no active signing key, or a stored secret that can't be decrypted.
- **Fix:** read the end of the message, then the matching entry in
  [the messages people hit most](#the-messages-people-hit-most). Re-check the
  [env values table](/console-setup/#8-put-the-values-in-your-app).

### `ANTHROPIC_UNAVAILABLE` (503)

- **You see:** a call fails, or the link callback redirects with
  `?error=ANTHROPIC_UNAVAILABLE`.
- **Why:** Anthropic is down, rate limited you (429), or the request failed in transit. Also
  returned by `unlink` when Anthropic can't be reached (the link stays, so the user can
  retry).
- **Fix:** try again later.

### `BILLING_NOT_AUTHORIZED` (403)

- **You see:** a billed call fails with the SDK error code
  `user_profile_billing_not_authorized`.
- **Why:** the customer no longer authorizes billing to your app, usually because they
  revoked it. The plugin marks the link unlinked and fires `onBillingError` and
  `onUnlinked`. (Within 15 seconds of linking this answer is ignored, because Anthropic can
  take about 10 seconds to learn about a new link.)
- **Fix:** ask the customer to link again.

### `NOT_BILLABLE` (402)

- **You see:** a billed call fails.
- **Why:** one of three things: the customer's organization can't be billed (it must pay
  Anthropic directly, see [who can link](/introduction/#who-can-and-cannot-link)); the link is
  `suspended`; or you called an endpoint linked billing doesn't support (the message then
  says “… is not supported by linked billing”).
- **Fix:** for the first, tell the customer; for `suspended`, they must unlink or link again;
  for the last, see [allowed endpoints](/billing-requests/#only-these-endpoints-work).

### `SPEND_LIMIT_REACHED` (402)

- **You see:** a billed call fails with `linked_organization_spend_limit_reached`.
- **Why:** the customer's own spend limit, set in their Anthropic Console, is reached.
- **Fix:** tell the customer. Only they can raise it.

### `NEEDS_RELINK` (409)

- **You see:** a call fails, or (token mode) the link callback redirects with
  `?error=NEEDS_RELINK`.
- **Why:** the link is no longer valid (in token mode: the refresh token is dead, expired, or
  its state is unknown). In the callback, it means Anthropic still has this customer
  connected from before.
- **Fix:** call `link` again. From the callback: call `unlink`, then `link`.

### `TOKEN_MODE_DISABLED` (400)

- **You see:** `accessToken`, `getClaudeBillingAccessToken` or `{ as: "customer" }` fails.
- **Why:** these need `tokenMode: true`.
- **Fix:** turn on token mode if you really need it. See
  [Choosing a mode](/choosing-a-mode/#where-does-claude-run-operator-mode-or-token-mode).

### `INVALID_CALLBACK_URL` / `INVALID_ERROR_CALLBACK_URL` (400)

- **You see:** `link` fails right away (as an HTTP error, never as a redirect).
- **Why:** `callbackURL` or `errorCallbackURL` doesn't pass Better Auth's trusted-origins
  check.
- **Fix:** add the origin to Better Auth's `trustedOrigins`, or use a relative URL. These two
  codes come from Better Auth's own callback-URL checks and are not in
  `CLAUDE_BILLING_ERROR_CODES`.

## Still stuck?

- Anthropic's raw error bodies are kept on `error.cause`, with tokens removed.
- Check `status({ query: { refresh: true } })` to see what Anthropic thinks.
- Compare with the [live demo](https://billing-demo.uziiuzair.com), which runs this plugin.
