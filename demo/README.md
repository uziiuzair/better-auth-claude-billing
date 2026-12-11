# Claude billing demo

A small Cloudflare Worker that shows [`better-auth-claude-billing`](../README.md) working.
A visitor clicks **Start demo** and becomes a throwaway guest (no signup). They link their
own Claude Platform organization through Anthropic's real approval page, send a message to
Claude, and see two things: the exact request that went to Anthropic (billing headers
highlighted) and a receipt showing **their** organization paid, not the demo.

Guests, and their links at Anthropic, are removed about 30 minutes after they start.
Each guest gets 10 messages of at most 500 characters.

You can run it two ways: locally against a fake Anthropic (no accounts needed), or deployed
against the real Anthropic.

## Run it locally with the fake Anthropic

You need Node 20+ and [pnpm](https://pnpm.io). No Cloudflare or Anthropic account.

1. From the repository root, install and build the package:

   ```sh
   pnpm install
   pnpm build
   ```

   You should see a `dist/` folder appear at the repository root.

2. Start the demo and the fake Anthropic together:

   ```sh
   pnpm --filter better-auth-claude-billing-demo dev:fake
   ```

   You should see `Fake Anthropic on http://127.0.0.1:4010`, then wrangler's startup text,
   then `Ready. Open http://localhost:8787`. The script has already set up the database and
   the signing key for you.

   If port 8787 or 4010 is busy, pick others:
   `DEMO_PORT=8791 FAKE_PORT=4011 pnpm --filter better-auth-claude-billing-demo dev:fake`.

3. Open the URL it printed and click **Start demo**. You should see a guest session start.

4. Click the link button. Your browser goes to a page titled **Fake Anthropic**.
   Click **Approve**. You should land back on the demo showing a linked state.

5. Type a prompt and send it. You should see a reply, the request inspector with the billing
   headers highlighted, and a receipt.

6. Click **Unlink**. You should see the demo go back to the unlinked state.

7. Press Ctrl+C in the terminal. You should see both servers stop.

In fake mode the clock is moved 16 minutes ahead on purpose. A new signing key normally
becomes usable only 15 minutes after it is created (see [Wait 15 minutes](#7-wait-15-minutes));
the shifted clock skips that wait. This only happens when `FAKE_ORIGIN` is set, which is
never the case in production.

Settings come from `.dev.vars` if you have one, else from `.dev.vars.example` (copy it to
`.dev.vars` to edit). `pnpm dev` (plain `wrangler dev`) needs a `.dev.vars` and real values.

## Deploy to Cloudflare

You need a Cloudflare account and an Anthropic Console account with an organization that has
Claude Platform access. Run everything below from this `demo/` folder after `pnpm install`
and `pnpm build` at the repository root.

### 1. Create the database

```sh
npx wrangler d1 create claude-billing-demo
```

You should see a `database_id`. Paste it into `wrangler.jsonc` as `database_id`, replacing
the id that is there (that one belongs to the hosted demo's own database).

### 2. Set the public URL

Your Worker will live at `https://claude-billing-demo.<your-subdomain>.workers.dev`. Set that
exact URL as the `BETTER_AUTH_URL` var in `wrangler.jsonc` (replacing `http://localhost:8787`).
No trailing slash. You should see no other changes needed in that file.

### 3. Create the OAuth app

In the Anthropic Console (https://platform.claude.com/settings/oauth-apps), click **Create**.

1. **Redirect URI:** `https://<your-host>/api/auth/claude-billing/callback` (exact match, no
   trailing slash).
2. Under **What the app can do**, choose **Bill and link to organizations**, accept the terms,
   and click **Continue**.
3. On the two authentication dialogs, click **Skip for now**. Steps 6 and 7 fill them in.
4. Copy the **Client ID** (`clid_...`) and add yourself under **Test users**.

You should see the app's page, status **Testing**. No client secret is needed; if the Console
shows you one, don't store it anywhere.

### 4. Set the secrets

Run each command; wrangler asks you to paste the value. You should see `Success` each time.
Values you don't have yet get placeholders now (they must still look right: `fdrl_pending`,
`pending`, the all-zero UUID); step 8 replaces them.

```sh
npx wrangler secret put BETTER_AUTH_SECRET                # any long random string (32+ chars)
npx wrangler secret put ADMIN_TOKEN                       # any long random string; guards /admin/*
npx wrangler secret put CLAUDE_CLIENT_ID                  # clid_... from step 3
npx wrangler secret put CLAUDE_ORGANIZATION_ID            # placeholder: 00000000-0000-0000-0000-000000000000
npx wrangler secret put CLAUDE_CLIENT_ASSERTION_AUDIENCE  # placeholder: pending
npx wrangler secret put CLAUDE_FEDERATION_RULE_ID         # placeholder: fdrl_pending
npx wrangler secret put CLAUDE_FEDERATION_AUDIENCE        # placeholder: pending
```

If the Worker does not exist yet, wrangler offers to create it; say yes.

### 5. Deploy, create the tables and the signing key

```sh
pnpm run deploy
curl -X POST https://<your-host>/admin/migrate -H "Authorization: Bearer <ADMIN_TOKEN>"
curl -X POST https://<your-host>/admin/setup   -H "Authorization: Bearer <ADMIN_TOKEN>"
```

You should see your URL from the deploy, `{"ok":true,...}` from migrate, and JSON with
`issuer`, `jwksUri` and `activeFrom` from setup. Both calls are safe to repeat. If setup
answers `BAD_BETTER_AUTH_URL`, step 2 was missed: set the https URL, deploy, repeat.
Open the `jwksUri` in a browser: you should see a `keys` array with one key.

### 6. Connect workload: issuer, service account, federation rule

In the Console's workload identity page (https://platform.claude.com/keys/workload-identity),
run **Connect workload**:

1. **Issuer URL:** the `issuer` from step 5 (`https://<your-host>/api/auth/claude-billing`).
2. **JWKS source:** **Explicit URL**, the `jwksUri` from step 5.
3. **Service account:** a new one (it lands in the **Default** workspace).
4. **Federation rule:** subject `better-auth-claude-billing`, an audience you choose (for
   example `https://api.anthropic.com`), scope `workspace:developer`.

You should see the rule id (`fdrl_...`) and the service account id (`svac_...`). Note both,
and the audience you typed.

### 7. Finish the OAuth app

Back on the OAuth app's page:

1. **Client authentication** tab: identity provider = the issuer from step 6, subject pattern
   `better-auth-claude-billing`, **Save**. The tab now shows **Expected audience**: note it.
2. Same tab, **Operator service account**: choose the service account from step 6, **Save**.
3. **API authentication**: set the **workspace for connection tokens** to the **Default**
   workspace, **Save**. Without it, linking fails at the very end with
   `no workspace is set for the tokens of this app's connections`.

Also note your organization UUID (Console settings).

### 8. Replace the placeholders

```sh
npx wrangler secret put CLAUDE_ORGANIZATION_ID            # your organization UUID
npx wrangler secret put CLAUDE_CLIENT_ASSERTION_AUDIENCE  # Expected audience from step 7
npx wrangler secret put CLAUDE_FEDERATION_RULE_ID         # fdrl_... from step 6
npx wrangler secret put CLAUDE_FEDERATION_AUDIENCE        # the rule's audience from step 6
npx wrangler secret put CLAUDE_SERVICE_ACCOUNT_ID         # optional: svac_... from step 6
```

You should see `Success` each time. Each secret change goes live at once; no redeploy.

If something fails later, the error on the page and the Worker's logs
(`npx wrangler tail`, lines starting `claudeBilling:`) carry Anthropic's own reason.

### 7. Wait 15 minutes

Anthropic requires a new signing key to be published at least 15 minutes before first use,
so the key is not usable until then. Linking fails until it is. After 15 minutes, open your
URL and run through the demo: Start demo, link, send a message, unlink.

## Known limits

- Organizations on a subscription-only plan cannot link; the page says so. Only
  API-billed (Claude Platform) organizations work.
- The linked billing feature is in Anthropic's beta, so details may change.
- The guest cleanup runs from a Cron Trigger every 5 minutes and removes guests older than
  30 minutes, so a guest can live a few minutes longer than 30.
- Each sweep handles at most 25 guests, to stay inside D1's per-invocation query limit.
  The demo assumes the Workers Paid plan (1,000 D1 queries per invocation). On the Free
  plan (50) a run gets through only a handful of guests and the rest wait for the next
  run; nothing is lost, but cleanup lags under load.
- At most 5 guests per IP per hour. There is no CAPTCHA.
- Until the OAuth app is published, only its Test users can link. Publishing needs a DNS TXT
  record on your homepage's domain, which `*.workers.dev` cannot take: use your own domain
  (a `routes` entry with `custom_domain: true` in `wrangler.jsonc`).
- Operator mode only (no token mode).
