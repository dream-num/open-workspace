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
    ["created", "deleted", "dismissed", "merged", "purged", "updated"].map(s => "contacts.contact." + s));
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

copilotScenario("BP50: a private, versioned selection moves to Trash, recovers or expires after 30 days", async (t, db) => {
  const day = 24 * 60 * 60 * 1000;
  let now = Date.now();
  const app = await accountsServer(t, { ...db, WORKSPACE_MODULES: "organization,authorization,contacts" }, undefined, { clock: () => now });
  const ada = await app.person("Ada", "member", "default", 32 * day);
  const bob = await app.person("Bob", "member", "default", 32 * day);
  async function ok(id: string, input: object = {}, who = ada) {
    const response = await app.capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  }
  const ref = ({ id, version }: { id: string; version: number }) => ({ id, version });
  const keepLabel = await ok("contacts.label.create", { name: "Customers" });
  const retiredLabel = await ok("contacts.label.create", { name: "Last year" });
  const extraFields = [{ label: "Office", value: "North" }];
  const first = await ok("contacts.contact.create", {
    contact: { name: { full: "Alex Lee" }, starred: true, extraFields, labelIds: [keepLabel.id, retiredLabel.id] },
  });
  const second = await ok("contacts.contact.create", { contact: { name: { full: "Sam Lee" } } });
  const contacts = [ref(first), ref(second)];
  const stale = await app.capability("contacts.contact.trash", { contacts: [ref(first), { id: second.id, version: second.version + 1 }] }, ada);
  assert.equal(stale.status, 409);
  assert.equal((await ok("contacts.contact.list")).contacts.length, 2);
  assert.deepEqual(await ok("contacts.trash.list"), []);
  assert.deepEqual((await ok("workspace.event.list", { types: ["contacts.contact.deleted"] })).events, []);
  assert.equal((await app.capability("contacts.contact.trash", { contacts: [ref(first), ref(first)] }, ada)).status, 400);
  await ok("contacts.contact.trash", { contacts });
  assert.deepEqual((await ok("contacts.contact.list")).contacts, []);
  const trash = await ok("contacts.trash.list");
  assert.deepEqual(trash.map((row: { contact: { id: string } }) => row.contact.id).sort(), contacts.map(row => row.id).sort());
  assert.ok(trash.every((row: { reason: string; deletedAt: number }) => row.reason === "deleted" && row.deletedAt === now));
  assert.deepEqual(await ok("contacts.trash.list", {}, bob), []);
  assert.equal((await app.capability("contacts.trash.change", { contacts, action: "recover" }, bob)).status, 409);
  const program = await app.app("Contact recovery", ada, {
    scope: "read",
    items: [{ type: "open_workspace_grant", actions: ["read"], resource: { kind: "contacts.list", id: "Ada" } }],
  });
  const result = await app.mcp("tools/call", { name: "contacts_trash_list", arguments: {} }, program.headers);
  assert.ok(!result.body.result?.isError, JSON.stringify(result.body));
  assert.deepEqual(JSON.parse(result.body.result.content[0].text), trash);
  const denied = await app.mcp("tools/call", { name: "contacts_trash_change", arguments: { contacts, action: "purge" } }, program.headers);
  assert.ok(denied.body.result?.isError || denied.body.error);
  await ok("contacts.label.delete", { id: retiredLabel.id });
  await ok("contacts.trash.change", { contacts: [ref(first)], action: "undo" });
  const recovered = await ok("contacts.contact.get", { id: first.id });
  assert.ok(recovered.version > first.version);
  assert.equal(recovered.starred, true);
  assert.deepEqual(recovered.extraFields, extraFields);
  assert.deepEqual(recovered.sources, first.sources);
  assert.deepEqual(recovered.labelIds, [keepLabel.id]);
  assert.equal((await app.capability("contacts.contact.delete", { id: first.id, expectedVersion: first.version }, ada)).status, 409);
  await ok("contacts.trash.change", { contacts: [ref(second)], action: "purge" });
  assert.equal((await app.capability("contacts.trash.change", { contacts: [ref(second)], action: "recover" }, ada)).status, 409);
  const card = ["BEGIN:VCARD", "VERSION:4.0", "UID:phone", "FN:Alex Lee", "TEL:+12025550131", "END:VCARD"].join("\r\n");
  const url = `/workspace-api/carddav/addressbooks/Ada/contacts/${first.id}.vcf`;
  const davHeaders = { ...ada, "content-type": "text/vcard" };
  const put = await app.call("PUT", url, card, { ...davHeaders, "if-match": `"${first.id}-v${recovered.version}"` });
  assert.equal(put.status, 204);
  const synced = await ok("contacts.contact.get", { id: first.id });
  assert.equal(synced.starred, true);
  assert.deepEqual(synced.extraFields, extraFields);
  assert.equal((await app.call("DELETE", url, undefined, { ...ada, "if-match": String(put.headers.etag) })).status, 204);
  assert.equal((await app.call("PUT", url, card, { ...davHeaders, "if-none-match": "*" })).status, 409);
  now += 30 * day - 1;
  assert.equal((await ok("contacts.trash.list")).length, 1);
  now++;
  assert.deepEqual(await ok("contacts.trash.list"), []);
  assert.equal((await app.capability("contacts.trash.change", { contacts: [ref(synced)], action: "recover" }, ada)).status, 409);
});

