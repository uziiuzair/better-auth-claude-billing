# Better Auth plugin for Claude Platform linked billing

Date: 2026-12-10
Status: draft, awaiting approval

## Intent

Anthropic's Claude Platform has a beta feature called **linked billing**
(announced 2026-11-17). A platform lets its customers link their own Claude
Platform organization, then bills those customers' Claude API usage to them.
No API key changes hands.

The flow is heavy: OAuth 2 with PAR and PKCE, client authentication by signed
JWT through Workload Identity Federation (no client secret), per-customer
user profiles, special headers and body fields on every billed request,
rotating refresh tokens with strict rules, and no webhooks.

This project is an **open-source Better Auth plugin** that does all of that,
so any Better Auth app can offer "Link your Claude account" and bill Claude
usage to the linked customer with a few lines of config. The founder will
also use it in their own products, but the package is built for the Better
Auth ecosystem in general, not for any one product.

Package name (working): `better-auth-claude-billing`. Plugin id:
`claudeBilling`. Repo: `~/ooozzy/Experiments/better-auth-claude-billing`.

## Sources

Authoritative, all on platform.claude.com/docs/en/manage-claude/:

- `oauth-apps/linked-billing` (overview), `.../set-up-your-app`,
  `.../link-and-bill-a-customer`, `.../manage-customers`,
  `.../credential-for-each-customer`, `.../errors`
- `oauth-apps/endpoints-and-parameters` (main reference)
- `workload-identity-federation`, `wif-reference`
- `user-profiles`, `usage-cost-analytics-api`

The builder must re-read these before implementing each part. The feature is
beta and may change; where this document and the docs disagree, the docs win
and the disagreement should be noted in the PR.

## Goals

1. A server plugin (`claudeBilling()`) and client plugin
   (`claudeBillingClient()`) following Better Auth plugin conventions.
2. **Link flow**: start link, Anthropic-hosted approval, callback, connection
   stored. Works for a user or an organization as the billed "customer".
3. **Operator mode (default)**: server code gets everything needed to make a
   request billed to the current customer, with the user profile resolved
   from the session, never from request input.
4. **Token mode (opt-in)**: plugin stores each customer's refresh token,
   rotates it safely, and serves short-lived customer access tokens to code
   that must run outside the server (clients, sandboxes, other runtimes).
5. **Built-in identity**: the plugin acts as its own OIDC issuer for the
   client assertions Anthropic requires, so a typical app needs no external
   identity provider. A callback lets apps bring their own assertion instead.
6. Status, unlink, and detection of unlinks (no webhooks exist).
7. Works with every Better Auth database adapter (SQL via Kysely, Drizzle,
   Prisma, MongoDB, memory) and on Node, Bun, and Cloudflare Workers.
8. Well tested against a fake Anthropic server; documented in a README good
   enough for someone who has never read Anthropic's docs.

## Non-goals (v1)

- UI components or a styled link button. Client methods only.
- Usage and cost dashboards (Usage and Cost Analytics API). May come later.
- Billing Message Batches, Managed Agents, or code execution. Anthropic does
  not support these for linked billing.
- Setting up the Anthropic side (creating the OAuth app, service account,
  federation issuer and rules). README documents the steps; the plugin does
  not call the Admin API.
- Spend caps. Those are set by the customer in Anthropic's Console.
- Emulating webhooks.

## Anti-goals (a failure even if it works)

- Operator service-account credentials ever leaving the server.
- A billed request whose user profile came from client input. Anthropic bills
  whichever linked profile you name, with no error, so a spoofable profile ID
  is a billing-fraud bug.
- A refresh token sent twice outside Anthropic's 30-second grace window,
  which silently revokes the customer's link. Any retry logic that could do
  this is a bug.
- Tokens, assertions, or code verifiers in logs or error messages.
- Refresh tokens stored in plaintext.
- Silently billing the platform when the customer cannot be billed. (Anthropic
  refuses rather than falling back; the plugin must not add a fallback.)

## Constraints from Anthropic (summary)

Hosts: auth host `https://auth.claude.com`, API host
`https://api.anthropic.com`.

- **PAR**: `POST /v1/oauth/par` on the auth host, returns `request_uri`
  (10 min, single use). Params: `response_type=code`, `redirect_uri` (exact
  match to a registered URI), `scope` (`billing:attribution`, plus
  `offline_access` in token mode), `state`, `code_challenge` (S256),
  `code_challenge_method=S256`, `connection_type=organization_shared`,
  `connection_auth_target=platform`, `user_profile_id`.
