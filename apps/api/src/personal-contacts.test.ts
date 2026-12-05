import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { flowDslVersion } from "@open-workspace/automation-server/flows";
import type { EventEnvelope } from "@open-workspace/core/event";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer } from "./testing.ts";

copilotScenario("AT-35 and GAT-27: private international contacts, repeatable vCard import and approved merge over HTTP, MCP and Flow", async (t, db) => {
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "admin,organization,authorization,files,drive,contacts,automation" });
  const ada = await app.person("Ada", "member"), bob = await app.person("Bob", "member"), owner = await app.person("Grace", "owner");
  const guest = await app.person("Guest", "guest");
  await app.organization("second", "Second organization");
  const other = await app.person("Ada", "member", "second");
  assert.equal((await app.call("PUT", "/workspace-api/session/workspace", { workspace: "second" }, other)).status, 200);
  async function ok(id: string, input: object = {}, who = ada) {
    const result = await app.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  }
  const source = await ok("contacts.source.list");
  assert.deepEqual(source.find((row: {id: string}) => row.id === "vcard").operations, ["import", "export"]);
  assert.equal((await app.capability("contacts.contact.list", {}, guest)).status, 403);
  const starters = await ok("automation.starter.list");
  assert.deepEqual(starters.filter((s: {type: string}) => s.type.startsWith("contacts.contact.")).map((s: {type: string}) => s.type).sort(),
    ["created", "deleted", "merged", "updated"].map(s => "contacts.contact." + s));
  async function observe(who: typeof ada) {
    const flow = await ok("automation.flow.create", { definition: {
      document: { dsl: flowDslVersion, namespace: "default", name: "new-contact", version: "1.0.0", title: "Read my new contact" },
      schedule: { on: { one: { with: { type: "contacts.contact.created" } } } },
      do: [{ person: { call: "contacts.contact.get:1@default", with: { id: "${ $workflow.input[0].data.id }" } } }],
    } }, who);
    const revision = { id: flow.id, revision: flow.draftRevision };
    const checked = await ok("automation.flow.verify", revision, who);
    assert.deepEqual(checked.findings.filter((item: {severity: string}) => item.severity === "error"), []);
    await ok("automation.flow.turnon", revision, who);
    return () => ok("automation.run.list", { format: "document", flow: flow.id }, who);
  }
  const adaRuns = await observe(ada), bobRuns = await observe(bob);
  const name = { full: "山田 太郎", family: "山田", given: "太郎", order: "familyFirst", language: "ja-JP", phonetic: { full: "やまだ たろう" } };
  const details = { name, emails: ["Taro@example.net"], phones: [{ value: "+81 (3) 1234-5678", kind: "work" }],
    addresses: [{ country: "jp", locality: "千代田区", lines: ["丸の内一丁目"], postalCode: "100-0001" }], birthday: { month: 2, day: 29 } };
  const c = await ok("contacts.contact.create", { contact: details });
  assert.deepEqual(c.name, name);
  assert.deepEqual(c.birthday, { month: 2, day: 29 });
  assert.equal(c.phones[0].e164, "+81312345678");
  assert.equal(c.addresses[0].country, "JP");
  for (const text of ["やまだ", "TARO@", "+813"]) assert.deepEqual((await ok("contacts.contact.list", { query: text })).contacts.map((row: {id: string}) => row.id), [c.id]);
  const program = await app.app("Address book", ada, { scope: "read", items: [{ type: "open_workspace_grant", actions: ["read"], resource: { kind: "contacts.list", id: "Ada" } }] });
  const result = await app.mcp("tools/call", { name: "contacts_contact_get", arguments: { id: c.id } }, program.headers);
  assert.ok(!result.body.result?.isError, JSON.stringify(result.body));
  assert.deepEqual(JSON.parse(result.body.result.content[0].text), c);
  const cannotWrite = await app.mcp("tools/call", { name: "contacts_contact_delete", arguments: { id: c.id, expectedVersion: 1 } }, program.headers);
  assert.ok(cannotWrite.body.result?.isError || cannotWrite.body.error);
  for (const who of [bob, owner, other]) {
    assert.deepEqual((await ok("contacts.contact.list", {}, who)).contacts, []);
    assert.equal((await app.capability("contacts.contact.get", { id: c.id }, who)).status, 404);
    assert.equal((await app.capability("contacts.contact.delete", { id: c.id, expectedVersion: 1 }, who)).status, 404);
  }
  assert.doesNotMatch(JSON.stringify(await ok("organization.member.list", {}, owner)), /taro@example.net|山田/i);
  assert.equal((await app.capability("contacts.contact.create", { contact: { name, birthday: { month: 2, day: 29, year: 2025 } } }, ada)).status, 400);
  let runs = await adaRuns();
  for (let tries = 0; tries < 150 && runs[0]?.state !== "done"; tries++) {
    if (runs[0]?.state === "failed") assert.fail(JSON.stringify(await ok("automation.run.get", { id: runs[0].id })));
    await delay(75); runs = await adaRuns();
  }
  assert.equal(runs.length, 1); assert.equal(runs[0].state, "done");
  assert.deepEqual((await ok("automation.run.get", { id: runs[0].id })).steps[0].outputValue, c);
  assert.deepEqual(await bobRuns(), []);
  const card = ["BEGIN:VCARD","VERSION:4.0","UID:upstream-A","FN:Taro Yamada","N:Yamada;Taro;;;","EMAIL:taro@example.net",
    "EMAIL:private@example.net","TEL;TYPE=cell:tel:+81-90-1234-5678","ADR;CC=JP:;;1 Main St;Tokyo;;100-0001;Japan","BDAY:--0229","END:VCARD"].join("\r\n");
  assert.equal((await app.capability("contacts.source.import", { vcard: card + "\nBEGIN:VCARD\nVERSION:4.0\nFN:Broken\nBDAY:--0230\nEND:VCARD" }, ada)).status, 400);
  assert.equal((await ok("contacts.contact.list")).contacts.length, 1);
  assert.deepEqual(await ok("contacts.source.import", { vcard: card }), { created: 1, existing: 0 });
  const [match] = await ok("contacts.contact.duplicates", { id: c.id });
  assert.deepEqual(match.reasons, ["email"]);
  const combined = await ok("contacts.contact.merge", { keep: c.id, keepVersion: 1, duplicate: match.duplicate.id, duplicateVersion: 1 });
  assert.equal(combined.id, c.id); assert.deepEqual(combined.name, name);
  assert.deepEqual(combined.emails, ["Taro@example.net", "private@example.net"]);
  assert.equal(combined.addresses.length, 2); assert.equal(combined.phones.length, 2);
  assert.ok(combined.sources.some((item: {id: string}) => item.id === "upstream-A"));
  assert.deepEqual(await ok("contacts.source.import", { vcard: card }), { created: 0, existing: 1 });
  assert.equal((await app.capability("contacts.contact.get", { id: match.duplicate.id }, ada)).status, 404);
  const edit = (value: string) => app.capability("contacts.contact.update", { id: c.id, expectedVersion: combined.version,
    contact: { ...details, name: { full: value } } }, ada);
  const concurrent = await Promise.all([edit("山田 甲"), edit("山田 乙")]);
  assert.deepEqual(concurrent.map(answer => answer.status).sort(), [200, 409]);
  const saved = await ok("contacts.contact.get", { id: c.id });
  assert.equal(saved.version, combined.version + 1);
  await ok("contacts.contact.delete", { id: c.id, expectedVersion: saved.version });
  assert.deepEqual((await ok("contacts.contact.list")).contacts, []);
  assert.deepEqual(await ok("admin.event.list", { type: "contacts.contact.created", limit: 1 }, owner), []);
  const ownEvents = await ok("workspace.event.list", { types: ["contacts.contact.merged"] });
  assert.equal(ownEvents.events.length, 1);
  for (const who of [bob, owner, other]) assert.deepEqual((await ok("workspace.event.list", { types: ["contacts.contact.merged"] }, who)).events, []);
  const entries = (await app.database.work.outbox.list({ workspace: "default", type: "contacts.contact.merged", limit: 10 })) as EventEnvelope[];
  assert.equal(entries[0].audience, "actor");
  assert.deepEqual(entries[0].data, { id: c.id, version: combined.version, removed: match.duplicate.id });
});

