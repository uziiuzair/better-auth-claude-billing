# Adding a lesson learned

Lessons live in `src/content/docs/lessons-learned.md`, newest first. Adding one is a
two-minute edit in two places.

## 1. Add the entry

Put it at the top. If it came from a new run or a new day, start a new `##` section above the
others (`## 2027-01-15: what you were doing`); otherwise add it at the top of the current one.

```md
### Short name of the problem

_Learned 2027-01-15._

- **What you see:** `the exact error text, copied, in backticks`
- **Why:** one or two sentences.
- **Fix:** what to do, with a link to the step that covers it.
```

Rules:

- **Exact text.** Paste the error as it appears, so readers can search for it.
- **Short.** Three bullets. If it needs more, the fix belongs in the step it links to.
- **Short heading.** It becomes the anchor (`/lessons-learned/#short-name-of-the-problem`),
  so keep it stable once other pages link to it.
- **URLs use the placeholder host.** Write `https://your-app.example` for the app and
  `https://your-app.example/api/auth` for Better Auth's base URL. The "Your app's URL" script
  (`src/scripts/app-url.ts`) swaps in the reader's own URL, in prose, code blocks and copy
  buttons.

## 2. Cross-link it

Add a short "Lesson learned" aside to the step or troubleshooting entry where it applies.

In `.md` files:

```md
:::caution[Lesson learned]
One sentence. [Read the lesson](/lessons-learned/#short-name-of-the-problem).
:::
```

In `.mdx` files (keep the indentation when it sits inside a `<Steps>` item):

```mdx
<Aside type="caution" title="Lesson learned">
One sentence. [Read the lesson](/lessons-learned/#short-name-of-the-problem).
</Aside>
```

Where lessons usually belong:

| The lesson is about                  | Cross-link from                    |
| ------------------------------------ | ---------------------------------- |
| A Console screen or value            | its step in `console-setup.mdx`    |
| Installing or configuring the plugin | its step in `quickstart.mdx`       |
| An error message                     | its entry in `troubleshooting.mdx` |
| Deploying, Workers, keys, scale      | its section in `production.mdx`    |

## 3. Check it

```sh
pnpm --filter better-auth-claude-billing-docs build
```

The build fails on broken MDX. Open the page and click your new links to check the anchors.
