export interface DemoEnv {
  DB: D1Database;
  ASSETS: Fetcher;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  CLAUDE_CLIENT_ID: string;
  CLAUDE_ORGANIZATION_ID: string;
  CLAUDE_FEDERATION_RULE_ID: string;
  CLAUDE_CLIENT_ASSERTION_AUDIENCE: string;
  CLAUDE_FEDERATION_AUDIENCE: string;
  CLAUDE_SERVICE_ACCOUNT_ID?: string;
  CLAUDE_WORKSPACE_ID?: string;
  ADMIN_TOKEN: string;
  /** Local dev and tests only: points the plugin at the fake Anthropic. */
  FAKE_ORIGIN?: string;
  /** Local fake mode only (ignored unless FAKE_ORIGIN is set): ms added to the plugin's clock. */
  DEV_CLOCK_OFFSET_MS?: string;
}

/** What the app needs besides env; tests inject a fake fetch and clock. */
export interface Deps {
  database: unknown;
  fetch?: typeof fetch;
  now?: () => number;
}
