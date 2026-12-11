---
title: Choosing a mode
description: Two questions decide your setup - who pays (a user or a team), and where Claude runs (operator mode or token mode).
---

Two questions decide how you configure the plugin. Answer them in order.

## Who pays: a user or a team?

The person or group that links a Claude account and gets billed is the **customer**.

| Your app's customer is                                         | Set                                                    | Bill a request with                        |
| -------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------ |
| A single signed-in **user**                                    | nothing (`customer: "user"` is the default)           | `{ headers }`                              |
| A **team** (Better Auth's `organization` plugin), the active one | `customer: "organization"` and `authorizeCustomer`   | `{ headers }`                              |
| A **team named in the URL** (like `/[team]/chat`)              | `customer: "organization"` and `authorizeCustomer`   | `{ headers, referenceId: params.team }`    |
| Anyone, from a **background job** with no session              | either                                                 | `{ referenceId }` from your database only  |

`headers` means the incoming request's headers, which carry the signed-in session.
`referenceId` is the customer's ID: a user ID in user mode, an organization ID in
organization mode. The last two rows are covered in [Billing requests](/docs/billing-requests/#bill-a-team-named-in-the-url)
and [Background jobs](/docs/background-jobs/).

### If you bill teams

You must tell the plugin who may act for a team. `authorizeCustomer` is called **every
time** a session acts for a team, and it must return exactly `true` to allow:

```ts
claudeBilling({
  // ...the values from the Console setup
  customer: "organization",
  authorizeCustomer: async ({ user, referenceId, action }) => {
    const role = await memberRole(user.id, referenceId); // your own lookup
    if (!role) return false;
    // only owners and admins may link or unlink; any member may use it
    return action === "link" || action === "unlink" ? role === "owner" || role === "admin" : true;
  },
});
```

`action` is one of `link`, `unlink`, `status`, `access-token` or `bill`.

You should see the app start. If you set `customer: "organization"` without
`authorizeCustomer`, it fails at startup with
`claudeBilling: authorizeCustomer is required when customer is "organization"`.

On the client, name the team with `referenceId`, or leave it out to use the session's
active organization:

```ts
await authClient.claudeBilling.link({ callbackURL: "/settings/billing", referenceId: teamId });
await authClient.claudeBilling.unlink({ referenceId: teamId });
await authClient.claudeBilling.status({ query: { referenceId: teamId } });
```

:::caution[If you see CUSTOMER_NOT_AUTHORIZED]
`authorizeCustomer` returned something other than `true` (a truthy value like `1` or
`"yes"` is not enough), there was no session, or no organization was given and there is no
active one.
:::

## Where does Claude run: operator mode or token mode?

|                             | Operator mode (default)                                                     | Token mode (`tokenMode: true`)                                                   |
| --------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Who calls Claude            | Your server only                                                            | Your server, or code you hand a token to (browsers, sandboxes, other runtimes)   |
| Credential on each request  | Your operator token, plus the customer's profile ID and a billing policy   | The customer's own short-lived access token                                      |
| Stored per customer         | Profile ID and connection ID                                                | Also an encrypted refresh token and a cached access token                        |
| Extra work                  | None                                                                        | Refresh tokens rotate; the plugin refreshes them under a database lock           |
| Allowed endpoints           | `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`                   | The same, through this plugin                                                    |

(**Operator token**: a short-lived token your server gets for its own service account; see
[Console setup](/docs/console-setup/#words-on-this-page). **Refresh token**: a long-lived token
used to get new short-lived access tokens.)

**Start with operator mode.** Turn on token mode only if Claude must be called from outside
your server.

### If you turn on token mode

```ts
claudeBilling({
  // ...
  tokenMode: true,
});
```

- Customers see an extra permission (`offline_access`) when they approve.
- Customers who linked **before** you turned it on must link again to get a refresh token.
- New ways to get a token:

  ```ts
  // in the browser, for the signed-in customer
  const { data } = await authClient.claudeBilling.accessToken(); // { accessToken, expiresAt }

  // on the server
  const { accessToken, expiresAt } = await auth.api.getClaudeBillingAccessToken({ headers });

  // an SDK client that uses the customer's own token instead of the operator token
  const anthropic = await createBilledAnthropic(auth, { headers }, { as: "customer" });
  ```

Operator tokens are never exposed over HTTP. Customer access tokens are, to that customer
only.

You should see `accessToken()` return a token for a customer who linked after you turned
token mode on.

:::caution[If you see TOKEN_MODE_DISABLED]
You called `accessToken`, `getClaudeBillingAccessToken` or `as: "customer"` without
`tokenMode: true`.
:::

:::caution[If you see NEEDS_RELINK]
In token mode the refresh token can die (revoked, expired after a year, or an uncertain
refresh). The customer must link again: just call `link`. Token mode has a few more limits
worth reading before production: see [Going to production](/docs/production/#token-mode-limits).
:::
