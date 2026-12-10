# Claude Linked Billing Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `better-auth-claude-billing`, a Better Auth plugin that links a customer's Claude Platform org and bills their Claude API usage to them (operator mode by default, token mode opt-in).

**Architecture:** One server plugin (`claudeBilling`) owning two tables, a built-in OIDC issuer, a thin typed HTTP layer to Anthropic's auth and API hosts, link/status/unlink endpoints, a server-only billing-context endpoint, and an opt-in token-refresh engine with a DB compare-and-swap lock. A client plugin and an `./anthropic` subpath (SDK wrapper) sit on top. Every Anthropic call goes through an injectable `fetch`, so tests run against an in-process fake Anthropic.

**Tech Stack:** TypeScript (ESM), pnpm, tsdown, Vitest, Biome, `better-auth` ^1.7 (peer), `jose`, `@anthropic-ai/sdk` (optional peer), `better-sqlite3` (dev, lock tests).

**Spec:** `docs/superpowers/specs/2026-12-10-claude-linked-billing-plugin-design.md`. Executors read it first; its "Constraints from Anthropic" section is the source of every wire value below. Re-check the live Anthropic docs listed under its "Sources" before each Anthropic-facing task; if they differ, docs win and the PR notes it.

## Global Constraints

- Hosts: auth `https://auth.claude.com`, API `https://api.anthropic.com` (both overridable via `authHost`/`apiHost` for tests only).
- Plugin id `claudeBilling`; all HTTP paths under `/claude-billing`.
- Callback `iss` must equal `https://identity.anthropic.com/users`.
- Scopes: `billing:attribution`; token mode adds `offline_access`. Never send `scope` on refresh.
- PAR params: `connection_type=organization_shared`, `connection_auth_target=platform`, `code_challenge_method=S256`.
- Assertion type `urn:ietf:params:oauth:client-assertion-type:jwt-bearer`; operator grant `urn:ietf:params:oauth:grant-type:jwt-bearer`.
- Billing headers: `anthropic-beta: user-profiles-billing-2026-10-01`, `anthropic-user-profile-id`; body `billing_policy: { type: "billing_policy", bill_to: "user_profile" }`. Profile status/unlink beta header: `user-profiles-search-2026-08-30`.
- Timings: assertion lifetime 300 s; key `activeFrom = publishedAt + 15 min`; retired key stays in JWKS 2 h; pending link state 10 min, single use; operator/access token cache margin 120 s; lock lease 30 s; lock waiter max 10 s; breaker cap 60 s; post-link 403 grace 15 s.
- ID prefixes validated at startup: `clid_`, `fdrl_`, `svac_` (optional), `wrkspc_` (optional).
- Never log or throw tokens, assertions, code verifiers, or refresh tokens. Refresh/access tokens and private keys stored encrypted with `symmetricEncrypt`/`symmetricDecrypt` from `better-auth/crypto`, key = `ctx.context.secret`.
- No automatic HTTP retries on the refresh call, ever.
- Customer profile id is never read from request input.

## Review Focus

1. **Re-link after unlink**: a customer with an `unlinked` row links again. Expect the same `uprof_` reused (no new `POST /v1/user_profiles`) and status back to `linked`. Test in Task 5.
2. **Callback after state expiry** (> 10 min) or with unknown state: expect redirect to `errorCallbackURL?error=LINK_STATE_INVALID` (or `/` fallback when no state found), never a 500. Test in Task 5.
3. **Anthropic down or returning non-JSON 5xx during `/link`**: expect `ANTHROPIC_CONFIG_ERROR`-style typed 502 with no token/assertion in body, and no half-written row that blocks a retry. Test in Task 5.
4. **Token mode enabled after customers linked without `offline_access`**: `/access-token` returns `NEEDS_RELINK`, not a crash on a null refresh token. Test in Task 8.
5. **`baseURL` with custom `basePath`**: issuer URL and `redirect_uri` derive from `ctx.context.baseURL`, so `/api/v2/auth` works. Test in Task 3 (issuer) and Task 5 (redirect_uri sent to PAR).

---

## File Structure

