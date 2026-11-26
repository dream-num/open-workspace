// The production page and capabilities run together. Only the synthetic agent's DNS and outbound transport are replaced.
import assert from "node:assert/strict";
import dns from "node:dns";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { automationModule } from "../../modules/automation/server/index.ts";
import { sendOutside } from "../../modules/automation/server/testing.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { compose, installed } from "../../apps/api/src/server.ts";

const hostname = "agents.example";
const lookup = dns.lookup;
dns.lookup = function (name, options, callback) {
  if (name !== hostname) return lookup.apply(this, arguments);
  queueMicrotask(() => callback(null, [{ address: "93.184.216.34", family: 4 }]));
};
syncBuiltinESMExports();

let card;
const stub = createServer((request, response) => {
  assert.equal(request.method, "GET");
  assert.equal(request.url, "/.well-known/agent-card.json");
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(card));
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const automation = automationModule((outgoing) => {
  const url = new URL(outgoing.url);
  if (url.hostname !== hostname) return sendOutside(outgoing);
  assert.equal(url.protocol, "https:");
  assert.deepEqual(outgoing.rules, { privateNetworks: false, loopback: false });
  return sendOutside({ ...outgoing, url: "http://127.0.0.1:" + stub.address().port + url.pathname, rules: { ...outgoing.rules, loopback: true } });
});
const database = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres() : undefined;
const config = readConfig({ WORKSPACE_DATA: process.argv[2], WORKSPACE_DATABASE: database ? "postgres" : "sqlite",
  WORKSPACE_DATABASE_URL: await database?.database(), WORKSPACE_WEB_ROOT: "dist", WORKSPACE_TESTING: "1",
  WORKSPACE_MODULES: "organization,authorization,files,drive,admin,automation" });
const server = await compose(config, installed.map((entry) => entry.manifest.id === "automation" ? automation : entry));
const origin = await server.app.listen({ port: 0, host: "127.0.0.1" });
process.send({ origin, address: "https://" + hostname });
process.on("message", async (message) => {
  if (message === "stop") {
    await server.close();
    await new Promise((resolve) => stub.close(resolve));
    await database?.stop();
    process.exit(0);
  }
  card = message.card;
  process.send("ready");
});
