/**
 * Serves the in-memory fake Anthropic (test/helpers/fake-anthropic.ts) over HTTP,
 * as both the auth host and the API host. PLAYGROUND ONLY.
 *
 *   pnpm playground:fake        listens on FAKE_PORT (default 4010)
 *
 * Adds, on top of the fake:
 *   GET  /oauth/authorize       with `Accept: text/html`: an Approve / Deny page
 *   GET  /_fake/approve|deny    ?request_uri=... redirects to the app's redirect_uri
 *   POST /_fake/revoke/:id      revoke a connection (as if Anthropic did)
 *   POST /_fake/advance/:ms     move the fake's clock forward
 *   GET  /_fake/state           profiles, connections and recorded calls
 *
 * The fake verifies the plugin's client assertions against the app's JWKS, fetched
 * over HTTP (like Anthropic's `explicit_url` issuer mode).
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { createFakeAnthropic, FAKE_DEFAULTS } from "../test/helpers/fake-anthropic";
import { PLAYGROUND_CLOCK_OFFSET_MS } from "./constants";
import { sendJson, sendResponse, toRequest } from "./node-http";

const ISS = "https://identity.anthropic.com/users";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function authorizePage(clientId: string, requestUri: string, scope: string) {
  const q = new URLSearchParams({ request_uri: requestUri });
  return `<!doctype html><meta charset="utf-8"><title>Fake Anthropic: approve</title>
<body style="font:16px system-ui;max-width:32rem;margin:4rem auto">
<h1>Fake Anthropic</h1>
<p>App <code>${esc(clientId)}</code> asks to bill Claude usage to your organization.</p>
<p>Scope: <code>${esc(scope)}</code></p>
<p><a id="approve" href="/_fake/approve?${esc(q.toString())}">Approve</a>
 &nbsp; <a id="deny" href="/_fake/deny?${esc(q.toString())}">Deny</a></p>`;
}

export async function startFakeServer(
  opts: { port?: number; jwksUrl?: string; clockOffsetMs?: number } = {},
) {
  const clockOffsetMs = opts.clockOffsetMs ?? PLAYGROUND_CLOCK_OFFSET_MS;
  const fake = createFakeAnthropic({
    clientAssertionAudience: FAKE_DEFAULTS.clientAssertionAudience,
    federationAudience: FAKE_DEFAULTS.federationAudience,
    federationRuleId: FAKE_DEFAULTS.federationRuleId,
    organizationId: FAKE_DEFAULTS.organizationId,
  });
  let jwksUrl = opts.jwksUrl;
  let manualAdvance = 0;
  fake.setJwksSource(async () => {
    if (!jwksUrl) throw new Error("fake Anthropic: no JWKS URL configured yet");
    const res = await fetch(jwksUrl);
    if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
    return res.json();
  });

  /** Keep the fake's clock on the app's playground clock (plus manual advances). */
  const syncClock = () => fake.advance(Date.now() + clockOffsetMs + manualAdvance - fake.now());

  const server = createServer(async (req, res) => {
    try {
      syncClock();
      const origin = `http://${req.headers.host}`;
      const url = new URL(req.url ?? "/", origin);
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && path === "/oauth/authorize") {
        const accept = req.headers.accept ?? "";
        const checked = await fake.handler(await toRequest(req, origin));
        if (!accept.includes("text/html") || !checked.ok) return await sendResponse(res, checked);
        const requestUri = url.searchParams.get("request_uri") ?? "";
        const p = fake.parParams(requestUri);
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(authorizePage(p.client_id ?? "", requestUri, p.scope ?? ""));
        return;
      }
      if (method === "GET" && (path === "/_fake/approve" || path === "/_fake/deny")) {
        const requestUri = url.searchParams.get("request_uri") ?? "";
        const p = fake.parParams(requestUri);
        const target = new URL(p.redirect_uri as string);
        target.searchParams.set("state", p.state as string);
        target.searchParams.set("iss", ISS);
        if (path === "/_fake/approve") target.searchParams.set("code", fake.approve(requestUri));
        else {
          fake.deny(requestUri);
          target.searchParams.set("error", "access_denied");
        }
        res.statusCode = 302;
        res.setHeader("location", target.toString());
        res.end();
        return;
      }
      const revoke = /^\/_fake\/revoke\/([^/]+)$/.exec(path);
      if (method === "POST" && revoke) {
        fake.revokeConnection(decodeURIComponent(revoke[1] as string));
        return sendJson(res, 200, { ok: true });
      }
      const advance = /^\/_fake\/advance\/(\d+)$/.exec(path);
      if (method === "POST" && advance) {
        manualAdvance += Number(advance[1]);
        syncClock();
        return sendJson(res, 200, { now: new Date(fake.now()).toISOString() });
      }
      if (method === "GET" && path === "/_fake/state") {
        return sendJson(res, 200, {
          now: new Date(fake.now()).toISOString(),
          profiles: [...fake.state.profiles.values()],
          connections: [...fake.state.connections.values()],
          calls: fake.calls.map((c) => ({ method: c.method, route: c.route, url: c.url })),
        });
      }
      await sendResponse(res, await fake.handler(await toRequest(req, origin)));
    } catch (err) {
      sendJson(res, 500, { error: String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    fake,
    port,
    origin: `http://127.0.0.1:${port}`,
    setJwksUrl(u: string) {
      jwksUrl = u;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const appPort = process.env.PLAYGROUND_PORT ?? "3000";
  const s = await startFakeServer({
    port: Number(process.env.FAKE_PORT ?? 4010),
    jwksUrl: `http://localhost:${appPort}/api/auth/claude-billing/jwks`,
  });
  console.log(`Fake Anthropic on ${s.origin} (JWKS from http://localhost:${appPort})`);
}