```
package.json, tsconfig.json, tsdown.config.ts, vitest.config.ts, biome.json, LICENSE, README.md
src/
  index.ts                 server plugin factory claudeBilling(), re-exports types
  options.ts               ClaudeBillingOptions type, resolveOptions() + validation
  schema.ts                plugin schema (claudeBillingLink, claudeBillingKey)
  errors.ts                CLAUDE_BILLING_ERROR_CODES, ClaudeBillingError
  identity/keys.ts         key create/publish/rotate, getSigningKey(), getJwks()
  identity/assertion.ts    signAssertion(ctx, audience) (builtin or custom)
  identity/routes.ts       jwks + openid-configuration endpoints, setup/rotate server-only
  anthropic/http.ts        typed calls to auth + API hosts
  anthropic/operator.ts    getOperatorToken() with cache + dedupe
  store.ts                 link row reads/writes
  customer.ts              resolveCustomer(ctx, input) -> { referenceId, referenceType, userId }
  routes/link.ts           /link, /callback
  routes/manage.ts         /status, /unlink
  billing/context.ts       /context (server-only), handleClaudeBillingError()
  token/refresh.ts         getAccessToken(), lock, breaker
  routes/token.ts          /access-token
  client.ts                claudeBillingClient()
  anthropic-client.ts      createBilledAnthropic() (subpath ./anthropic)
test/
  helpers/instance.ts      makeAuth(opts) -> { auth, signIn(), fake }
  helpers/fake-anthropic.ts  in-process fake implementing every endpoint used
  *.test.ts                one per task area
```

---

