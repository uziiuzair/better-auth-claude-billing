---
title: Going to production
description: Key rotation, rotating the Better Auth secret, multiple instances, token-mode limits, privacy of profile names, Cloudflare Workers and beta caveats.
---

Read this once before real customers link. It assumes you finished the
[Console setup](/console-setup/).

## Rotating the signing key

The plugin signs its tokens with its own key (the **signing key**; the public half is
published in the **JWKS**, the list of public keys Anthropic checks signatures against).
Rotation is **not automatic**. Run this from a script or a scheduled job:

```ts
const next = await auth.api.claudeBillingRotateKey(); // server-only
console.log(next.activeFrom);
```

What happens:

1. The new key is published in the JWKS immediately.
2. It becomes the signing key 15 minutes later (`next.activeFrom`). The old key keeps signing
   until then.
3. The old key stays in the JWKS for 2 more hours, so tokens it already signed still check
   out.

You should see a new `activeFrom` about 15 minutes ahead, and two keys in your JWKS URL.

:::caution[If you registered the JWKS inline]
Inline JWKS doesn't update itself. Paste `next.jwks` into the Console **before**
`next.activeFrom`, or linking and billing fail when the new key takes over. With an
**Explicit URL** JWKS, Anthropic picks up the new key on its own.
:::

## Rotating the Better Auth secret

The plugin encrypts what it stores (customers' refresh and access tokens, its private
signing keys) with your Better Auth secret.

**Rotate it with Better Auth's versioned secrets**, never by replacing it:

```ts
betterAuth({
  secrets: [
    { version: 2, value: process.env.AUTH_SECRET_V2! }, // newest first: new data uses this
    { version: 1, value: process.env.AUTH_SECRET_V1! }, // keep while old data exists
  ],
  // ...
});
```

(or `BETTER_AUTH_SECRETS`, newest first). New data is written under the newest version; data
written under an older version still decrypts as long as that version stays in the list.
If you used a plain `secret` before, keep its value as one of the versions.

You should see existing links keep working after the switch.

:::danger[If you replace the secret outright]
Stored signing keys and customer tokens become unreadable, and you will see
“Could not decrypt the Claude billing signing key…”. To recover: run
`claudeBillingRotateKey()`, re-register the issuer (re-paste the JWKS if it is inline), wait
15 minutes,
and ask token-mode customers to link again.
:::

## More than one server instance

- **Operator mode** works across instances with nothing extra. Link, unlink and status
  updates are guarded in the database.
- **Your adapter's `updateMany` must return the number of rows changed**, in both modes.
  Better Auth's built-in adapters do. With one that returns no count, every link would look
  lost.

### Token mode limits

Read these only if you turned on [token mode](/choosing-a-mode/#if-you-turn-on-token-mode).
(A **refresh token** is the long-lived token used to get new short-lived access tokens;
Anthropic rotates it on every use.)

- **The refresh lock is in the database**, so it works across instances: one refresh per
  customer at a time. Others wait up to about 10 seconds, then get a retryable error.
- **The circuit breaker is per process.** After a refresh that "might have worked", the plugin
  resends once and pauses other refreshes in that process for at most 60 seconds. Other
  instances are not paused.
- **Refresh calls time out after 12 seconds.** A timeout is never resent; the link is marked
  `needs_relink`.
- **Keep clocks in sync**: clock skew between instances must stay well under about 18
  seconds.
- **A double failure ends in a relink, by design.** If a refresh and its one resend both
  fail, the plugin can't know whether the token was used, so after Anthropic's 30-second
  window it marks the link `needs_relink` rather than risk silently revoking it.
- **Refresh tokens last at most one year** and are not extended. Plan for token-mode
  customers to link again yearly.
- **Never give the plugin a retrying `fetch`.** A refresh token resent outside Anthropic's
  30-second window silently revokes the customer's link.

## Profile names and privacy

When a customer links, the plugin creates a **user profile** for them at Anthropic, with a
name. Anthropic shows that name to the customer, and it is sent to Anthropic.

The default is the user's `name`, **falling back to their email address** if the name is
empty, then to the ID. For an organization it's the organization's name, or its ID. If you
don't want to send that, set your own:

```ts
claudeBilling({
  // ...
  profileName: ({ referenceType, referenceId }) =>
    referenceType === "user" ? `Customer ${referenceId}` : `Organization ${referenceId}`,
});
```

You should see your chosen name on new links. The name is set once, when the profile is
created, and not updated afterwards.

## Cloudflare Workers

- Works with the **`nodejs_compat`** compatibility flag. No other flags are needed.
- On Workers, network errors carry no error code, so the plugin treats every network failure
  during a token-mode refresh as "might have been sent". An outage there can push customers
  who refresh during it to `needs_relink`. Operator mode is not affected by this.
- If you copy the [demo](https://billing-demo.uziiuzair.com)'s cleanup sweep: it assumes the
  **Workers Paid** plan (1,000 D1 queries per invocation). On the Free plan (50) each run
  handles only a few rows and the rest wait for the next run. This is about the demo's own
  sweep, not the plugin.

## Things the plugin does not do

- It doesn't call Anthropic's Admin API; the [Console setup](/console-setup/) stays manual.
- It doesn't rotate keys on a schedule; you run `claudeBillingRotateKey()`.
- There are no webhooks from Anthropic, so unlinks are noticed on the next refused request,
  failed refresh, or `status({ query: { refresh: true } })`.
- It never bills you when a customer can't be billed.

## Beta caveats

Linked billing is a beta feature of Claude Platform, and this plugin is beta too. Anthropic
can change the API, and the Console screens may not match these docs word for word. Where
they disagree,
[Anthropic's docs](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing/set-up-your-app)
win.