copilotScenario("a private contact starter that is waiting stops when its member becomes a guest", async (t, db) => {
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,contacts,automation" });
  const person = await app.person("Ada", "member");
  async function ok(id: string, input: object) {
    const answer = await app.capability(id, input, person);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  }
  const flow = await ok("automation.flow.create", { definition: {
    document: { dsl: flowDslVersion, namespace: "default", name: "contact-reminder", version: "1.0.0", title: "Follow up my new contact" },
    schedule: { on: { one: { with: { type: "contacts.contact.created" } } } },
    do: [{ pause: { wait: { seconds: 3 } } }, { finish: { set: { contact: "${ $workflow.input[0].data.id }" } } }],
  } });
  const revision = { id: flow.id, revision: flow.draftRevision };
  await ok("automation.flow.verify", revision);
  await ok("automation.flow.turnon", revision);
  await ok("contacts.contact.create", { contact: { name: { full: "Outside supplier" } } });
  async function running(state: string) {
    let last;
    for (let attempt = 0; attempt < 120; attempt++) {
      const records = await ok("automation.run.list", { format: "document", flow: flow.id });
      if (records[0]) last = await ok("automation.run.get", { id: records[0].id });
      if (last?.state === state || ["done", "failed", "cancelled"].includes(last?.state)) break;
      await delay(100);
    }
    assert.equal(last?.state, state, JSON.stringify(last));
    return last;
  }
  await running("waiting");
  await app.database.organization.putMember("default", "Ada", "guest", "active", "test", Date.now());
  assert.equal((await app.capability("contacts.contact.list", {}, person)).status, 403);
  const stopped = await running("failed");
  assert.equal(stopped.error.code, "forbidden");
  assert.ok(!stopped.steps.some((step: { name: string }) => step.name === "finish"));
  assert.deepEqual((await ok("workspace.event.list", { types: ["contacts.contact.created"] })).events, []);
});