copilotScenario("BP50: dismissed suggestions stay hidden and undoing a selected merge protects later edits", async (t, db) => {
  const app = await accountsServer(t, { ...db, WORKSPACE_MODULES: "organization,authorization,contacts" });
  const ada = await app.person("Ada", "member");
  async function ok(id: string, input: object = {}) {
    const response = await app.capability(id, input, ada);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  }
  const ref = ({ id, version }: { id: string; version: number }) => ({ id, version });
  const create = (full: string, email: string) => ok("contacts.contact.create", { contact: { name: { full }, emails: [email] } });
  const a = await create("Jordan Lee", "jordan@example.net");
  const b = await create("Jordan Lee", "ops@example.net");
  const c = await create("Records desk", "records@example.net");
  assert.equal((await ok("contacts.contact.duplicates.all")).pairs.length, 1);
  const editor = await app.app("Suggestion review", ada, {
    scope: "read write",
    items: [{ type: "open_workspace_grant", actions: ["read", "edit"], resource: { kind: "contacts.list", id: "Ada" } }],
  });
  const dismissed = await app.mcp("tools/call", { name: "contacts_duplicates_dismiss", arguments: { contacts: [ref(b), ref(a)] } }, editor.headers);
  assert.ok(!dismissed.body.result?.isError, JSON.stringify(dismissed.body));
  assert.equal(JSON.parse(dismissed.body.result.content[0].text).id, b.id);
  assert.deepEqual((await ok("contacts.contact.duplicates.all")).pairs, []);
  assert.deepEqual(await ok("contacts.contact.duplicates", { id: a.id }), []);
  const groups = [[ref(a), ref(b), ref(c)]];
  const invalidGroup = [[ref(a), ref(b), { id: c.id, version: c.version + 1 }]];
  assert.equal((await app.capability("contacts.contact.combine", { groups: invalidGroup }, ada)).status, 409);
  assert.deepEqual(await ok("contacts.trash.list"), []);
  assert.deepEqual(await ok("contacts.contact.get", { id: a.id }), a);
  const merged = (await ok("contacts.contact.combine", { groups })).contacts[0];
  assert.deepEqual(merged.emails, [...a.emails, ...b.emails, ...c.emails]);
  const trash = await ok("contacts.trash.list");
  assert.equal(trash.length, 2);
  assert.ok(trash.every((row: { reason: string }) => row.reason === "merged"));
  await ok("contacts.trash.change", { contacts: [ref(c), ref(b)], action: "undo" });
  const restoredA = await ok("contacts.contact.get", { id: a.id });
  const restoredB = await ok("contacts.contact.get", { id: b.id });
  const restoredC = await ok("contacts.contact.get", { id: c.id });
  for (const [original, restored] of [[a, restoredA], [b, restoredB], [c, restoredC]]) {
    assert.deepEqual(restored.emails, original.emails);
    assert.deepEqual(restored.sources, original.sources);
    assert.ok(restored.version > original.version);
  }
  const again = (await ok("contacts.contact.combine", { groups: [[ref(restoredA), ref(restoredC)]] })).contacts[0];
  const current = await ok("contacts.contact.update", { id: a.id, expectedVersion: again.version, contact: { name: { full: "Later edit" } } });
  assert.equal((await app.capability("contacts.trash.change", { contacts: [ref(restoredC)], action: "undo" }, ada)).status, 409);
  assert.deepEqual(await ok("contacts.contact.get", { id: a.id }), current);
  assert.equal((await ok("contacts.trash.list")).length, 1);
  await ok("contacts.trash.change", { contacts: [ref(restoredC)], action: "recover" });
  assert.deepEqual(await ok("contacts.contact.get", { id: a.id }), current);
  assert.deepEqual((await ok("contacts.contact.get", { id: c.id })).emails, c.emails);
});