- **Authorize**: `GET /oauth/authorize?client_id=…&request_uri=…`.
- **Callback**: `code`, `state`, `iss` (must equal
  `https://identity.anthropic.com/users`), or `error`, `error_description`.
- **Token**: `POST /v1/oauth/token` on the auth host. Code exchange returns
  `access_token`, `expires_in` (≤3600), `connection_id` (`ocon_…`), and
  `refresh_token` + `refresh_token_expires_in` if `offline_access`. Returned
  `scope` is always `workspace:inference`. Refresh: no `scope` param.
- **Revoke**: `POST /v1/oauth/revoke` on the auth host with exactly one of
  `connection_id`, `user_profile_id`, `token`. Returns
  `revoked_connection_ids`. Idempotent.
- **Client auth on every auth-host POST**: `client_id` (`clid_…`),
  `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`,
  `client_assertion` = JWT with `iss`, `sub`, `aud` (the app's Expected
  audience, single value), `iat`, `exp` (≤1 h), `jti` (single-use), header
  `kid`. Asymmetric algorithms only.
- **User profiles** (API host): `POST /v1/user_profiles` with `name` and
  `external_user_details.reference_id`; each call creates a new profile, so
  create once per customer and store the `uprof_…` id. Status:
  `GET /v1/user_profiles/{id}?oauth_app_id=…` (beta header
  `user-profiles-search-2026-08-30`). Unlink:
  `POST /v1/user_profiles/{id}/unlink` with `oauth_app_id`.
