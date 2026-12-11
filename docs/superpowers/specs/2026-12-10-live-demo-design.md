# Live demo on Cloudflare: design

Date: 2026-12-10. Status: approved by the founder ("A with B's intro, go").

## Intent

A public, pretty, developer-first demo that proves `better-auth-claude-billing`
works against the real Anthropic Claude Platform. A developer lands on it,
clicks one button to become a guest (no signup), links their own Claude
Platform organization through Anthropic's real OAuth page, asks Claude for
something fun, and sees two things side by side: the exact request that went
to Anthropic (billing headers highlighted, with the code that produced it)
and a receipt showing their organization paid, not the demo.

It is also the founder's own end-to-end test of the package against real
Anthropic, and the source of screenshots for the developer docs.

## Goals

- Real Anthropic OAuth (PAR + PKCE at auth.claude.com) and real billed
  `/v1/messages` calls, through the published package's public API only.
- Zero signup: a "Start demo" button creates a throwaway guest.
- Everything a visitor creates is gone about 30 minutes after they start, including their
  link at Anthropic.
- Looks polished. The founder asked for it to be pretty.

## Non-goals

- Token mode (operator mode only; see Decisions).
- Accounts that persist, organizations mode, a custom domain on day one.
- Serving the developer docs (separate work, after the first real run).

## Anti-goals (failure even if it "works")

- The inspector ever shows the operator's bearer token, a client
  assertion, or any secret.
- Any request is billed to the demo's own organization.
- Visitor data or a visitor's Anthropic link survives past the guest's 30 minutes (a failed unlink keeps only the link row, for retry).
- A visitor can make the demo act for another visitor (choose a profile,
  read another guest's state).

## Approaches considered

Hosting:
- A. Static simulation on GitHub Pages with the fake Anthropic in the
  browser: safe, but proves nothing real.
- B. Real demo on Cloudflare Workers. **Chosen by the founder**, with
  simulated login and a 30-minute sweep.
- C. Both in stages. Superseded by B.

Look (mockups shown in the visual companion):
- A. Split inspector: friendly app left, live request inspector right.
- B. Guided story: step cards, landing-page feel.
- C. Fake terminal.
- **Chosen: A, with B's headline and step cards as the intro.**

## Decisions (founder's)

- Cloudflare Workers hosting; simulated login; real Anthropic OAuth; a
  sweep that deletes everything about 30 minutes after it is made (the
  cron runs every 5 minutes; per-guest 30-minute age rule).
- Developer-first audience.
- Layout A with B's intro.

## Decisions (mine, stated to the founder, open to override)

1. The sweep unlinks every linked customer at Anthropic before deleting
   rows. Deleting rows alone leaves the visitor's org linked to the demo's
   OAuth app and blocks their next link (`invalid_grant`).
2. The sweep never deletes the plugin's signing keys (`claudeBillingKey`).
   Deleting them would make every link wait 15 minutes and leave Anthropic
   with a stale JWKS.
3. Operator mode only.
4. Abuse limits: 10 messages per guest, prompt capped at 500 characters,
   `max_tokens` 300, a small model fixed server-side (latest Haiku). Plus
   Better Auth's own rate limiting.
5. `workers.dev` subdomain first.

## The design

**Where it lives.** `demo/` folder in the package repo, its own
`package.json` and `wrangler.jsonc`, depending on the package through the
workspace (`workspace:*`) so it uses the built `dist`, exactly what npm
users get. Not published with the package (`files` already excludes it).

**Runtime.** One Cloudflare Worker (Hono for routing), D1 for Better Auth's
database (passed as `database: env.DB`, auto-detected), Workers Static
Assets for the page, a Cron Trigger `*/5 * * * *` for the sweep (each run
removes guests older than 30 minutes, a batch of at most 25; see the final
review's I-4 ruling).
Migrations run programmatically (`getMigrations`) behind an admin token.

**Auth.** Better Auth with `anonymous()` (guest users, generated email)
and `claudeBilling()` in user mode, operator mode, `profileName` set to
"Demo guest" so no generated email reaches Anthropic. Identity:
built-in issuer, registered at Anthropic with `explicit_url` pointing at
`https://<host>/api/auth/claude-billing/jwks`. Secrets via
`wrangler secret`: `BETTER_AUTH_SECRET`, Claude client/service account/
federation IDs, `ADMIN_TOKEN`.

**Routes.**
- `/api/auth/*`: Better Auth.
- `POST /demo/message`: session required; body `{ prompt }` (≤ 500 chars).
  Uses `createBilledAnthropic(auth, { headers })` with a capturing `fetch`
  (no retries) to record the outgoing request. Returns the reply, usage, and
  an inspector payload: method, URL, request headers with `authorization`
  and `x-api-key` removed entirely and the profile id partly masked, and
  the request body. Counts against the guest's 10-message cap (D1 table
  `demo_usage`).
- `GET /demo/state`: session status, link status, messages left, seconds
  until next sweep.
- `POST /admin/setup` and `POST /admin/migrate`: require `ADMIN_TOKEN`;
  setup prints the issuer URL, JWKS URL and key activation time.

**Sweep (scheduled handler).** For every `claudeBillingLink` row with a
profile id: call a new server-only plugin endpoint
`claudeBillingUnlinkCustomer({ body: { referenceId } })` (added to the
package; same revoke/unlink logic as `/unlink`, never exposed over HTTP).
Then delete all rows from Better Auth's `session`, `account`,
`verification`, `user`, plus `claudeBillingLink` and `demo_usage`. Keep
`claudeBillingKey`. A failed unlink is logged and retried next sweep; its
rows are kept until the unlink succeeds, so a link is never orphaned.
Anthropic-side user profiles remain in the demo's org (no delete API
used); they hold only the name "Demo guest" and the guest's random id.

