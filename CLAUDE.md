# better-auth-claude-billing: rules for coding agents

This file is for agents working in an app that **uses** this package. To load it in your
project, add this line to your project's `CLAUDE.md`:

```
@node_modules/better-auth-claude-billing/CLAUDE.md
```

For a step-by-step integration, use the skill in
`node_modules/better-auth-claude-billing/skills/better-auth-claude-billing/SKILL.md`.

## What the package does

A Better Auth plugin for Claude Platform linked billing: an app's customers link their own
Claude organization, and Claude API calls made for them are billed to them. Beta, like the
Anthropic feature behind it. Anthropic's docs win where they disagree with this package:
https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing

## Rules

1. **The billed customer comes from the session, or from trusted server state. Never from
   request input.** `createBilledAnthropic(auth, { headers })` bills the session's customer.
   `createBilledAnthropic(auth, { referenceId })` with no `headers` bills whoever you name and
   skips `authorizeCustomer`; use it only in jobs, with ids read from your own database.
   Anthropic bills whichever linked profile it is told to, with no error, so a spoofable id
   is a billing-fraud bug.
2. **A route that bills a team named in the URL** passes both:
   `createBilledAnthropic(auth, { headers, referenceId: params.teamId })`. With
   `customer: "organization"`, `authorizeCustomer` must check membership; return exactly `true`.
3. **One billed client per request or job.** The client captures the customer when created.
4. **Billed clients only reach** `POST /v1/messages`, `POST /v1/messages/count_tokens` and
   `GET /v1/models[/{id}]`. Anything else throws `NOT_BILLABLE` before sending. Batches,
   Managed Agents and code execution are not supported by linked billing.
5. **Never fall back to the app's own API key** when a customer can't be billed. Show a
   "link Claude" or "can't be billed" state instead.
6. **No client secret.** The plugin authenticates to Anthropic with JWTs it signs itself
   (workload identity federation). If the developer has an OAuth client secret
   (`sk-ant-ocs…`), it is unused. If it appears in chat, code, logs or env, say so at once
   and tell them to rotate it in the Console; never store or use it.
7. **Do not add a retrying `fetch`** to the plugin's `fetch` option. A refresh token resent
   outside Anthropic's 30-second window revokes the customer's link.
8. **Run `auth.api.claudeBillingSetup()` once after deploy**, register the issuer it prints,
   and expect linking to fail with "No active Claude billing signing key" for the first 15
   minutes. That is normal.
9. **Never replace the Better Auth secret outright.** Rotate with versioned `secrets`; the
   plugin's signing keys and tokens are encrypted with it.
10. **Set `profileName`** in user mode if user names may be empty: the default falls back to
    the user's email, which is sent to Anthropic.

## Errors you will catch

Three shapes reach app code. Map them in one place:

- `ClaudeBillingError` (thrown before a request, e.g. `NOT_LINKED`): `err.name ===
  "ClaudeBillingError"`, `err.code`, `err.status`. It may also arrive as `err.cause`.
- Better Auth `APIError` from `auth.api.*` calls: `err.body.code`, `err.statusCode`.
- `@anthropic-ai/sdk` `APIError` from a billed call that Anthropic refused:
  `err.error?.error?.details?.error_code` is `user_profile_billing_not_authorized`
  (`BILLING_NOT_AUTHORIZED`), `user_profile_not_billable` (`NOT_BILLABLE`) or
  `linked_organization_spend_limit_reached` (`SPEND_LIMIT_REACHED`). The plugin has already
  updated the link and fired hooks.

Match `ClaudeBillingError` by `name`, not `instanceof`: the package's entry points are
bundled separately.

## Setup facts that trip people up

- Redirect URI to register: `<Better Auth baseURL incl. basePath>/claude-billing/callback`,
  e.g. `https://app.example.com/api/auth/claude-billing/callback`. Exact match.
- Issuer URL: `<baseURL>/claude-billing`. JWKS: `<baseURL>/claude-billing/jwks`. Use the
  **Explicit URL** JWKS source on a public HTTPS host; paste inline JWKS for private hosts.
- Subject the plugin signs: `better-auth-claude-billing` (override with
  `identity: { type: "builtin", subject }`). The OAuth app's subject pattern and the
  federation rule's subject must match it.
- The app's **Expected audience** appears on its Client authentication tab only after an
  identity provider is chosen and saved. The federation rule's audience is any value you
  choose; put the same value in `federationAudience`.
- The OAuth app needs a **workspace for connection tokens** (its API authentication
  settings; use the Default workspace). Without it the link callback fails with
  `unauthorized_client: no workspace is set for the tokens of this app's connections`.
- Setup errors surface as `ANTHROPIC_CONFIG_ERROR` with Anthropic's reason in the message;
  link-callback failures are also logged by Better Auth's logger as `claudeBilling: …`.
- Changing the app's domain changes the redirect URI, issuer and JWKS URLs: update all three
  in the Console.
- Publishing the OAuth app needs a DNS TXT record on the homepage's domain. `*.workers.dev`
  and similar shared hosts can't take one; until published, only the app's Test users can
  link.
- Customers can link only if their organization pays Anthropic directly (prepaid or
  invoice). Subscription-only and cloud-marketplace organizations can't, and promotional
  credits don't pay for linked usage.
