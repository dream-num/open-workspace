import assert from "node:assert/strict";
import dns from "node:dns";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { automationModule } from "@open-workspace/automation-server";
import { sendOutside } from "@open-workspace/automation-server/testing";
import { toolName } from "@open-workspace/core/capability";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

const address = "https://agent.test/a2a";
const skill = { id: "translate", name: "Translate", description: "Translates a document." };
const card = {
  name: "Translator", description: "<b>Translator</b>", version: "2.0",
  iconUrl: "https://images.test/icon", provider: { organization: "Languages", url: "https://provider.test/" },
  supportedInterfaces: [{ url: address, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
  skills: [{ ...skill, tags: ["language"] }], extra: "untrusted extra field",
};

async function cardService(t: TestContext) {
  let body = JSON.stringify(card);
  let status = 200;
  const requests: string[] = [];
  const stub = createServer((request, response) => {
    requests.push(request.method + " " + request.url);
    assert.equal(request.headers.authorization, undefined);
    response.writeHead(status, { "content-type": "application/json", ...(status === 302 ? { location: "/redirected" } : {}) });
    response.end(body);
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const local = stub.address();
  assert.ok(local && typeof local !== "string");

  // Only synthetic names are resolved here. Both the registration check and Node's socket lookup use these answers.
  let lookups: string[] = [];
  const systemLookup = dns.lookup;
  const lookup = t.mock.method(dns, "lookup", (name: string, options: object, callback: (...args: unknown[]) => void) => {
    if (!name.endsWith(".test")) return Reflect.apply(systemLookup, dns, [name, options, callback]);
    const ip = name === "agent.test" ? "93.184.216.34" : lookups.shift();
    assert.ok(ip, "unexpected lookup of " + name);
    queueMicrotask(() => callback(null, [{ address: ip, family: 4 }]));
  });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });

  const automation = automationModule((outgoing) => {
    assert.deepEqual(outgoing.rules, { loopback: false, privateNetworks: false });
    const url = new URL(outgoing.url);
    if (url.hostname !== "agent.test") return sendOutside(outgoing);
    assert.equal(url.protocol, "https:");
    // Redirect only the fixture's public origin to the local card server at the transport seam.
    return sendOutside({ ...outgoing, url: "http://127.0.0.1:" + local.port + url.pathname + url.search, rules: { ...outgoing.rules, loopback: true } });
  });
  return {
    automation, requests,
    answer(value: unknown, code = 200) { body = JSON.stringify(value); status = code; },
    resolve(...ips: string[]) { lookups = ips; },
    pendingLookups: () => lookups.length,
  };
}

const [database, directory] = process.argv.slice(2);
assert.ok(directory && (database === "sqlite" || database === "postgres"));
test("Agent card discovery and admission through HTTP and MCP", async (t) => {
  const stub = await cardService(t);
  const server = await accountsServer(t, {
    WORKSPACE_DATA: directory, WORKSPACE_MODULES: "organization,authorization,files,drive,admin,automation,models,copilot", WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: database,
    WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed", WORKSPACE_COPILOT_AGENT_DESTRUCTIVE_ACTIONS: "allowed",
    ...(database === "postgres" && { WORKSPACE_DATABASE_URL: process.env.WORKSPACE_TEST_DATABASE_URL! }),
  }, installed.map((module) => module.manifest.id === "automation" ? stub.automation : module));
  await server.database.accounts.addAdministrator("hedy@example.com", Date.now());
  const admin = await server.person("hedy", "owner");
  await server.database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const ada = await server.person("ada", "member");
  const bob = await server.person("bob", "member");
  const group = await server.capability("organization.group.save", { name: "Translators" }, admin);
  assert.equal(group.status, 200);
  assert.equal((await server.capability("organization.group.add", { id: group.body.id, kind: "user", member: "ada" }, admin)).status, 200);
  await server.organization("second", "Second");
  const other = await server.person("ivy", "owner", "second");
  const enable = await server.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, admin);
  assert.equal(enable.status, 200);
  const consoleApp = await server.app("Admin console", admin, "read write administer");
  // The delegated console fetches outside cards and removes test connectors under the administrator's agent rules.
  assert.equal((await server.capability("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, admin)).status, 200);
  const adaApp = await server.app("Reader", ada);
  const bobApp = await server.app("Reader", bob);
  const otherApp = await server.app("Reader", other, "read write", "second");
  assert.equal((await server.capability("automation.admin.connector.create", { kind: "agent", address }, ada)).status, 403);

  for (const channel of ["http", "mcp"]) {
    async function call(id: string, input: object, who: Headers = admin) {
      if (channel === "http") {
        const answer = await server.capability(id, input, who);
        return { body: answer.body, error: answer.status >= 400 ? answer.body.code : undefined };
      }
      const headers = who === admin ? consoleApp.headers : who === ada ? adaApp.headers : who === bob ? bobApp.headers : otherApp.headers;
      const answer = await server.mcp("tools/call", { name: toolName(id), arguments: input }, headers);
      const result = answer.body.result;
      assert.ok(result, id + ": " + JSON.stringify(answer.body.error));
      if (result.isError) return { body: result.structuredContent, error: result.structuredContent.code };
      return { body: JSON.parse(result.content[0].text), error: undefined };
    }
    async function ok(id: string, input: object, who: Headers = admin) {
      const answer = await call(id, input, who);
      assert.equal(answer.error, undefined, id + ": " + answer.body?.message);
      return answer.body;
    }
    const create = "automation.admin.connector.create";
    const update = "automation.admin.connector.update";
    const refresh = "automation.admin.connector.refresh";
    const list = async (who: Headers) => (await ok("automation.connector.list", {}, who)).connectors;
    for (const ip of ["10.0.0.1", "127.0.0.1"]) {
      stub.resolve(ip);
      assert.equal((await call(create, { kind: "agent", address: "https://private.test" })).error, "invalid_input");
      stub.resolve("93.184.216.34", ip);
      const refused = await call(create, { kind: "agent", address: "https://recheck.test" });
      assert.equal(refused.error, "not_configured");
      assert.match(refused.body.message, /resolves to/);
      assert.equal(stub.pendingLookups(), 0);
    }
    assert.equal((await call(create, { kind: "agent", address: "http://localhost" })).error, "invalid_input");
    const requests = stub.requests.length;
    for (const [value, status] of [[card, 302], [{ ...card, extra: "x".repeat(1024 * 1024) }, 200], [{ name: "Not a card" }, 200],
      [{ ...card, supportedInterfaces: [], protocolVersion: "0.3" }, 200], [{ ...card, skills: [{}] }, 200]] as const) {
      stub.answer(value, status);
      assert.equal((await call(create, { kind: "agent", address })).error, "not_configured");
    }
    assert.equal(stub.requests.length - requests, 5);
    assert.deepEqual(await ok("automation.admin.connector.list", {}), []);
    for (const iconUrl of ["http://images.test/icon", "/icon", "not a URL", 123]) {
      stub.answer({ ...card, iconUrl });
      const connector = await ok(create, { kind: "agent", address });
      assert.equal(Object.hasOwn(connector.card, "iconUrl"), false);
      await ok("automation.admin.connector.remove", { id: connector.id });
    }
    stub.answer(card);
    const added = await ok(create, { kind: "agent", address, audience: { people: ["ada"] } });
    const { id } = added;
    const { fetchedAt, ...fields } = added.card;
    assert.equal(typeof fetchedAt, "number");
    assert.deepEqual(fields, { name: card.name, description: card.description, version: card.version, provider: "Languages", iconUrl: card.iconUrl, skills: [skill] });
    assert.deepEqual([added.kind, added.name, added.review, added.waiting, added.audience.places], ["agent", card.name, "waiting", 1, []]);
    assert.deepEqual(await list(ada), []);
    const allowed = await ok(update, { id, expectedVersion: added.version, review: "allowed", audience: { places: ["chat"], people: [], groups: [group.body.id] } });
    assert.equal(allowed.review, "allowed");
    const offered = await list(ada);
    assert.deepEqual(offered.map((entry: { id: string }) => entry.id), [id]);
    assert.deepEqual([offered[0].card, offered[0].places], [added.card, ["chat"]]);
    assert.deepEqual(await list(bob), []);
    assert.deepEqual(await list(other), []);
    assert.equal((await call("automation.connector.connect", { connector: id }, ada)).error, "invalid_input");
    assert.equal((await call("automation.admin.connector.connection.create", { connector: id, name: "Account" })).error, "invalid_input");
    assert.equal((await ok(refresh, { id })).connector.review, "allowed");
    const revised = { ...card, skills: [{ ...skill, description: "x".repeat(550), tags: [] }] };
    stub.answer(revised);
    const changed = (await ok(refresh, { id })).connector;
    assert.deepEqual([changed.review, changed.card.skills[0].description.length], ["changed", 500]);
    assert.deepEqual(await list(ada), []);
    stub.answer({ name: "Incomplete" });
    assert.equal((await call(refresh, { id })).error, "not_configured");
    assert.deepEqual(await list(ada), []);
    assert.equal((await call(update, { id, expectedVersion: allowed.version, review: "allowed" })).error, "conflict");
    stub.answer(revised);
    const held = (await ok(refresh, { id })).connector;
    const events = (await server.capability("admin.event.list", { type: "automation.connector.changed" }, admin)).body;
    assert.equal(events.filter((event: { data: { connector: string; change: string } }) => event.data.connector === id && event.data.change === "held").length, 1);
    const again = await ok(update, { id, expectedVersion: held.version, review: "allowed" });
    assert.deepEqual((await list(ada))[0].card, held.card);
    const everyone = await ok(update, { id, expectedVersion: again.version, audience: { everyone: true } });
    assert.equal((await list(bob))[0].id, id);
    assert.deepEqual(await list(other), []);
    const off = await ok(update, { id, expectedVersion: everyone.version, enabled: false });
    assert.deepEqual(await list(ada), []);
    const nobody = await ok(update, { id, expectedVersion: off.version, enabled: true, audience: { everyone: false, groups: [] } });
    assert.deepEqual(await list(ada), []);
    assert.equal((await call(update, { id, expectedVersion: nobody.version, address: address + "/new", review: "allowed" })).error, "invalid_input");
    const moved = await ok(update, { id, expectedVersion: nobody.version, address: address + "/new" });
    assert.equal(moved.review, "changed");
    await ok("automation.admin.connector.remove", { id });
    assert.ok(stub.requests.every((request) => request === "GET /.well-known/agent-card.json"));
  }
});