- **Operator token**: the operator service account (`svac_…`) gets a bearer
  token from `POST https://api.anthropic.com/v1/oauth/token` with
  `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion` (JWT
  from our issuer, audience = the federation rule's audience),
  `federation_rule_id`, `organization_id`, optional `service_account_id`,
  `workspace_id`. Token prefix `sk-ant-oat01-`, lifetime ≤ rule setting.
- **Billed request, operator mode**: operator bearer token, headers
  `anthropic-version`, `anthropic-beta: user-profiles-billing-2026-10-01`,
  `anthropic-user-profile-id: uprof_…`; body
  `billing_policy: { type: "billing_policy", bill_to: "user_profile" }`.
- **Billed request, token mode**: `Authorization: Bearer <customer access
  token>` only. No profile header, no `billing_policy`, no `x-api-key`.
  Accepted only on `/v1/messages`, `/v1/messages/count_tokens`,
  `/v1/chat/completions`, Models endpoints.
- **Refresh rules**: refresh tokens rotate; each works once, with one repeat
  allowed within 30 s. Disable automatic retries. One refresh per customer at
  a time across all instances. Persist the new refresh token before using the
  new access token. Outcome table (from `credential-for-each-customer`):
  unreachable = retry later; 429 and 503-with-retry-after = wait and resend;
  other 4xx except `invalid_grant` = config error, do not resend as-is; other
  5xx or drop after send = resend once immediately; read timeout with no
  answer = do not resend, mark needs relink; `invalid_grant` = stop,
  connection is dead (unless org suspension; keep token, mark suspended).
  Refresh token max life 1 year from code exchange, not extended.
- **Unlink signals**: `403 user_profile_billing_not_authorized` (operator
  mode), `401 authentication_error` (token mode). New connections can return
  the 403 for ~10 s after linking. Other billing errors:
  `user_profile_not_billable`, `linked_organization_spend_limit_reached`.
- **WIF issuer**: any OIDC issuer. JWKS registered as `discovery`,
  `explicit_url` (https, port 443, public DNS) or `inline` (pasted keys, no
  fetch; works for localhost). New signing keys must be published ≥15 min
  before first use; old keys kept until their tokens expire.
- Customer orgs must pay Anthropic directly (prepaid or invoiced).
  Subscription-only and cloud-marketplace orgs cannot link; promotional
  credits do not apply. Customer's ZDR/BAA/CMEK/IP allowlist do not apply.
  README must state these.

## Approaches considered

**A. Operator mode only.** Link flow plus server-side billed requests. Simple,
no refresh state. Cannot serve apps that run Claude outside their server.

**B. Token mode only.** Covers clients and sandboxes, but forces the hardest
part of the spec (rotation, locking) on every app, and still needs the
operator account for linking.

**C. Both, layered (chosen).** Operator mode is the default core. Token mode
is opt-in (`tokenMode: true`) and adds refresh storage, locked rotation, and
an access-token endpoint. One link flow serves both. Chosen because operator
mode makes the package useful to most apps on day one, and token mode makes
it complete against Anthropic's spec. The two are separable so token mode can
ship as a second milestone inside v1.

## Design

### Configuration

```ts
import { claudeBilling } from "better-auth-claude-billing";

claudeBilling({
  clientId: "clid_…",                 // OAuth app client id
  organizationId: "…",                // platform's Anthropic org UUID
  federationRuleId: "fdrl_…",         // operator service account's rule
  serviceAccountId: "svac_…",         // optional
  workspaceId: "wrkspc_…",            // optional/required per rule
  clientAssertionAudience: "…",       // app's "Expected audience"
  federationAudience: "…",            // federation rule's audience

  customer: "user" | "organization",  // default "user"
  authorizeCustomer?: async ({ user, session, referenceId, action }) => boolean,
    // required when customer = "organization"; e.g. only owners/admins
  profileName?: (ctx) => string,      // name sent to POST /v1/user_profiles

  tokenMode?: boolean,                // default false; adds offline_access

  identity?:                          // default: built-in issuer
    | { type: "builtin"; subject?: string; keyAlgorithm?: "ES256" | "RS256" }
    | { type: "custom"; getAssertion: (p: { audience: string }) => Promise<string> },

  redirectPath?: string,              // default "/claude-billing/callback"
  hooks?: {
    onLinked?, onUnlinked?, onRefreshFailed?, onBillingError?
  },
  fetch?: typeof fetch,               // for tests and custom transports
  authHost?: string, apiHost?: string // overridable for tests only
})
```

All Anthropic identifiers validated at startup (prefixes) with clear errors.

### Data model

Plugin schema (Better Auth `schema` field, so the CLI generates migrations):

**`claudeBillingLink`** (one row per customer)

| field | notes |
|---|---|
| id | |
| referenceId | user id or organization id; unique |
| referenceType | `user` or `organization` |
| userProfileId | `uprof_…`; unique |
| connectionId | `ocon_…`, nullable |
| status | `not_linked`, `linked`, `unlinked`, `needs_relink`, `suspended` |
| linkedByUserId | who approved, nullable |
| linkedAt, unlinkedAt | dates, nullable |
| unlinkReason | `revoked_by_admin`, `revoked_by_app_owner`, `billing_not_authorized`, `refresh_invalid_grant`, … |
| refreshToken | encrypted, token mode only |
| refreshTokenExpiresAt | |
| accessToken | encrypted cache, token mode only |
| accessTokenExpiresAt | |
| refreshLockUntil | date, default epoch 0; the lock |
| createdAt, updatedAt | |

**`claudeBillingKey`** (built-in issuer signing keys)

| field | notes |
|---|---|
| id | used as `kid` |
| publicKey | JWK JSON |
| privateKey | encrypted JWK JSON |
| alg | |
| publishedAt | when it appeared in JWKS |
| activeFrom | publishedAt + 15 min; first allowed signing time |
| retiredAt | stop signing; keep in JWKS until retiredAt + 2 h |

Pending link state (state, PKCE verifier, referenceId, callback URLs) goes in
Better Auth's existing verification table via the internal adapter, with a
10-minute expiry and single use.

Encryption uses Better Auth's secret with its built-in symmetric helpers.

### Built-in identity (OIDC issuer)

My call, changed from the earlier conversation: the plugin runs its **own**
issuer with its own keys, instead of reusing Better Auth's `jwt` plugin.
Reasons: the `jwt` plugin signs user session tokens with the same keys and
signs with a new key immediately on rotation, which breaks Anthropic's
15-minute pre-publish rule; a separate issuer also means a user's session JWT
can never be exchanged at Anthropic.

- Issuer URL: `${baseURL}${basePath}/claude-billing` (e.g.
  `https://app.example.com/api/auth/claude-billing`).
- Public endpoints: `GET /claude-billing/.well-known/openid-configuration`
  (`issuer`, `jwks_uri`) and `GET /claude-billing/jwks`.
- Two kinds of assertion, both signed here, each with a fresh `jti`, 5-minute
  lifetime, `sub` from config (default `better-auth-claude-billing`):
  client assertion (aud = `clientAssertionAudience`) and federation assertion
  (aud = `federationAudience`).
- Key lifecycle: on first use, if no key exists, create one; it is published
  immediately but only usable after `activeFrom`. **First-run problem**: on a
  brand-new install there is no usable key for 15 minutes, and if the issuer
  is registered as `inline` the key must be pasted into Anthropic first. The
  README setup flow handles this: a CLI-style server call
  (`auth.api.claudeBillingSetup()`) creates the key and prints the issuer URL
  and JWKS to register; the app links customers after registration.
- Rotation: `auth.api.claudeBillingRotateKey()` publishes a new key that
  becomes active after 15 minutes, then retires the old one. Not automatic in
  v1 (a server-only API call apps can schedule). Inline-registered issuers
  must re-paste the JWKS; README covers it.
- Custom identity: `identity.getAssertion({ audience })` is called instead,
  for GitHub Actions, GCP, AWS, Kubernetes, etc. The built-in endpoints are
  then not mounted.

### Operator token

- Minted on demand with the federation assertion, cached in memory until
  `expires_at − 120 s`. Single in-flight mint per process (promise dedupe).
- Never exposed by any HTTP endpoint.
- If `@anthropic-ai/sdk` supports a token-provider callback for WIF, the
  builder may use it; otherwise the plugin mints and passes the token.

### Endpoints

All under `/claude-billing`. Session required unless noted. Customer
resolution: `customer: "user"` uses `session.user.id`;
`customer: "organization"` uses `referenceId` from the body or the active
organization, then `authorizeCustomer` must return true.

| method, path | does |
|---|---|
| POST `/link` | body `{ callbackURL, errorCallbackURL?, referenceId? }`. Ensures a user profile exists (creates once, stores row), builds PKCE + state, calls PAR, returns `{ url }` to redirect to. Rejects if already linked. |
| GET `/callback` | public. Validates state (single use), `iss`, handles `error`. Exchanges code; stores `connectionId`, status `linked`, tokens if token mode. Fires `onLinked`. Redirects to `callbackURL` or `errorCallbackURL?error=…`. |
| GET `/status` | `{ status, linkedAt, … }` from DB. `?refresh=true` calls `GET /v1/user_profiles/{id}` and reconciles from `connection_status.type` (`connected`, `disconnected` with `last_revoked_reason`, `not_connected`). This never involves the Messages 403, so the post-link grace window does not apply here; Anthropic's status is trusted as-is. |
| POST `/unlink` | Revokes by `connection_id` (or profile unlink), sets `unlinked`, clears tokens. Idempotent. Fires `onUnlinked`. |
| POST `/access-token` | token mode only. Returns `{ accessToken, expiresAt }` for the session's customer. |
| GET `/.well-known/openid-configuration`, GET `/jwks` | public, built-in identity only. |

Callback validation must reject an open redirect: `callbackURL` must pass
Better Auth's trusted-origins check.

### Server API for billed requests

- `auth.api.getClaudeBillingContext({ headers, referenceId? })` returns, for
  the session's customer: `{ userProfileId, operatorToken, headers, billingPolicy }`
  ready to spread into a raw fetch or SDK call. Throws a typed error if not
  linked.
- `createBilledAnthropic(auth, { headers, referenceId? })` (subpath export
  `better-auth-claude-billing/anthropic`, optional peer `@anthropic-ai/sdk`)
  returns an `Anthropic` client whose requests carry the operator token,
  beta header, profile header, and `billing_policy`. In token mode with
  `{ as: "customer" }` it uses the customer access token instead.
- Server-to-server variant for background jobs with no session (my call on
  the shape): both helpers accept either `{ headers }` (customer resolved
  from the session) or `{ referenceId }` (named by trusted server code), never
  both. The `{ referenceId }` form backs a `createAuthEndpoint.serverOnly`
  endpoint, so it is callable as `auth.api.*` but never mounted over HTTP.
  Example: `createBilledAnthropic(auth, { referenceId: job.orgId })`. Same
  return type as the session form. This is the one place the caller names
  the customer; README warns that it must come from trusted server state.
- `handleClaudeBillingError(auth, error, referenceId)`: recognizes
  `user_profile_billing_not_authorized` (ignored for the first 15 s after
  `linkedAt`, per Anthropic's ~10 s propagation), `401` with customer token,
  `user_profile_not_billable`, spend-limit errors; updates status and fires
  hooks. The Anthropic client wrapper calls this automatically.

### Token mode: refresh

`getAccessToken(referenceId)`:

1. Return cached access token if more than 120 s left.
2. Acquire lock: `updateMany` on the link row where `id = ?` AND
   `refreshLockUntil < now`, setting `refreshLockUntil = now + 30 s`.
   `refreshLockUntil` is non-null with default epoch 0, so the condition
   needs no `OR` and stays within every adapter's simple where support (my
   call). Count 1 = lock held. Count 0 = poll the row (short backoff, up to
   ~10 s) for a fresh access token written by the holder; on timeout throw a
   retryable error, never refresh without the lock.
3. Under the lock, re-read the row (another holder may have refreshed).
4. Call the token endpoint once, with HTTP retries off. Apply Anthropic's
   outcome table exactly. On success, write new refresh token, access token,
   expiries, and clear the lock in one update, then return.
5. On `invalid_grant`: status `needs_relink` (or `suspended` if the error
   says org suspension), clear tokens, fire `onRefreshFailed`.
6. Process-level breaker (my call on mechanics): one module-level state per
   plugin instance, global across customers. After a "might have worked"
   outcome (5xx or drop after send), the lock holder resends once
   immediately, inside Anthropic's 30 s grace, then:
   - while that resend is unresolved, other customers' refreshes wait on a
     shared promise (cached access tokens with time left are still served);
   - the breaker clears when any refresh succeeds or gets a 4xx;
   - hard cap: it auto-clears after 60 s so one bad customer cannot stall
     everyone; waiters then get a retryable error rather than refreshing.
   Cross-instance pausing is out of scope for v1; README notes it.

Adapter support: no runtime probe. CI runs the lock tests against the
memory adapter and SQLite via Kysely (and Drizzle/Prisma if cheap). The
lock relies only on `updateMany` returning an affected-row count with an
`AND` of `eq` and `lt`; if the builder finds an adapter that cannot, token
mode throws at startup for that adapter with a clear message, and README
lists it. No version-column fallback in v1.

### Client plugin

`claudeBillingClient()` adds `authClient.claudeBilling.link({ callbackURL })`
(redirects), `.status()`, `.unlink()`, and `.accessToken()` when token mode
is on. Types inferred from the server plugin.

### Errors

Plugin `$ERROR_CODES`: `NOT_LINKED`, `ALREADY_LINKED`, `CUSTOMER_NOT_AUTHORIZED`,
`LINK_STATE_INVALID`, `LINK_DENIED`, `ANTHROPIC_CONFIG_ERROR`,
`ANTHROPIC_UNAVAILABLE`, `BILLING_NOT_AUTHORIZED`, `NOT_BILLABLE`,
`SPEND_LIMIT_REACHED`, `NEEDS_RELINK`, `TOKEN_MODE_DISABLED`.
`ANTHROPIC_UNAVAILABLE` (HTTP 503) is the retryable one: Anthropic
unreachable, a 5xx, a 429, or an unconfirmed token refresh; `ANTHROPIC_CONFIG_ERROR`
(500) is for 4xx answers that mean misconfiguration. Anthropic's raw error
bodies are kept in `cause`, with tokens stripped.

## Testing

- Vitest. A fake Anthropic server (in-process, via the `fetch` option)
  implementing PAR, authorize redirect, token (code + refresh with rotation,
  30 s grace, revoke-on-replay), revoke, user profiles, operator token
  exchange, and a `/v1/messages` that checks headers and returns the billing
  errors on demand. The fake verifies client assertions against the plugin's
  JWKS, so identity is tested end to end.
- Better Auth test instance with the memory adapter, plus SQLite via Kysely
  for the lock's real `updateMany` semantics.
- Must-have cases: full link round trip; state replay rejected; `iss`
  mismatch rejected; profile created once even on concurrent `/link`; profile
  id never taken from input; concurrent `getAccessToken` performs exactly one
  refresh; every row of the refresh outcome table; unlink idempotent; 403
  grace window after linking; organization customer with `authorizeCustomer`
  false is refused; no secret appears in thrown errors.
- One opt-in live smoke test (env-gated) against the real beta, run by hand.

## Tooling

TypeScript, ESM, pnpm, tsdown (or tsup) build, Vitest, Biome. Peer
dependency `better-auth` `^1.7`; optional peer `@anthropic-ai/sdk`. `jose`
for JWT/JWK. Exports: `.` (server), `./client`, `./anthropic`. MIT license.
An `examples/` folder with one minimal app (Hono or Next.js) is welcome but
not required for v1.

## Left to the builder

- Exact Better Auth plugin APIs (endpoint creation, schema typing, client
  inference), checked against the installed `better-auth` version.
- Internal module layout, naming of internals.
- Polling/backoff values for lock waiters, within the limits above.
- Whether to use the SDK's built-in WIF support for the operator token.
- Example app choice.

## Open items for the founder

- Package name. "Claude" in a third-party package name may raise trademark
  questions; `better-auth-claude-billing` is a placeholder.
- npm scope and GitHub org for publishing.
