---
title: For AI coding agents
description: Give Claude Code (or another coding agent) the package's rules file and integration skill, so it wires linked billing correctly.
---

The package ships two files for AI coding agents such as Claude Code:

- **`CLAUDE.md`**: short rules the agent should always follow when it touches this package
  (where the billed customer comes from, which endpoints work, no client secret, and so on).
- **A skill** (`skills/better-auth-claude-billing/SKILL.md`): a step-by-step integration
  recipe the agent loads when you ask it to add linked billing or debug its errors. (A
  **skill** is a folder with instructions that Claude Code loads on its own when a task
  matches.)

Both are inside the installed package, under `node_modules/better-auth-claude-billing/`.
Install the package first: see the [Quickstart](/docs/quickstart/).

## Load the rules

Add this line to your project's own `CLAUDE.md` (create the file at your project root if you
don't have one):

```
@node_modules/better-auth-claude-billing/CLAUDE.md
```

The `@` line tells Claude Code to read that file as part of your project's instructions.

You should see, when you start a new Claude Code session in the project and ask "what are the
rules for better-auth-claude-billing?", an answer that quotes them (for example "the billed
customer comes from the session, or from trusted server state").

:::caution[If you see the agent ignore the rules]
Check the path: it is relative to the `CLAUDE.md` that contains the line. If your
`CLAUDE.md` is not at the project root next to `node_modules`, adjust the path. Then start a
new session; the file is read when a session starts.
:::

## Install the skill

Copy the skill folder into your project's `.claude/skills/`:

```sh
mkdir -p .claude/skills
cp -R node_modules/better-auth-claude-billing/skills/better-auth-claude-billing .claude/skills/
```

You should see `.claude/skills/better-auth-claude-billing/SKILL.md` in your project.

Then ask, for example, "add Link your Claude account to the settings page". The agent should
pick up the skill on its own.

:::note[Keep it up to date]
The copy doesn't update when you upgrade the package. After an upgrade, copy the folder
again.
:::

## What the agent will ask you to do

An agent can write the code, but it can't click through Anthropic's Console for you. It will
hand you a setup list; this site's [Claude Console setup](/docs/console-setup/) is the same list
in click-by-click detail, with the common mistakes next to each step.