**Page.** Warm, friendly palette (cream and terracotta, dark inspector).
- Intro (from B): headline "Let your users pay for their own Claude.",
  one-line subhead, four step cards that tick as the visitor progresses:
  Be a guest · Link Claude · Ask Claude · Get your receipt. A "resets in
  mm:ss" pill.
- Main (from A): left pane is the app (Start demo, Link Claude, a chat box
  with fun prompt chips such as "Haiku about my stack", "Roast my README",
  "Name my startup"); right pane is the inspector (the request, billing
  headers highlighted, a "Your code" tab with the 3 lines that produced it)
  ending in a receipt card: billed to your org, tokens in/out, demo paid
  $0.00.
- Mobile: panes stack. Friendly states for "demo just reset", "not
  billable" (subscription-only org), and "out of messages".

**Local development.** `DEMO_FAKE=1` points the plugin at the fake
Anthropic (reused from the package tests) so the whole demo runs with
`wrangler dev` and in tests without real credentials.

**Tests.** Message route (billing via the fake, inspector never contains
`authorization`, cap enforced, prompt length), state route, sweep (unlinks
first, keeps keys, keeps rows when unlink fails), and the new server-only
unlink endpoint in the package's own suite.

## Setup the founder does (documented in the demo README)

In the Claude Console: an OAuth app with redirect URI
`https://<host>/api/auth/claude-billing/callback`; a service account in the
default workspace; then, after `/admin/setup` has created the signing key,
a federation issuer with `explicit_url` = the JWKS URL it prints, and a
federation rule with scope `workspace:developer`. In Cloudflare: create
the D1 database, set secrets, deploy. Deploying needs the founder's
Cloudflare account, so it happens only when they say so.

## Settled after the builder check (my calls)

- **Receipt content.** The package exposes no org name, so the receipt says
  "Billed to: the Claude organization you linked", shows the masked profile
  id that was sent, tokens in/out from the response `usage`, and "Demo
  paid: $0.00". The inspector's highlighted headers are the evidence; no
  price is computed.
- **Sweep is per guest, not a global wipe.** Each run deletes guests whose
  user row is older than 30 minutes (and everything that belongs to them),
  so the sweep never lands mid-OAuth or mid-chat for a fresh guest. The
  "resets in mm:ss" pill counts down the visitor's own 30 minutes. Orphan
  `verification` rows older than 30 minutes are deleted too, and Better
  Auth's `rateLimit` rows (raw IP keys) older than an hour.
- **Failed unlink.** The guest's user, sessions, accounts and `demo_usage`
  are deleted anyway (no visitor keeps access). Only the `claudeBillingLink`
  row is kept so the next sweep retries the unlink; failures are logged
  with the row's age, and the page's admin setup output reports a count of
  pending unlinks.
- **Guest creation limit.** At most 5 guests per IP per hour (D1 table
  `demo_guest_ip`, hashed IP, swept hourly) on top of Better Auth's rate
  limit. No Turnstile on day one; it can be added later.
- **"Not billable" state.** Shown for package errors `NOT_BILLABLE` and
  `BILLING_NOT_AUTHORIZED`; `SPEND_LIMIT_REACHED` gets its own friendly
  message; anything else shows the error code plainly.
- **Setup details.** `demo/` joins the pnpm workspace (`packages:` entry in
  `pnpm-workspace.yaml`), and the demo's test script builds the package
  first. For local dev and tests the fake Anthropic runs as a separate Node
  process and the plugin points at it with `authHost`/`apiHost`.

## Open to the builder

Exact palette values and typography; Hono vs plain fetch handler details;
how the inspector is laid out inside its pane; test harness choice for the
Worker (Node with the fake is acceptable).

## Unknowns to confirm on the first real run

- Whether one Claude Platform org can link to an OAuth app it owns
  (founder testing with their own org).
- Visitors on subscription-only orgs cannot link; the page must say so
  kindly.
