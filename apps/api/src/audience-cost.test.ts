import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AUDIENCE_DEFAULTS, type AudiencePrincipal } from "@open-workspace/core/audience";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { resourceRefSchema, type ResourceRef } from "@open-workspace/core/resource";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * What an audience check costs (AX2; docs/design/agent-host.md, section 9), through the readers the modules
 * registered: Drive's for files and Chat's for messages, over each database, in the server. One check is principals ×
 * candidates decisions, made in one question per person and kind; what was found is used again while the same people
 * are present; the design's bounds hold, 40 candidates and 500 people. The decisions are counted in the authorization
 * module's own tests (server/audiences.test.ts). Here the times are this machine's, printed for the record in the
 * design, and held only to a generous ceiling so that a slow runner does not fail the suite.
 */

const KEY = "audience-cost-test-key";
const percentile = (values: number[], share: number) => [...values].sort((left, right) => left - right)[Math.min(values.length - 1, Math.ceil(values.length * share) - 1)];

async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", code => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

interface Measured { times: number[]; readable: number; reused: number; joined: number }

/** Calls of people the test names, and a capability that times checks of the port inside the server. */
function costFixture(): ServerModule {
  const calls = new Map<string, string[]>();
  const definition: CapabilityDefinition = {
    id: "audiencefixture.cost.measure", version: 1, module: "audiencefixture", kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: false,
    acts: [{ act: "edit", resource: "test.fixture" }], channels: ["http"], requires: { scopes: ["write"] },
    description: "Times checks of sources for calls of the people named, each in a call of its own so that nothing found is used again, then once more in the last call, then after one more person joined. A fixture of the tests.",
    input: { type: "object", required: ["people", "resources", "rounds"], additionalProperties: false, properties: {
      people: { type: "array", items: { type: "string" } }, resources: { type: "array", items: resourceRefSchema }, rounds: { type: "integer", minimum: 1 }, joins: { type: "string" },
    } },
    output: { type: "object", required: ["times", "readable", "reused", "joined"], properties: {} },
  };
  return {
    manifest: { id: "audiencefixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [AUDIENCES], optional: [MEMBERSHIPS] },
    start(_host, services) {
      const audiences = services.get(AUDIENCES), memberships = services.find(MEMBERSHIPS);
      audiences.register({ place: "rtc.call", async present(workspace, id) {
        const people = calls.get(id);
        if (!people) return undefined;
        const roles = await memberships?.roles?.(workspace, people);
        return { workspace, place: { type: "rtc.call", id }, revision: "", principals: people.map((person): AudiencePrincipal => ({ id: person, role: roles?.get(person) ?? "guest" })) };
      } });
      return { capabilities: [{
        definition,
        async run(input, context) {
          const { people, resources, rounds, joins } = input as { people: string[]; resources: ResourceRef[]; rounds: number; joins?: string };
          const times: number[] = [];
          let readable = 0;
          const check = async (id: string) => {
            const place = { workspace: context.workspace, type: "rtc.call", id };
            const start = performance.now();
            const audience = await audiences.of(place);
            const verdicts = await audiences.readable(audience!, resources);
            const ms = performance.now() - start;
            readable = verdicts.filter(verdict => verdict.readable).length;
            return ms;
          };
          const prefix = `cost-${Date.now()}-${Math.random()}`;
          for (let round = 0; round < rounds; round++) {
            calls.set(`${prefix}-${round}`, people);
            times.push(await check(`${prefix}-${round}`));
          }
          const last = `${prefix}-${rounds - 1}`;
          const all = readable;
          const reused = await check(last);
          assert.equal(readable, all);
          let joined = 0;
          if (joins) {
            calls.set(last, [...people, joins]);
            joined = await check(last);
          }
          return { times, readable: all, reused, joined } satisfies Measured;
        },
      }] };
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an audience check through the readers of Drive and Chat stays within a turn's time at the design's bounds", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const matrix = await homeserver(t);
  const { database, capability, person } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,audiencefixture",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
    WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, costFixture()]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await person("ada", "owner");
  const call = async (id: string, input: object, actor: Headers = ada) => {
    const response = await capability(id, input, actor);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  };
  // Sixteen people in a call and in a space; the rest of five hundred are members of the organization only.
  const people = ["ada", ...Array.from({ length: AUDIENCE_DEFAULTS.principals - 1 }, (_unused, position) => `p${String(position + 1).padStart(3, "0")}`)];
  const now = Date.now();
  for (const id of people.slice(1)) {
    await database.accounts.putUser({ id, name: id, email: `${id}@example.com` }, now, true);
    await database.organization.putMember("default", id, "member", "active", "test", now);
  }
  const sixteen = people.slice(0, 16);

  // Forty folders shared with every member, and forty messages of a space the sixteen are in.
  const files: ResourceRef[] = [];
  for (let position = 0; position < AUDIENCE_DEFAULTS.candidates; position++) {
    const folder = await call("drive.folder.create", { name: `Material ${position}` });
    await call("drive.access.grant", { id: folder.id, subject: { kind: "members" }, role: "viewer" });
    files.push({ workspace: "default", type: "drive.file", id: folder.id });
  }
  const space = await call("chat.conversation.create", { kind: "space", name: "Weekly", people: sixteen.slice(1) });
  const messages: ResourceRef[] = [];
  for (let position = 0; position < AUDIENCE_DEFAULTS.candidates; position++) {
    const sent = await call("chat.message.send", { conversation: space.id, text: `Point ${position}` });
    messages.push({ workspace: "default", type: "chat.message", id: sent.id });
  }
  await wait(100);

  const measure = (input: object) => call("audiencefixture.cost.measure", input) as Promise<Measured>;
  const round = (value: number) => Math.round(value * 10) / 10;
  const summary = (measured: Measured) => ({ medianMs: round(percentile(measured.times, 0.5)), p95Ms: round(percentile(measured.times, 0.95)), reusedMs: round(measured.reused), joinedMs: round(measured.joined) });

  // A call of 16 with 40 files, then with 40 messages: 640 decisions each, every source readable.
  const onFiles = await measure({ people: sixteen, resources: files, rounds: 20, joins: people[16] });
  const onMessages = await measure({ people: sixteen, resources: messages, rounds: 20 });
  assert.deepEqual([onFiles.readable, onMessages.readable], [40, 40]);
  // The bound: 500 people are checked for the files every member reads; one more and nothing is.
  const bound = await measure({ people, resources: files, rounds: 2 });
  assert.equal(bound.readable, 40);
  const over = await measure({ people: [...people, "nobody"], resources: files, rounds: 1 });
  assert.equal(over.readable, 0);

  const figures = { engine, files16x40: summary(onFiles), messages16x40: summary(onMessages), files500x40Ms: round(percentile(bound.times, 0.5)), over500Ms: round(over.times[0]) };
  t.diagnostic("audience check cost " + JSON.stringify(figures));
  assert.ok(percentile(onFiles.times, 0.95) < 2_000 && percentile(onMessages.times, 0.95) < 2_000, JSON.stringify(figures));
  assert.ok(percentile(bound.times, 0.5) < 30_000, JSON.stringify(figures));
});