copilotScenario("Contacts count, default frequent contacts and hiding a contact to Other contacts over HTTP and MCP", async (t, db) => {
  const app = await accountsServer(t, { ...db, WORKSPACE_MODULES: "organization,authorization,contacts" });
  const ada = await app.person("Ada", "member");
  async function ok(id: string, input: object = {}) {
    const response = await app.capability(id, input, ada);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  }

  const vip = await ok("contacts.label.create", { name: "VIP" });
  const alice = await ok("contacts.contact.create", {
    contact: {
      name: { full: "Alice Chen" },
      emails: ["alice@example.net"],
      phones: [{ value: "+1 415 555 0101" }],
      company: "Acme Corp",
      title: "Product Lead",
      labelIds: [vip.id],
      starred: true,
    },
  });
  const phoneOnly = await ok("contacts.contact.create", {
    contact: {
      name: { full: "Bob Lin" },
      phones: [{ value: "+1 415 555 0102" }],
    },
  });

  // Contact list reports total count even when limited to one row.
  const paged = await ok("contacts.contact.list", { limit: 1 });
  assert.equal(paged.contacts.length, 1);
  assert.equal(paged.total, 2);

  // Frequently contacted defaults to My Contacts information even with zero recorded interactions.
  const frequent = await ok("contacts.frequent.list", {});
  assert.equal(frequent.length, 2);
  assert.equal(frequent[0].id, alice.id);
  assert.equal(frequent[0].saved, true);
  assert.equal(frequent[0].email, "alice@example.net");
  assert.equal(frequent[0].phone, "+1 415 555 0101");
  assert.equal(frequent[0].company, "Acme Corp");
  assert.equal(frequent[0].title, "Product Lead");
  assert.deepEqual(frequent[0].labelIds, [vip.id]);
  assert.equal(frequent[0].starred, true);
  assert.equal(frequent[1].id, phoneOnly.id);

  // Hiding via HTTP moves the contact out of My contacts and into Other contacts.
  const hidden = await ok("contacts.contact.hide", { id: alice.id, expectedVersion: alice.version });
  assert.equal(hidden.id, alice.id);
  assert.equal(hidden.other.email, "alice@example.net");
  assert.equal(hidden.other.name, "Alice Chen");
  assert.equal((await ok("contacts.contact.list", {})).total, 1);
  const othersAfterAlice = await ok("contacts.other.list", {});
  assert.equal(othersAfterAlice.contacts.length, 1);
  assert.equal(othersAfterAlice.contacts[0].email, "alice@example.net");

  // Hiding an email-less contact via MCP also moves it cleanly without exposing internal keys, and promoting restores it.
  const editor = await app.app("Contact organizer", ada, {
    scope: "read write",
    items: [{ type: "open_workspace_grant", actions: ["read", "edit", "delete"], resource: { kind: "contacts.list", id: "Ada" } }],
  });
  const firstHide = await app.mcp("tools/call", {
    name: "contacts_contact_hide",
    arguments: { id: phoneOnly.id, expectedVersion: phoneOnly.version },
  }, editor.headers);
  const requestId = firstHide.body.result?.structuredContent?.detail?.request?.id;
  assert.ok(requestId, JSON.stringify(firstHide.body));
  await ok("workspace.request.decide", { id: requestId, decision: "approve" });
  const mcpHide = await app.mcp("tools/call", {
    name: "contacts_contact_hide",
    arguments: { id: phoneOnly.id, expectedVersion: phoneOnly.version },
  }, editor.headers);
  assert.ok(!mcpHide.body.result?.isError, JSON.stringify(mcpHide.body));
  const hiddenPhoneOnly = JSON.parse(mcpHide.body.result.content[0].text);
  assert.equal(hiddenPhoneOnly.id, phoneOnly.id);
  assert.equal(hiddenPhoneOnly.other.email, "");
  assert.equal(hiddenPhoneOnly.other.phone, "+1 415 555 0102");
  assert.equal((await ok("contacts.contact.list", {})).total, 0);

  const promoted = await ok("contacts.other.promote", { id: hiddenPhoneOnly.other.id });
  assert.equal(promoted.name.full, "Bob Lin");
  assert.deepEqual(promoted.emails, []);
  assert.equal(promoted.phones[0]?.value, "+1 415 555 0102");
  assert.equal((await ok("contacts.contact.list", {})).total, 1);
});
