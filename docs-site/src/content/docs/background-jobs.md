---
title: Background jobs
description: Bill a customer from a cron job, queue worker or script that has no signed-in session - safely.
---

A job (a cron task, a queue worker, a script) has no signed-in user, so there are no session
headers to pick the customer. You name the customer yourself with `referenceId`: a user ID in
user mode, an organization ID in organization mode (see [Choosing a mode](/docs/choosing-a-mode/)).

## The code

```ts
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";

const teams = await db.query("select id from team where claude_enabled = true"); // your own database

for (const team of teams) {
  try {
    const anthropic = await createBilledAnthropic(auth, { referenceId: team.id });
    await anthropic.messages.create({ model, max_tokens, messages });
  } catch (err) {
    // this customer can't be billed right now (not linked, spend limit...): skip them
    console.warn("skipping", team.id, billingErrorCode(err));
  }
}
```

`billingErrorCode` is a small helper from the
[troubleshooting page](/docs/troubleshooting/#one-helper-to-read-them-all).

You should see one billed request per linked customer, and the others skipped with a code
such as `NOT_LINKED` or `SPEND_LIMIT_REACHED`.

The same `{ referenceId }` form works for the lower-level functions, as `body`:

```ts
await auth.api.getClaudeBillingContext({ body: { referenceId: team.id } });
await auth.api.getClaudeBillingAccessToken({ body: { referenceId: team.id } }); // token mode
```

These functions are **server-only**: they are never reachable over HTTP.

## The warning

:::danger[`referenceId` must come from trusted server state, never from request input]
The `{ referenceId }` form **without** `headers` bills whichever customer you name, and your
`authorizeCustomer` check is **not** consulted. Anthropic also bills whichever linked
profile it is told to, with no error.

So the ID must come from **your database or your job queue**, never from a URL, a form
field, a request body or a header. A customer ID an attacker can change is a
**billing-fraud bug**: they could make another customer pay for their usage.
:::

If your handler **does** have a session, pass `headers` too, as in
[Bill a team named in the URL](/docs/billing-requests/#bill-a-team-named-in-the-url). That runs
your `authorizeCustomer` check.

## How the forms behave

| You pass                         | What happens                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `{ headers }`                    | Bills the session's customer.                                                |
| `{ headers, referenceId }`       | Bills that customer if `authorizeCustomer` allows it (user mode: only self). |
| `{ referenceId }` only           | Bills that customer, **no checks**. Jobs only.                               |
| `{ headers }` with no session    | Fails with 401. It never falls back to the unchecked form.                   |
| neither                          | Fails with 400.                                                              |

## Unlinking without a session

To unlink a customer from a job or an admin script:

```ts
const { status } = await auth.api.claudeBillingUnlinkCustomer({ body: { referenceId } });
```

You should see `status` come back; it is `not_linked` if there was no link.
