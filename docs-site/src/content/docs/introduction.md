---
title: Introduction
description: What Claude Platform linked billing is, who can use it, and what this plugin does for you.
---

`better-auth-claude-billing` is a plugin for [Better Auth](https://better-auth.com), the
TypeScript sign-in library. It adds **Claude Platform linked billing** to your app.

## What linked billing is, in one paragraph

Your app calls Claude for your customers. Normally you pay Anthropic for every one of those
calls. With linked billing, each customer clicks **Link your Claude account**, approves your
app on Anthropic's own page, and from then on the Claude calls you make for that customer are
billed to **their** Claude organization. You never see or store their API key. No API key
changes hands at all.

You can try it yourself on the [live demo](https://billing-demo.uziiuzair.com): you link your
own Claude organization, send one message, and see a receipt showing that your organization
paid, not the demo.

:::caution[Beta]
Linked billing is a **beta** feature of Claude Platform, and this plugin is beta too.
Anthropic can change the API. Where these docs and
[Anthropic's linked billing docs](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing/set-up-your-app)
disagree, Anthropic's docs win.
:::

## Who can and cannot link

Read this before you build a button. These rules are Anthropic's, not the plugin's.

- A customer's Claude organization must **pay Anthropic directly**: prepaid credits or
  invoice. Those customers can link.
- **Subscription-only** organizations **cannot** link.
- **Cloud-marketplace** organizations (billed through a cloud provider's marketplace)
  **cannot** link.
- **Promotional credits do not pay** for linked usage.
- The customer's own **ZDR, BAA, CMEK and IP allowlist** settings are **not applied** to
  linked requests. Do not promise them to your customers.
- **Spend caps** are set by the customer in Anthropic's Console, not by you or this plugin.
- **Message Batches, Managed Agents and code execution** are not supported by linked
  billing.

So: plan a friendly message for customers who can't link or can't be billed. The
[errors page](/docs/troubleshooting/) has suggested wording.

## What the plugin does for you

Anthropic's side of linked billing has a lot of moving parts. The plugin handles all of them:

- **The approval flow.** It sends the customer to Anthropic, checks the answer when they come
  back, and stores the link. (This flow is **OAuth**: the standard way for one site to ask
  another site for permission on a user's behalf.)
- **Proving who your server is.** Instead of a client secret, the plugin signs short-lived
  tokens with its own key and publishes the public half so Anthropic can check them. (This is
  **workload identity federation**: Anthropic trusts tokens signed by your server, so you
  never store an Anthropic secret.)
- **Billing each request.** It adds the right headers and the customer's profile to every
  billed call, and refuses calls that can't be billed instead of quietly billing you.
- **Keeping links up to date.** It notices when a customer unlinks or can no longer be billed.

## What you do

1. Install the plugin and add a few lines of config. See the [Quickstart](/docs/quickstart/).
2. Create an OAuth app and a few related items in Anthropic's Console, once. See
   [Claude Console setup](/docs/console-setup/).
3. Add a **Link your Claude account** button and make billed calls. See
   [Billing requests](/docs/billing-requests/).

## Requirements

- An app that already uses Better Auth `^1.7.0`.
- Optional: `@anthropic-ai/sdk` `>=1.18.0 <2`, if you want the ready-made billed client
  (recommended).
- An Anthropic Console account for **your** organization, with Claude Platform access.
- Runs on Node, Bun and Cloudflare Workers (with the `nodejs_compat` flag).