### Task 1: Scaffold, options, schema, errors

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsdown.config.ts`, `vitest.config.ts`, `biome.json`, `LICENSE` (MIT), `.gitignore`
- Create: `src/index.ts`, `src/options.ts`, `src/schema.ts`, `src/errors.ts`
- Test: `test/options.test.ts`

**Interfaces:**
- Produces:
  - `type ClaudeBillingOptions` exactly as in spec "Configuration" (`clientId, organizationId, federationRuleId, serviceAccountId?, workspaceId?, clientAssertionAudience, federationAudience, customer?, authorizeCustomer?, profileName?, tokenMode?, identity?, redirectPath?, hooks?, fetch?, authHost?, apiHost?`).
  - `type ResolvedOptions` = options with defaults filled: `customer: "user"`, `tokenMode: false`, `identity: { type: "builtin", subject: "better-auth-claude-billing", keyAlgorithm: "ES256" }`, `redirectPath: "/claude-billing/callback"`, `fetch: globalThis.fetch`, hosts as Global Constraints.
  - `resolveOptions(o: ClaudeBillingOptions): ResolvedOptions` throws `Error` naming the bad field.
  - `claudeBillingSchema` (Better Auth `schema` object) with fields from spec "Data model"; `referenceId` and `userProfileId` unique; `refreshLockUntil` date, required, default `new Date(0)`; `status` string default `"not_linked"`.
  - `CLAUDE_BILLING_ERROR_CODES` with the 11 codes from spec "Errors"; `class ClaudeBillingError extends Error { code; status; cause? }`.
  - `claudeBilling(o)` returns `{ id: "claudeBilling", schema, $ERROR_CODES } satisfies BetterAuthPlugin` (endpoints added by later tasks).
- Package exports: `.` → `src/index.ts`, `./client` → `src/client.ts`, `./anthropic` → `src/anthropic-client.ts`. Peer `better-auth: ^1.7.0`; optional peer `@anthropic-ai/sdk`. Scripts: `build`, `test`, `lint`, `typecheck`.

- [ ] **Step 1: Write failing tests** in `test/options.test.ts`:
  - `rejects clientId without clid_ prefix` → `expect(() => resolveOptions({...valid, clientId: "abc"})).toThrow(/clientId/)`
  - same for `federationRuleId` (`fdrl_`), `serviceAccountId` (`svac_`, only when present), `workspaceId` (`wrkspc_`, only when present)
  - `customer organization requires authorizeCustomer` → throws `/authorizeCustomer/`
  - `fills defaults` → `customer === "user"`, `tokenMode === false`, `identity.type === "builtin"`, `redirectPath === "/claude-billing/callback"`
  - `plugin id` → `claudeBilling(valid).id === "claudeBilling"` and schema has `claudeBillingLink` and `claudeBillingKey`
- [ ] **Step 2: Run** `pnpm vitest run test/options.test.ts` — expect FAIL (modules missing).
- [ ] **Step 3: Implement** the files above.
- [ ] **Step 4: Run** `pnpm vitest run test/options.test.ts && pnpm typecheck && pnpm lint` — expect PASS.
- [ ] **Step 5: Commit** `feat: scaffold plugin, options, schema, errors`

---

### Task 2: Test harness (fake Anthropic + Better Auth instance)

**Files:**
- Create: `test/helpers/fake-anthropic.ts`, `test/helpers/instance.ts`
- Test: `test/harness.test.ts`

**Interfaces:**
- Consumes: `claudeBilling`, `ResolvedOptions` (Task 1).
- Produces:
  - `createFakeAnthropic(): FakeAnthropic` where `FakeAnthropic = { fetch: typeof fetch; state; calls: Array<{ method, url, body, headers }>; setJwksSource(getJwks: () => Promise<JSONWebKeySet>); fail(route: string, response: Response | "network" | "timeout", times?: number); approve(requestUri): string /* returns code */; deny(requestUri); revokeConnection(id); now: () => number; advance(ms) }`.
  - Routes implemented (spec "Constraints from Anthropic"): `POST {auth}/v1/oauth/par`, `GET {auth}/oauth/authorize`, `POST {auth}/v1/oauth/token` (authorization_code + refresh_token with rotation, 30 s replay grace, replay after grace revokes connection and returns `invalid_grant`), `POST {auth}/v1/oauth/revoke`, `POST {api}/v1/oauth/token` (operator jwt-bearer), `POST {api}/v1/user_profiles`, `GET {api}/v1/user_profiles/:id`, `POST {api}/v1/user_profiles/:id/unlink`, `POST {api}/v1/messages` (checks auth + billing headers, returns `403 user_profile_billing_not_authorized` when profile not connected).
  - Every auth-host POST verifies `client_assertion` against `setJwksSource` keys with `jose.jwtVerify`, checks `aud`, single-use `jti`; operator exchange checks `aud = federationAudience`.
  - `makeAuth(opts?: Partial<ClaudeBillingOptions>, db?: "memory" | "sqlite")` → `{ auth, fake, signIn(email?): Promise<Headers>, clock }`. Uses `betterAuth({ baseURL: "http://localhost:3000", database: memoryAdapter(...) | new Database(":memory:"), emailAndPassword: { enabled: true }, plugins: [claudeBilling({ ...validTestOptions, fetch: fake.fetch, ...opts })] })`; for sqlite, runs `getMigrations` from `better-auth/db`. Builder may switch to `organization()` plugin in the instance when `customer: "organization"`.

- [ ] **Step 1: Write failing test** `test/harness.test.ts`: `fake PAR rejects missing client_assertion` → `400 invalid_client`; `signIn returns session headers` → `auth.api.getSession({ headers })` non-null; `sqlite instance migrates plugin tables` → `claudeBillingLink` table queryable.
- [ ] **Step 2: Run** `pnpm vitest run test/harness.test.ts` — FAIL.
- [ ] **Step 3: Implement** fake + helper.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `test: fake Anthropic and Better Auth harness`

---

### Task 3: Built-in identity issuer

**Files:**
- Create: `src/identity/keys.ts`, `src/identity/assertion.ts`, `src/identity/routes.ts`
- Modify: `src/index.ts` (register endpoints; skip public ones when `identity.type === "custom"`)
- Test: `test/identity.test.ts`

**Interfaces:**
- Consumes: schema `claudeBillingKey`, `ResolvedOptions`.
- Produces:
  - `issuerUrl(ctx): string` = `${ctx.context.baseURL}/claude-billing`
  - `getJwks(ctx): Promise<{ keys: JWK[] }>` — keys where `retiredAt` null or `> now − 2 h`.
  - `getSigningKey(ctx): Promise<{ kid, privateKey: CryptoKey, alg }>` — newest key with `activeFrom <= now` and not retired; throws `ClaudeBillingError("ANTHROPIC_CONFIG_ERROR")` with message telling the operator to run setup and wait 15 min.
  - `signAssertion(ctx, audience: string): Promise<string>` — builtin: `jose.SignJWT` with `iss=issuerUrl`, `sub=identity.subject`, `aud=audience`, `iat`, `exp=iat+300`, `jti=crypto.randomUUID()`, header `kid`,`alg`; custom: `identity.getAssertion({ audience })`.
  - Endpoints: `GET /claude-billing/jwks` (`claudeBillingJwks`), `GET /claude-billing/.well-known/openid-configuration` (returns `{ issuer, jwks_uri }`), server-only `POST /claude-billing/setup` (`claudeBillingSetup` → creates key if none, returns `{ issuer, jwksUri, jwks, activeFrom }`), server-only `POST /claude-billing/rotate-key` (`claudeBillingRotateKey` → new key active in 15 min; sets previous `retiredAt = newKey.activeFrom`).

- [ ] **Step 1: Write failing tests:**
  - `setup returns issuer under baseURL` → `issuer === "http://localhost:3000/api/auth/claude-billing"`; with `basePath: "/api/v2/auth"` → `.../api/v2/auth/claude-billing` (Review Focus 5)
  - `openid-configuration jwks_uri points at jwks endpoint` and fetching it returns the setup key
  - `signing before activeFrom throws ANTHROPIC_CONFIG_ERROR`; after `clock.advance(15 * 60_000)` succeeds
  - `assertion verifies against JWKS` with `aud`, `exp - iat === 300`, unique `jti` across two calls, header `kid` present
  - `rotate keeps old key in JWKS until retiredAt + 2h, signs with old until new active`
  - `custom identity skips public endpoints and uses getAssertion` (fetching `/claude-billing/jwks` → 404)
  - `private key stored encrypted` (raw row's `privateKey` does not parse as JSON with `d`)
- [ ] **Step 2: Run** `pnpm vitest run test/identity.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Clock: read time through a `now()` taken from options (test-only `_now?: () => number`, default `Date.now`), so the fake's clock drives it.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: built-in OIDC issuer for client and federation assertions`

