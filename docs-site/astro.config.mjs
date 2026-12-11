import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

export default defineConfig({
  output: "static",
  // Served under /docs on the demo Worker (see demo/package.json "deploy").
  site: "https://billing-demo.uziiuzair.com",
  base: "/docs",
  integrations: [
    starlight({
      title: "better-auth-claude-billing",
      description:
        "Docs for better-auth-claude-billing, a Better Auth plugin for Claude Platform linked billing: your customers link their own Claude organization and pay for their own Claude usage.",
      logo: {
        light: "./src/assets/logo-light.svg",
        dark: "./src/assets/logo-dark.svg",
        alt: "",
      },
      favicon: "/favicon.svg",
      customCss: ["./src/styles/theme.css"],
      // Adds the "Your app's URL" script to every page (src/scripts/app-url.ts).
      components: { Footer: "./src/components/Footer.astro" },
      lastUpdated: false,
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/uziiuzair/better-auth-claude-billing",
        },
      ],
      sidebar: [
        {
          label: "Start here",
          items: [
            { label: "Introduction", slug: "introduction" },
            { label: "Quickstart", slug: "quickstart" },
            { label: "Claude Console setup", slug: "console-setup" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Choosing a mode", slug: "choosing-a-mode" },
            { label: "Billing requests", slug: "billing-requests" },
            { label: "Background jobs", slug: "background-jobs" },
            { label: "Errors & troubleshooting", slug: "troubleshooting" },
            { label: "Lessons learned", slug: "lessons-learned" },
            { label: "Going to production", slug: "production" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Configuration & server API", slug: "reference" },
            { label: "For AI coding agents", slug: "ai-agents" },
          ],
        },
      ],
    }),
  ],
});
