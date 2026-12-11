---
title: Billing requests
description: Send Claude requests that are billed to the linked customer - createBilledAnthropic, per-request clients, allowed endpoints, team URLs and raw fetch.
---

This page assumes the plugin is installed and a customer has linked. If not, start with the
[Quickstart](/docs/quickstart/).

## The recommended way: `createBilledAnthropic`

`better-auth-claude-billing/anthropic` gives you an ordinary `@anthropic-ai/sdk` client.
Every request it sends is billed to one linked customer.

```ts
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";

// inside a request handler that has the user's session
const anthropic = await createBilledAnthropic(auth, { headers: request.headers });

const message = await anthropic.messages.create({
  model: "claude-haiku-4-5",
  max_tokens: 256,
  messages: [{ role: "user", content: "Hello" }],
});
```

You should see a normal Claude reply. The charge goes to the customer's Claude organization.

`{ headers }` picks the customer from the session: the signed-in user, or, in
[organization mode](/docs/choosing-a-mode/#if-you-bill-teams), the session's **active
organization**.

:::caution[If you see NOT_LINKED]
This customer hasn't linked a Claude account yet. Show your **Link your Claude account**
button instead. **Never** fall back to your own API key: the plugin never does, and you
shouldn't either.
:::

### Create one client per request

The client remembers its customer from the moment you create it. Create a new one for each
request or job, not one for the whole process. If the customer unlinks later, an old client
still names the old profile and Anthropic will refuse it.

### Only these endpoints work

| Method | Path                         |
| ------ | ---------------------------- |
| `POST` | `/v1/messages`               |
| `POST` | `/v1/messages/count_tokens`  |
| `GET`  | `/v1/models`                 |
| `GET`  | `/v1/models/{id}`            |

Anything else throws `NOT_BILLABLE` **before** any network call, because it could go out
without billing information and be billed to you. For other endpoints use a normal Anthropic
client, and don't expect them to be billed to the customer. Message Batches, Managed Agents
and code execution are not supported by linked billing at all.

:::caution[If you see NOT_BILLABLE with “… is not supported by linked billing”]
You called an endpoint outside the list above with a billed client. Use the allowed
endpoints, or a separate, normal client billed to you.
:::

### Other things to know

- **Retries.** The SDK's usual retries still apply. Set `maxRetries` under
  `options.client` to change them. Token refreshes are never retried; the plugin makes sure
  of that.
- **Errors.** When Anthropic refuses a billed request, the plugin updates the link and fires
  your hooks, then hands the response back unchanged, so the SDK raises its usual error. See
  [Errors & troubleshooting](/docs/troubleshooting/#the-three-error-shapes) for how to read it.
- **SDK options.** Credentials, `baseURL` and `fetch` are set by the plugin. Pass other SDK
  options in the third argument:

  ```ts
  const anthropic = await createBilledAnthropic(auth, { headers }, { client: { maxRetries: 1 } });
  ```

## Bill a team named in the URL

In [organization mode](/docs/choosing-a-mode/#if-you-bill-teams), a route like `/[team]/chat`
names the team in its URL. Pass **both** the session and the team:

```ts
const anthropic = await createBilledAnthropic(auth, {
  headers: request.headers,
  referenceId: params.team,
});
```

With `headers` present, the plugin asks your `authorizeCustomer` (with action `bill`) whether
this user may bill this team. That check is what stops one team's member from billing
another team.

You should see a reply for a team the user belongs to, and `CUSTOMER_NOT_AUTHORIZED` for one
they don't.

:::danger[Don't drop the headers]
`createBilledAnthropic(auth, { referenceId: params.team })` **without** `headers` skips
`authorizeCustomer` and bills whichever team the URL names. Anyone could bill anyone. The
`{ referenceId }`-only form is for [background jobs](/docs/background-jobs/) with IDs from your
own database.
:::

In user mode, a `referenceId` passed with `headers` must be the session user's own ID, or
the call fails with `CUSTOMER_NOT_AUTHORIZED`.

## The raw `fetch` form

If you don't use the SDK, ask the plugin for everything one request needs:

```ts
const ctx = await auth.api.getClaudeBillingContext({ headers });
// ctx = { referenceId, userProfileId, operatorToken, headers, billingPolicy }

const res = await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: { ...ctx.headers, "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 1, messages, billing_policy: ctx.billingPolicy }),
});
```

Then, when a response fails, tell the plugin yourself so it can update the link and fire
hooks:

```ts
import { handleClaudeBillingError } from "better-auth-claude-billing";

if (!res.ok) await handleClaudeBillingError(auth, await res.json(), ctx.referenceId);
```

You should see a normal Messages API response.

`getClaudeBillingContext` takes the same customer forms as `createBilledAnthropic`:
`{ headers }`, `{ headers, body: { referenceId } }`, or, in jobs only,
`{ body: { referenceId } }`. The billed profile is always read from the customer's stored
link, never from the request.

:::caution[Don't forget `billing_policy`]
With raw `fetch` you must send `ctx.headers` **and** `billing_policy` on every
`/v1/messages` and `/v1/messages/count_tokens` call. The plugin's own comments warn that a
request without billing information could be billed to you instead of the customer.
`createBilledAnthropic` adds both for you, which is why it is recommended.
:::

## Showing status and unlinking

```ts
await authClient.claudeBilling.status(); // data: { status, linkedAt, unlinkedAt, unlinkReason }
await authClient.claudeBilling.status({ query: { refresh: true } }); // ask Anthropic too
await authClient.claudeBilling.unlink();
```

`status` is one of `not_linked`, `linked`, `unlinked`, `needs_relink` or `suspended`.
There are no webhooks, so the plugin learns about an unlink when a billed request is refused,
a token refresh fails, or you call `status` with `refresh: true`. A refresh never marks a
customer linked; only finishing the link flow does.

You should see `status` change to `unlinked` after `unlink()`.