---

### Task 4: Anthropic HTTP layer and operator token

**Files:**
- Create: `src/anthropic/http.ts`, `src/anthropic/operator.ts`
- Test: `test/anthropic-http.test.ts`

**Interfaces:**
- Consumes: `signAssertion`, `ResolvedOptions`.
- Produces (all take `ctx` first; all throw `ClaudeBillingError` with Anthropic's body in `cause` minus any `*token*`/`assertion` fields):
  - `createUserProfile(ctx, { name, referenceId }): Promise<{ id: string }>`
  - `pushAuthorizationRequest(ctx, p: { redirectUri, state, codeChallenge, userProfileId, offlineAccess: boolean }): Promise<{ requestUri, expiresIn }>`
  - `authorizeUrl(o, requestUri): string`
  - `exchangeCode(ctx, { code, redirectUri, codeVerifier }): Promise<TokenSet>`; `TokenSet = { accessToken, expiresIn, connectionId?, refreshToken?, refreshTokenExpiresIn? }`
  - `refreshTokens(ctx, refreshToken): Promise<RefreshOutcome>` — **no retries**; returns a discriminated union, never throws for Anthropic outcomes: `{ kind: "ok", tokens } | { kind: "unreachable" } | { kind: "retry_later", retryAfterMs? } /* 429, 503+retry-after */ | { kind: "config_error", code } /* other 4xx */ | { kind: "maybe_sent" } /* other 5xx or drop after send */ | { kind: "timeout_no_answer" } | { kind: "invalid_grant", suspended: boolean }`. Builder confirms how "org suspension" is signalled in the errors doc; default `suspended: false`.
  - `revoke(ctx, by: { connectionId } | { userProfileId } | { token }): Promise<string[]>`
  - `getProfileStatus(ctx, operatorToken, profileId): Promise<{ type: "connected" | "disconnected" | "not_connected", lastRevokedReason?: string, lastRevokedAt?: string }>`
  - `unlinkProfile(ctx, operatorToken, profileId): Promise<string[]>`
  - `getOperatorToken(ctx): Promise<string>` — jwt-bearer exchange on API host with `federation_rule_id`, `organization_id`, optional `service_account_id`/`workspace_id`; cached per plugin instance until `expires_at − 120 s`; concurrent callers share one in-flight promise.

- [ ] **Step 1: Write failing tests:** one per function against the fake, asserting exact form fields from Global Constraints (e.g. PAR body contains `scope=billing:attribution offline_access` only when `offlineAccess`); `refreshTokens` maps each fake response (`fail("refresh", ...)`) to the right `kind` (one `it` per row of spec "Refresh rules"); `refreshTokens makes exactly one HTTP call on 5xx` (`fake.calls` length 1); `operator token cached` (two calls → one exchange); `concurrent operator token calls dedupe`; `errors never contain secrets` (serialize thrown error, assert no `client_assertion`, no token strings).
- [ ] **Step 2: Run** `pnpm vitest run test/anthropic-http.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Auth-host bodies form-encoded; API-host bodies JSON with `anthropic-version` header.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: typed Anthropic auth/API calls and operator token`

---

### Task 5: Link flow (`/link`, `/callback`)

**Files:**
- Create: `src/store.ts`, `src/customer.ts`, `src/routes/link.ts`
- Modify: `src/index.ts`
- Test: `test/link.test.ts`

**Interfaces:**
- Consumes: Task 4 functions, `getOperatorToken` not needed here.
- Produces:
  - `resolveCustomer(ctx, input: { referenceId?: string }, action: "link" | "status" | "unlink" | "access-token"): Promise<{ referenceId, referenceType, userId }>` — `user` mode ignores `input.referenceId` and uses `session.user.id`; `organization` mode uses `input.referenceId ?? session.session.activeOrganizationId`, then `authorizeCustomer` must return true else `CUSTOMER_NOT_AUTHORIZED` (403).
  - `store`: `findLink(ctx, referenceId)`, `ensureLinkRow(ctx, customer, profileName): Promise<LinkRow>` (creates profile at Anthropic only if no row; unique `referenceId` makes concurrent callers converge: on unique violation re-read), `markLinked(ctx, id, data)`, `markUnlinked(ctx, id, reason)`, `updateTokens(...)`.
  - `type LinkRow` mirroring schema.
  - Endpoints: `POST /claude-billing/link` (`claudeBillingLink`; body `{ callbackURL, errorCallbackURL?, referenceId? }`; returns `{ url }`), `GET /claude-billing/callback` (`claudeBillingCallback`).
  - Pending state stored via `ctx.context.internalAdapter.createVerificationValue({ identifier: "claude-billing:" + state, value: JSON.stringify({ codeVerifier, referenceId, callbackURL, errorCallbackURL, userId }), expiresAt: now + 10 min })`; deleted on first read.
  - `redirect_uri = ctx.context.baseURL + redirectPath` (via `new URL`).
  - Hooks: `onLinked({ referenceId, referenceType, userProfileId, connectionId })`.

- [ ] **Step 1: Write failing tests:**
  - `full round trip`: signIn → `/link` → `fake.approve(requestUri)` → GET callback with `code,state,iss` → 302 to `callbackURL`; row `status === "linked"`, `connectionId` starts `ocon_`
  - `link requires session` → 401
  - `already linked` → `ALREADY_LINKED`
  - `state replay rejected` (second callback → redirect with `error=LINK_STATE_INVALID`)
  - `expired state` (advance 10 min + 1 ms) → error redirect, not 500 (Review Focus 2)
  - `unknown state` → redirect to `/?error=LINK_STATE_INVALID`
  - `iss mismatch rejected`; `error=access_denied from Anthropic` → `errorCallbackURL?error=LINK_DENIED`
  - `untrusted callbackURL rejected` (`https://evil.test`) → 400 before calling PAR
  - `user mode ignores body.referenceId` (row's referenceId is session user id)
  - `concurrent /link creates exactly one profile` (`Promise.all` of two → fake profile count 1)
  - `re-link after unlink reuses profile` (Review Focus 1)
  - `PAR 502 non-JSON → typed error, retry later succeeds` (Review Focus 3)
  - `redirect_uri honours basePath` (Review Focus 5; inspect `fake.calls`)
  - `organization mode: authorizeCustomer false → 403`
  - `token mode requests offline_access and stores encrypted refresh token`
- [ ] **Step 2: Run** `pnpm vitest run test/link.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: link flow with PAR, PKCE and callback`

---

### Task 6: Status and unlink

**Files:**
- Create: `src/routes/manage.ts`
- Modify: `src/index.ts`
- Test: `test/manage.test.ts`

**Interfaces:**
- Consumes: `resolveCustomer`, store, `getProfileStatus`, `getOperatorToken`, `revoke`.
- Produces:
  - `GET /claude-billing/status` (`claudeBillingStatus`; query `{ referenceId?, refresh?: boolean }`) → `{ status, linkedAt, unlinkedAt, unlinkReason }`. `refresh=true` maps `connected → linked`, `disconnected → unlinked` (reason from `last_revoked_reason.type`), `not_connected → not_linked`; fires `onUnlinked` on transition.
  - `POST /claude-billing/unlink` (`claudeBillingUnlink`; body `{ referenceId? }`) → `{ status: "unlinked" }`; revokes by `connectionId` (fallback `userProfileId`), clears tokens, reason `revoked_by_app_owner`; idempotent.
  - Hook `onUnlinked({ referenceId, reason })`.

- [ ] **Step 1: Write failing tests:** `status of fresh user is not_linked`; `refresh reconciles admin revoke` (`fake.revokeConnection` → `unlinked`, reason `revoked_by_admin`, hook called once); `unlink revokes at Anthropic and clears tokens`; `unlink twice is ok`; `org mode unlink checks authorizeCustomer`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: status reconciliation and unlink`

---

### Task 7: Operator-mode billing context, SDK wrapper, error handling

**Files:**
- Create: `src/billing/context.ts`, `src/anthropic-client.ts`
- Modify: `src/index.ts`
- Test: `test/billing.test.ts`

**Interfaces:**
- Consumes: store, `resolveCustomer`, `getOperatorToken`.
- Produces:
  - Server-only `POST /claude-billing/context` (`getClaudeBillingContext`), called as `auth.api.getClaudeBillingContext({ headers })` or `auth.api.getClaudeBillingContext({ body: { referenceId } })`; both given → 400. Returns `BillingContext = { referenceId, userProfileId, operatorToken, headers: Record<string,string> /* authorization, anthropic-beta, anthropic-user-profile-id */, billingPolicy: { type: "billing_policy", bill_to: "user_profile" } }`. Not linked → `NOT_LINKED`; `needs_relink` → `NEEDS_RELINK`.
  - `handleClaudeBillingError(auth, error: unknown, referenceId: string): Promise<ClaudeBillingError | undefined>` — maps `user_profile_billing_not_authorized` → mark `unlinked` reason `billing_not_authorized` (skipped if `now − linkedAt < 15 s`), `user_profile_not_billable` → `NOT_BILLABLE`, `linked_organization_spend_limit_reached` → `SPEND_LIMIT_REACHED`; fires `onBillingError`.
  - `createBilledAnthropic(auth, input: { headers: Headers } | { referenceId: string }, opts?: { as?: "operator" | "customer"; client?: ClientOptions }): Promise<Anthropic>` — operator: `authToken` = operator token, `defaultHeaders` = billing headers, custom `fetch` that injects `billing_policy` into JSON bodies of `/v1/messages*` and calls `handleClaudeBillingError` on failures. `as: "customer"` (token mode, Task 8) uses `getAccessToken` and no billing headers.

- [ ] **Step 1: Write failing tests:** `context from session has exact headers and billingPolicy`; `context endpoint is not reachable over HTTP` (`auth.handler(new Request(".../claude-billing/context", { method: "POST" }))` → 404); `referenceId form works without session`; `headers + referenceId → 400`; `not linked → NOT_LINKED`; `SDK client sends billing headers and body` (fake `/v1/messages` records them); `403 within 15 s of link does not unlink`; `403 after 15 s unlinks and fires onUnlinked`; `spend limit maps to SPEND_LIMIT_REACHED`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: operator-mode billing context and Anthropic SDK wrapper`

---

### Task 8: Token mode: locked refresh and `/access-token`

**Files:**
- Create: `src/token/refresh.ts`, `src/routes/token.ts`
- Modify: `src/index.ts`, `src/anthropic-client.ts` (`as: "customer"`)
- Test: `test/token.test.ts` (runs every case on `memory` and `sqlite`)

**Interfaces:**
- Consumes: `refreshTokens` (`RefreshOutcome`), store.
- Produces:
  - `getAccessToken(ctx, referenceId): Promise<{ accessToken: string; expiresAt: Date }>` — algorithm in spec "Token mode: refresh" steps 1–6. Lock: `adapter.updateMany({ model: "claudeBillingLink", where: [{ field: "id", value: id }, { field: "refreshLockUntil", operator: "lt", value: now }], update: { refreshLockUntil: now + 30 s } })` → count `1` = held. On startup in token mode, assert the adapter's `updateMany` returns a number (else throw naming the adapter).
  - Outcome handling: `ok` → single update writes refresh token, access token, expiries, `refreshLockUntil = epoch 0`, return; `maybe_sent` → resend once immediately, open breaker; `unreachable`/`retry_later` → release lock, throw retryable `ClaudeBillingError` (status 503); `config_error` → release, throw `ANTHROPIC_CONFIG_ERROR`; `timeout_no_answer` or `invalid_grant` → status `needs_relink` (or `suspended`, keeping token), clear tokens, fire `onRefreshFailed`, throw `NEEDS_RELINK`.
  - Breaker: module state `{ openUntil: number, pending?: Promise }` per plugin instance; spec step 6 rules; cap 60 s.
  - `POST /claude-billing/access-token` (`claudeBillingAccessToken`) → `{ accessToken, expiresAt }`; `TOKEN_MODE_DISABLED` when off; `NEEDS_RELINK` when row has no refresh token.

- [ ] **Step 1: Write failing tests:**
  - `returns cached token when > 120 s left` (no fake call)
  - `10 concurrent calls → exactly 1 refresh` (count fake refresh calls; all get same token)
  - `new refresh token persisted before return` (fake rotates; next refresh uses new one; old replay never sent)
  - one test per `RefreshOutcome` kind asserting status, thrown code, and fake call count (`maybe_sent` → exactly 2 calls, then breaker open)
  - `breaker blocks other customers until success, auto-clears at 60 s`
  - `lock expires after 30 s if holder dies` (set `refreshLockUntil` to past-holder value, advance 30 s, next call refreshes)
  - `waiter gives up after 10 s with retryable error, never refreshes without lock`
  - `access-token disabled when tokenMode false` → `TOKEN_MODE_DISABLED`
  - `customer linked before token mode → NEEDS_RELINK` (Review Focus 4)
  - `SDK as customer sends bearer only, no profile header, no billing_policy, no x-api-key`
- [ ] **Step 2: Run** `pnpm vitest run test/token.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS on both adapters.
- [ ] **Step 5: Commit** `feat: token mode with locked refresh and access-token endpoint`

---

### Task 9: Client plugin, README, build, live smoke test

**Files:**
- Create: `src/client.ts`, `README.md`, `test/client.test.ts`, `test/live.smoke.test.ts`
- Modify: `package.json` (files, exports check)

**Interfaces:**
- Consumes: `claudeBilling` return type.
- Produces: `claudeBillingClient()` → `{ id: "claudeBilling", $InferServerPlugin: {} as ReturnType<typeof claudeBilling> } satisfies BetterAuthClientPlugin`, plus `getActions` adding `claudeBilling.link({ callbackURL, errorCallbackURL?, referenceId? })` that POSTs then sets `window.location.href = url` (when `disableRedirect` not true).

- [ ] **Step 1: Write failing tests:** `client exposes link/status/unlink/accessToken with inferred types` (type-level via `expectTypeOf`, runtime via `createAuthClient({ fetchOptions: { customFetchImpl: auth.handler } })`); `link redirects to Anthropic authorize URL`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.**
- [ ] **Step 4: Write README** covering: what linked billing is and its beta status; who can't link (subscription-only, cloud-marketplace orgs, promotional credits; customer ZDR/BAA/CMEK/IP allowlist not applied); Anthropic setup checklist (OAuth app, redirect URI, operator service account in default workspace, federation issuer with `explicit_url` or `inline` JWKS from `claudeBillingSetup`, federation rule scope `workspace:developer`, Expected audience); the 15-minute first-run wait; key rotation and inline re-paste; config reference; operator vs token mode; background jobs with `{ referenceId }` warning; error codes; cross-instance breaker limitation; adapters tested.
- [ ] **Step 5: Live smoke test** `test/live.smoke.test.ts`, skipped unless `CLAUDE_BILLING_LIVE=1`; prints the authorize URL, waits for a pasted callback URL, sends one 1-token `/v1/messages` billed to the profile. Run by hand only.
- [ ] **Step 6: Run** `pnpm build && pnpm test && pnpm typecheck && pnpm lint && npm pack --dry-run` — all PASS; tarball lists `dist/index.js`, `dist/client.js`, `dist/anthropic-client.js`, `README.md`, `LICENSE`.
- [ ] **Step 7: Commit** `feat: client plugin, README and package build`

---

### Task 10: Playground (end-to-end test environment)

Added at the founder's request: a local environment where the controller can drive the whole flow in a real browser, not only through unit tests.

**Files:**
- Create: `playground/server.ts`, `playground/fake-anthropic-server.ts`, `playground/public/index.html`, `playground/README.md`
- Modify: `package.json` (scripts `playground`, `playground:fake`), `test/helpers/fake-anthropic.ts` only if it needs an HTML approve page

**Interfaces:**
- Consumes: `createFakeAnthropic()` (Task 2; it is a `(req: Request) => Promise<Response>` handler, so it can be served over HTTP), `claudeBilling`, `claudeBillingClient`, `createBilledAnthropic`.
- Produces:
  - `pnpm playground:fake` serves the fake on `http://localhost:4010` (both `authHost` and `apiHost`). `GET /oauth/authorize` renders an HTML page with Approve and Deny buttons that redirect to the `redirect_uri` with `code,state,iss` or `error=access_denied`. Its JWKS source is fetched over HTTP from the playground's `/api/auth/claude-billing/jwks` (mirrors Anthropic's `explicit_url` mode). Admin routes: `POST /_fake/revoke/:connectionId`, `POST /_fake/advance/:ms`, `GET /_fake/state`.
  - `pnpm playground` serves a Better Auth app on `http://localhost:3000` (Node, SQLite file in `playground/.data/`, git-ignored; email+password sign-up; `tokenMode: true`; `authHost`/`apiHost` = fake). On boot it calls `claudeBillingSetup` and, in playground only, sets `_now` offset so the new key is active immediately.
  - `index.html` (no build step, uses the client plugin via an ESM import of `dist/client.js`): sign up/in, Link, Status (with refresh), Unlink, "Send billed message" (operator mode via `createBilledAnthropic`), "Get access token" (token mode). Shows JSON results.
  - The fake's `/v1/messages` returns a canned assistant message.

- [ ] **Step 1: Write failing test** `test/playground.test.ts`: boots both servers on random ports, then with plain `fetch` + cookie jar: sign up → POST link → GET the authorize page → follow Approve link → callback 302 → status `linked` → billed message 200 → unlink → billed message gives `NOT_LINKED`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Manual check by controller**: start both servers, drive the UI in Chrome (sign up, link, approve, status, send message, unlink), record a GIF.
- [ ] **Step 6: Commit** `feat: playground with fake Anthropic for end-to-end testing`
