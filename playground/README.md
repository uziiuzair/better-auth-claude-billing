# Playground

A local app for driving the whole linked-billing flow in a browser, against a
**fake Anthropic**. Nothing here talks to the real Anthropic. For development only.

## Run

```sh
pnpm build            # only needed if you want /dist served; the app itself runs from src
pnpm playground:all   # fake Anthropic + app in one process
```

Then open <http://localhost:3000>.

Or run them separately, in two terminals:

```sh
pnpm playground:fake  # http://localhost:4010 (auth host and API host)
pnpm playground       # http://localhost:3000
```

Ports: `PLAYGROUND_PORT` (default 3000), `FAKE_PORT` (default 4010).
Data: SQLite in `playground/.data/playground.db` (git-ignored). Delete it to start over.

## Try it

1. Sign up, then Link. You land on the fake's page: Approve or Deny.
2. Status (refresh) shows `linked`. "Send billed message" calls the fake through
   `createBilledAnthropic`. "Get access token" uses token mode.
3. Unlink. The billed message now fails with `NOT_LINKED`.

## URLs

- App: `http://localhost:3000`, Better Auth under `/api/auth`
- JWKS: `http://localhost:3000/api/auth/claude-billing/jwks`
- Fake state: `GET http://localhost:4010/_fake/state`
- Revoke a connection: `POST http://localhost:4010/_fake/revoke/<connectionId>`
- Advance the fake's clock: `POST http://localhost:4010/_fake/advance/<ms>`

## Playground-only shortcuts (never copy these)

- The Better Auth secret is a fixed string in `server.ts`.
- The plugin's clock (`_now`) runs 16 minutes ahead after boot, so the new signing
  key counts as active at once instead of after Anthropic's 15-minute wait. The fake's
  clock follows it.
- The page uses plain `fetch`, not the client plugin: a browser cannot resolve
  `dist/client.js`'s bare `better-auth/client` import without a bundler.
