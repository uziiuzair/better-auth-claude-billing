/**
 * `pnpm dev:fake`: the demo on wrangler dev against the package's fake Anthropic.
 * Ports: DEMO_PORT (default 8787), FAKE_PORT (default 4010).
 * Runs migrations and setup for you, then prints the URL to open.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startFakeServer } from "../../playground/fake-anthropic-server";

const demoPort = Number(process.env.DEMO_PORT ?? 8787);
const fakePort = Number(process.env.FAKE_PORT ?? 4010);
const OFFSET_MS = 16 * 60_000; // past the 15 minute key activation delay
const demoDir = fileURLToPath(new URL("..", import.meta.url));

function readVars(file: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) vars[m[1] as string] = m[2] as string;
  }
  return vars;
}

const varsFile = [".dev.vars", ".dev.vars.example"]
  .map((f) => `${demoDir}${f}`)
  .find((f) => existsSync(f));
if (!varsFile) throw new Error("missing .dev.vars.example");
const base = `http://localhost:${demoPort}`;
const vars = {
  ...readVars(varsFile),
  BETTER_AUTH_URL: base,
  FAKE_ORIGIN: `http://127.0.0.1:${fakePort}`,
  DEV_CLOCK_OFFSET_MS: String(OFFSET_MS),
};
const adminToken = vars.ADMIN_TOKEN ?? "local-admin";

const fake = await startFakeServer({
  port: fakePort,
  jwksUrl: `${base}/api/auth/claude-billing/jwks`,
  clockOffsetMs: OFFSET_MS,
});
console.log(`Fake Anthropic on ${fake.origin}`);

const args = ["wrangler", "dev", "--port", String(demoPort), "--ip", "127.0.0.1"];
for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
const wrangler = spawn("npx", args, { cwd: demoDir, stdio: ["ignore", "pipe", "inherit"] });

let ready = false;
wrangler.stdout.on("data", async (chunk: Buffer) => {
  process.stdout.write(chunk);
  if (ready || !chunk.toString().includes("Ready on")) return;
  ready = true;
  try {
    for (const step of ["migrate", "setup"]) {
      const res = await fetch(`${base}/admin/${step}`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      if (!res.ok) throw new Error(`/admin/${step}: ${res.status} ${await res.text()}`);
    }
    console.log(`\nReady. Open ${base}  (Ctrl+C to stop)\n`);
  } catch (err) {
    console.error("Setup failed:", err);
  }
});

const stop = async () => {
  wrangler.kill("SIGTERM");
  await fake.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
wrangler.on("exit", stop);
