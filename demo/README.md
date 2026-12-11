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

### 3. Create the OAuth app and the service account

In the Anthropic Console, create these two now. The federation issuer and rule come later,
in step 6, because the issuer's JWKS URL only serves a key once `/admin/setup` has made one.

1. **OAuth app.** Redirect URI: `https://<your-host>/api/auth/claude-billing/callback`
   (it must match exactly). Note its client id (`clid_...`) and its **Expected audience**.
2. **Service account** in your default workspace. Note its id (`svac_...`) and the workspace
   id (`wrkspc_...`) if you want to set them.

Also note your organization UUID.

You should see, in your notes: a client id starting `clid_`, the OAuth app's expected
audience (a URL), your organization UUID, and a service account id starting `svac_`.

### 4. Set the secrets

Run each command; wrangler asks you to paste the value. You should see `Success` each time.
The federation rule does not exist yet, so its two secrets get placeholders now
(`fdrl_pending` and `pending`); step 6 replaces them.

```sh
npx wrangler secret put BETTER_AUTH_SECRET             # any long random string (32+ chars)
npx wrangler secret put ADMIN_TOKEN                    # any long random string; guards /admin/*
npx wrangler secret put CLAUDE_CLIENT_ID               # clid_...
npx wrangler secret put CLAUDE_ORGANIZATION_ID         # your organization UUID
npx wrangler secret put CLAUDE_CLIENT_ASSERTION_AUDIENCE  # the OAuth app's Expected audience
npx wrangler secret put CLAUDE_FEDERATION_RULE_ID      # placeholder for now: fdrl_pending
npx wrangler secret put CLAUDE_FEDERATION_AUDIENCE     # placeholder for now: pending
npx wrangler secret put CLAUDE_SERVICE_ACCOUNT_ID      # optional: svac_...
npx wrangler secret put CLAUDE_WORKSPACE_ID            # optional: wrkspc_...
```

If the Worker does not exist yet, wrangler offers to create it; say yes.

### 5. Deploy

```sh
pnpm run deploy
```

You should see the Worker's `workers.dev` URL. It must equal `BETTER_AUTH_URL`.

### 6. Create the tables and the signing key, then register it

Do these in this order.

1. Create the tables and the signing key, using your `ADMIN_TOKEN`:

   ```sh
   curl -X POST https://<your-host>/admin/migrate -H "Authorization: Bearer <ADMIN_TOKEN>"
   curl -X POST https://<your-host>/admin/setup   -H "Authorization: Bearer <ADMIN_TOKEN>"
   ```

   You should see `{"ok":true,...}` from the first, and JSON containing `jwksUrl` from the
   second. Both calls are safe to repeat. If setup answers `BAD_BETTER_AUTH_URL`, step 2
   was missed: set the https URL, deploy again, and repeat.

2. Open the `jwksUrl` in a browser. You should see a JSON object with a `keys` array
   holding one key.

3. In the Console, create a **federation issuer** of type `explicit_url` with that
   `jwksUrl` (it is `https://<your-host>/api/auth/claude-billing/jwks`).

4. In the Console, create a **federation rule** for the service account, on that issuer,
   scope `workspace:developer`. Note its id (`fdrl_...`) and its audience.

5. Replace the two placeholders:

   ```sh
   npx wrangler secret put CLAUDE_FEDERATION_RULE_ID    # the rule's fdrl_...
   npx wrangler secret put CLAUDE_FEDERATION_AUDIENCE   # the rule's audience
   ```

   You should see `Success` each time. Each secret change redeploys the Worker; nothing
   else needs repeating.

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
- Operator mode only (no token mode).
