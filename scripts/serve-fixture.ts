import { startFixture } from "../test/fixture.js";
// Manual verification helper: serves the deterministic fixture site.
const fixture = await startFixture();
console.log(`FIXTURE_URL=${fixture.baseUrl}`);
console.log(`FIXTURE_ORIGIN=${fixture.origin}`);
process.on("SIGTERM", async () => {
  await fixture.close();
  process.exit(0);
});
