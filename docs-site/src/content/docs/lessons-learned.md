---
title: Lessons learned
description: Hard-won lessons from real setups, newest first - the exact error, why it happened and the fix.
---

Hard-won lessons from real setups, **newest first**. Each one has the exact text you see,
why it happened, and the fix. New lessons are added here as they're learned, and the step or
troubleshooting entry where each one applies links back to it.

Looking for an error that isn't here? See [Errors & troubleshooting](/docs/troubleshooting/).

## 2026-12-11: the first real end-to-end run

Twelve lessons from the first time the whole flow ran for real: Console setup, deploy on
Cloudflare Workers, link, and a billed call.

### Code exchange fails: no workspace for connection tokens

_Learned 2026-12-11._

- **What you see:** the customer approves on Anthropic's page, comes back, and the link
  fails with
  `Anthropic rejected the code exchange (400 unauthorized_client): no workspace is set for the tokens of this app's connections; set connection_token_workspace_id on the app`.
- **Why:** the OAuth app needs a workspace for its connection tokens. Anthropic's setup guide
  doesn't mention it, and nothing complains until the very last step, after the customer
  has already approved.
- **Fix:** in the OAuth app's **API authentication** settings, choose the **Default
  workspace** and save. See
  [Set the workspace for connection tokens](/docs/console-setup/#5-set-the-workspace-for-connection-tokens).

### redirect_uri is not registered

_Learned 2026-12-11._

- **What you see:**
  `Anthropic rejected the authorization request (400 invalid_request): redirect_uri is not registered for this client`.
- **Why:** the redirect URI must match **exactly**. Ours broke after moving the app to a new
  domain.
- **Fix:** register `https://your-app.example/api/auth/claude-billing/callback`. After a
  domain move, update all three: the redirect URI, the issuer URL
  (`https://your-app.example/api/auth/claude-billing`) and the JWKS URL
  (`https://your-app.example/api/auth/claude-billing/jwks`). See
  [Changing your domain later](/docs/console-setup/#changing-your-domain-later).

### No active signing key for 15 minutes

_Learned 2026-12-11._

- **What you see:** `ANTHROPIC_CONFIG_ERROR: No active Claude billing signing key…`
- **Why:** normal for 15 minutes after the first-run setup. Anthropic requires a new key to
  be published 15 minutes before it is first used.
- **Fix:** wait until `activeFrom`. Don't re-run the setup expecting it to help: it only
  creates a key if none exists. See
  [Deploy, then run the first-run setup](/docs/console-setup/#2-deploy-then-run-the-first-run-setup).

### “Expected audience” is nowhere to be found

_Learned 2026-12-11._

- **What you see:** no **Expected audience** field anywhere in the Console.
- **Why:** it only appears on the OAuth app's **Client authentication** tab after you choose
  the identity provider and click **Save**.
- **Fix:** choose the identity provider, set the subject pattern, save, look again. See
  [Turn on client authentication](/docs/console-setup/#4-turn-on-client-authentication-for-the-oauth-app).

### The Console hands you a client secret you don't need

_Learned 2026-12-11._

- **What you see:** an OAuth client secret starting `sk-ant-ocs…`.
- **Why:** the plugin never uses one. It signs its own tokens (JWTs) through workload
  identity federation.
- **Fix:** don't paste it anywhere: not in code, not in your environment. If it was exposed
  (pasted in a chat, committed to git), rotate it in the Console.

### An issuer and a service account aren't enough: you need a federation rule

_Learned 2026-12-11._

- **What you see:** the issuer and the service account exist, but you have no `fdrl_` ID for
  `federationRuleId`, and operator token exchanges can't work.
- **Why:** Anthropic only trusts the plugin's tokens through a **federation rule** that ties
  the issuer to the service account.
- **Fix:** create the rule with subject `better-auth-claude-billing`, an audience you choose
  (for example `https://api.anthropic.com`) that must equal `federationAudience`, and scope
  `workspace:developer`. See
  [Connect workload](/docs/console-setup/#3-connect-workload-issuer-service-account-and-federation-rule).

### You can't publish an app whose homepage is on workers.dev

_Learned 2026-12-11._

- **What you see:** publishing the OAuth app asks for a DNS TXT record you can't create.
- **Why:** publishing needs a TXT record on the homepage's domain, and a shared host such as
  `*.workers.dev` can't take one. Until the app is published, only its **Test users** can
  link.
- **Fix:** use your own domain for the homepage (`https://your-app.example`). Until then,
  add Test users. See [Testing vs published](/docs/console-setup/#1-create-the-oauth-app).

### Your own organization can link while the app is in testing

_Learned 2026-12-11._

- **What you see:** a question, not an error: can you test with your own organization
  before the app is published? Yes, confirmed on the first run.
- **Why:** while the app is in testing, its Test users can link, and that includes linking
  the organization that owns the app.
- **Fix:** nothing to fix; it's handy for a first test. Remember it bills **your own**
  organization.

### Placeholder config values must still look valid

_Learned 2026-12-11._

- **What you see:** the whole auth instance fails to start with
  `claudeBilling: clientId must be a string starting with "clid_"` (or the same for `fdrl_`).
- **Why:** the plugin checks ID prefixes at startup.
- **Fix:** while you wait for the real IDs, use `clid_pending`, `fdrl_pending` and the
  all-zero UUID `00000000-0000-0000-0000-000000000000` for `organizationId`. See
  [the Quickstart](/docs/quickstart/#steps).

### Cloudflare Workers: “Illegal invocation”, and one auth per isolate

_Learned 2026-12-11._

- **What you see:** on Workers, every call to Anthropic fails with `Illegal invocation`, or
  is rejected because of `redirect: "error"`.
- **Why:** older plugin versions called the global `fetch` unbound and passed
  `redirect: "error"`, which Workers doesn't accept. Fixed in the package.
- **Fix:** update the package. Also build `betterAuth()` **once per isolate** (from `env`),
  not per request, so the operator token is cached instead of exchanged on every request.
  See [Cloudflare Workers](/docs/production/#cloudflare-workers).

### Read the server log first

_Learned 2026-12-11._

- **What you see:** an error that says only `400 invalid_request`.
- **Why:** older versions dropped Anthropic's description, and the customer only sees
  `?error=<CODE>`.
- **Fix:** update the package: errors now include Anthropic's own description, and
  link-callback failures are logged as `claudeBilling: …` lines. On Workers, watch them with
  `npx wrangler tail`. See
  [Check your server logs first](/docs/troubleshooting/#the-messages-people-hit-most).

### Workers Free: about 50 D1 queries per invocation

_Learned 2026-12-11._

- **What you see:** a background sweep over many rows hits D1's per-invocation query limit
  and stops partway.
- **Why:** on Workers Free, D1 allows about 50 queries per invocation (Workers Paid: 1,000).
- **Fix:** process small batches per run and let the next run pick up the rest. See
  [Cloudflare Workers](/docs/production/#cloudflare-workers).
