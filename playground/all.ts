/** `pnpm playground:all`: the fake Anthropic and the app, in one process. */
import { startFakeServer } from "./fake-anthropic-server";
import { startApp } from "./server";

const fake = await startFakeServer({ port: Number(process.env.FAKE_PORT ?? 4010) });
const app = await startApp({
  port: Number(process.env.PLAYGROUND_PORT ?? 3000),
  fakeOrigin: fake.origin,
});
fake.setJwksUrl(`${app.origin}/api/auth/claude-billing/jwks`);
console.log(`Fake Anthropic on ${fake.origin}`);
console.log(`Playground on     ${app.origin}`);

const stop = async () => {
  await app.close();
  await fake.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
