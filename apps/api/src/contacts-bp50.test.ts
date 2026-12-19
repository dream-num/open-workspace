import assert from "node:assert/strict";
import type { Contact, ContactLabel, DuplicatePair, OtherContact, SharedExternalContact } from "@open-workspace/contacts-server/repository";
import type { AddressBookCard, AddressBookEntry, DirectoryBrowseResult } from "@open-workspace/core/address-book";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer } from "./testing.ts";

copilotScenario("BP50: unified address-book port, BP51/BP25 visibility, Other contacts, shared external, labels, CSV/vCard & CardDAV", async (t, db) => {
  const app = await accountsServer(t, {
    ...db,
    WORKSPACE_TESTING: "1",
    WORKSPACE_MODULES: "admin,organization,directoryfixture,authorization,files,drive,calendar,contacts",
  });

  const ada = await app.person("Ada", "owner");
  const bob = await app.person("Bob", "member");
  const carol = await app.person("Carol", "member");
  const dave = await app.person("Dave", "member");
  const guest = await app.person("Guest", "guest");

  // Second organization for strict cross-org isolation tests.
  await app.organization("second-org", "Second Org");
  const otherAdmin = await app.person("OtherAdmin", "owner", "second-org");
  assert.equal((await app.call("PUT", "/workspace-api/session/workspace", { workspace: "second-org" }, otherAdmin)).status, 200);

  async function ok<T>(id: string, input: object = {}, who = ada): Promise<T> {
    const res = await app.capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  }

  /* ---- 1. Set up BP51 department tree + BP25 discoverable & hidden groups + agents ---- */
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales" }, ada);
  const east = await ok<{ id: string }>("organization.department.create", { name: "East", parentId: sales.id }, ada);

  await ok("organization.member.departments.set", { userId: "Ada", primaryDepartmentId: eng.id }, ada);
  await ok("organization.member.departments.set", { userId: "Bob", primaryDepartmentId: sales.id }, ada);
  await ok("organization.member.departments.set", { userId: "Carol", primaryDepartmentId: east.id }, ada);
  await ok("organization.member.departments.set", { userId: "Dave", primaryDepartmentId: eng.id }, ada);
  const picker = { activeOnly: true, department: eng.id, limit: 1 };
  const users = async (input: object) => (await ok<{ userId: string }[]>("organization.member.list", input)).map(person => person.userId);
  assert.deepEqual(await users(picker), ["Ada"]);
  assert.deepEqual(await users({ ...picker, offset: 1 }), ["Dave"]);
  assert.deepEqual(await users({ ...picker, query: "DAV" }), ["Dave"]);
  assert.deepEqual(await users({ ...picker, ids: ["Bob"] }), []);
  assert.deepEqual(await users({ ...picker, query: "%" }), []);
  await ok("organization.member.profile.update", { userId: "Carol", title: "Account Executive" }, ada);

  const openGroup = await ok<{ id: string }>("organization.group.create", { name: "All Hands", email: "allhands@example.com" }, ada);
  await ok("organization.group.member.add", { id: openGroup.id, kind: "user", member: "Carol" }, ada);
  await ok("organization.group.member.add", { id: openGroup.id, kind: "user", member: "Dave" }, ada);
  await ok("organization.group.member.add", { id: openGroup.id, kind: "user", member: "Bob" }, ada);

  const secretGroup = await ok<{ id: string }>("organization.group.create", { name: "Executive Secret", email: "exec@example.com" }, ada);
  await ok("organization.group.member.add", { id: secretGroup.id, kind: "user", member: "Ada" }, ada);
  await ok("organization.group.member.add", { id: secretGroup.id, kind: "user", member: "Dave" }, ada);
  await ok("organization.group.settings.update", { id: secretGroup.id, settings: { discoverable: false } }, ada);
  // Nest secretGroup inside openGroup to verify recursive group card member filtering (Finding 2).
  await ok("organization.group.member.add", { id: openGroup.id, kind: "group", member: secretGroup.id }, ada);

  // Add fixture agents for Carol and Dave (Finding 2 & Polish 1).
  await ok("directoryfixture.agent.add", { id: "agent-carol", name: "Carol Assistant", of: "Carol" }, ada);
  await ok("directoryfixture.agent.add", { id: "agent-dave", name: "Dave Assistant", of: "Dave" }, ada);

  /* ---- 2. Personal contacts, Labels & label resolution (HTTP + MCP) ---- */
  const vipLabel = await ok<ContactLabel>("contacts.label.create", { name: "VIP Partners", color: "#1a73e8" }, carol);
  assert.equal(vipLabel.name, "VIP Partners");
  assert.equal(vipLabel.contactCount, 0);
  assert.equal((await app.capability("contacts.label.create", { name: "vip partners" }, carol)).status, 409);

  const renamed = await ok<ContactLabel>("contacts.label.update", { id: vipLabel.id, name: "Key Partners" }, carol);
  assert.equal(renamed.name, "Key Partners");

  const membersList = await ok<{ userId: string; email?: string }[]>("organization.member.list", {}, ada);
  const bobEmail = membersList.find(m => m.userId === "Bob")?.email ?? "bob@example.com";
  const daveEmail = membersList.find(m => m.userId === "Dave")?.email ?? "dave@example.com";

  const partnerContact = await ok<Contact>("contacts.contact.create", {
    contact: {
      name: { full: "Elena Vendor" },
      emails: ["elena@partner.example"],
      phones: [{ value: "+1 415 555 0100", kind: "work" }],
      company: "Partner Co",
      title: "VP Partnerships",
      notes: "Quarterly review",
      labelIds: [vipLabel.id],
    },
  }, carol);
  assert.deepEqual(partnerContact.labelIds, [vipLabel.id]);
  assert.equal(partnerContact.company, "Partner Co");
  const edited = await ok<Contact>("contacts.contact.update", {
    id: partnerContact.id, expectedVersion: partnerContact.version,
    contact: {
      name: partnerContact.name, emails: partnerContact.emails, phones: partnerContact.phones,
      company: partnerContact.company, title: partnerContact.title, notes: "Annual review",
    },
  }, carol);
  assert.deepEqual(edited.labelIds, [vipLabel.id]);
  assert.deepEqual(edited, await ok<Contact>("contacts.contact.get", { id: edited.id }, carol));

  const internalContact = await ok<Contact>("contacts.contact.create", {
    contact: {
      name: { full: "Bob Colleague" },
      emails: [bobEmail],
    },
  }, carol);
  const daveContact = await ok<Contact>("contacts.contact.create", {
    contact: {
      name: { full: "Dave Engineer" },
      emails: [daveEmail],
    },
  }, carol);
  const afterAssign = await ok<ContactLabel>("contacts.label.assign", { labelId: vipLabel.id, add: [internalContact.id, daveContact.id] }, carol);
  assert.equal(afterAssign.contactCount, 3);

  const labeledList = await ok<{ contacts: Contact[] }>("contacts.contact.list", { labelId: vipLabel.id }, carol);
  assert.equal(labeledList.contacts.length, 3);

  // Under directoryVisibility = "everyone", label resolves matching org userIds (Bob & Dave).
  const resolvedLabel = await ok<{ label: { id: string; name: string }; emails: string[]; userIds: string[] }>(
    "contacts.label.resolve", { id: vipLabel.id }, carol,
  );
  assert.ok(resolvedLabel.emails.includes("elena@partner.example"));
  assert.ok(resolvedLabel.emails.includes(bobEmail));
  assert.ok(resolvedLabel.userIds.includes("Bob"));
  assert.ok(resolvedLabel.userIds.includes("Dave"));

  // Cross-user negative tests on Labels (Polish 5): Bob gets 404 on Carol's label and cannot assign Carol's contact to Bob's label.
  const bobLabel = await ok<ContactLabel>("contacts.label.create", { name: "Bob Label" }, bob);
  assert.equal((await app.capability("contacts.label.update", { id: vipLabel.id, name: "Hijack" }, bob)).status, 404);
  assert.equal((await app.capability("contacts.label.delete", { id: vipLabel.id }, bob)).status, 404);
  assert.equal((await app.capability("contacts.label.resolve", { id: vipLabel.id }, bob)).status, 404);
  assert.equal((await app.capability("contacts.label.assign", { labelId: vipLabel.id, add: [partnerContact.id] }, bob)).status, 404);
  assert.equal((await app.capability("contacts.label.assign", { labelId: bobLabel.id, add: [partnerContact.id] }, bob)).status, 404);

  /* ---- 3. Shared external contacts (admin-managed, dept-scoped enforcement even under default "everyone"!) ---- */
  assert.equal((await app.capability("contacts.external.create", {
    contact: { name: { full: "Blocked" }, emails: ["blocked@ext.example"] },
  }, carol)).status, 403);
  assert.equal((await app.capability("contacts.external.list", {}, guest)).status, 403);

  const orgExternal = await ok<SharedExternalContact>("contacts.external.create", {
    contact: {
      name: { full: "Acme Legal Counsel" },
      emails: ["counsel@acme-law.example"],
      phones: [{ value: "+1 212 555 0199", kind: "work" }],
      company: "Acme LLP",
      title: "General Counsel",
    },
  }, ada);
  const engOnlyExternal = await ok<SharedExternalContact>("contacts.external.create", {
    contact: {
      name: { full: "Cloud GPU Vendor" },
      emails: ["gpu@vendor.example"],
      company: "GPU Corp",
      departmentIds: [eng.id],
    },
  }, ada);

  // Finding 1: Under DEFAULT directoryVisibility = "everyone", engOnlyExternal MUST be hidden from Carol (/Sales/East)
  // across external.list, external.get (404), addressbook.search, addressbook.resolve, and source.export,
  // while visible to Engineering member Dave and Admin Ada!
  const carolExtDefault = await ok<{ contacts: SharedExternalContact[] }>("contacts.external.list", {}, carol);
  assert.ok(carolExtDefault.contacts.some(c => c.id === orgExternal.id), "Org-wide external visible to Carol");
  assert.equal(carolExtDefault.contacts.some(c => c.id === engOnlyExternal.id), false, "Eng-scoped external hidden from Carol under default directoryVisibility=everyone");
  assert.equal((await app.capability("contacts.external.get", { id: engOnlyExternal.id }, carol)).status, 404, "Eng-scoped external.get returns 404 for Carol under everyone");
  const carolAbDefault = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "GPU", sources: ["external"] }, carol);
  assert.equal(carolAbDefault.results.some(r => r.contactId === engOnlyExternal.id), false, "Eng-scoped external hidden in addressbook.search under everyone");
  const carolResolveDefault = await ok<{ entries: AddressBookCard[] }>("contacts.addressbook.resolve", { ids: [`external:${engOnlyExternal.id}`] }, carol);
  assert.equal(carolResolveDefault.entries.length, 0, "Eng-scoped external hidden in addressbook.resolve under everyone");
  const carolExportExtDefault = await ok<{ count: number; content: string }>("contacts.source.export", { format: "google_csv", scope: "external" }, carol);
  assert.equal(carolExportExtDefault.content.includes("Cloud GPU Vendor"), false, "Eng-scoped external hidden in source.export under everyone");

  // Engineering member Dave & Admin Ada DO see engOnlyExternal under default visibility!
  const daveExtDefault = await ok<{ contacts: SharedExternalContact[] }>("contacts.external.list", {}, dave);
  assert.ok(daveExtDefault.contacts.some(c => c.id === engOnlyExternal.id), "Engineering member Dave sees eng-scoped external");
  assert.equal((await ok<SharedExternalContact>("contacts.external.get", { id: engOnlyExternal.id }, dave)).id, engOnlyExternal.id);
  const adaExtDefault = await ok<{ contacts: SharedExternalContact[] }>("contacts.external.list", {}, ada);
  assert.ok(adaExtDefault.contacts.some(c => c.id === engOnlyExternal.id), "Admin Ada sees eng-scoped external");

  // Optimistic version check on update
  assert.equal((await app.capability("contacts.external.update", {
    id: orgExternal.id, expectedVersion: 99, contact: { name: { full: "Stale" } },
  }, ada)).status, 409);
  const updatedExternal = await ok<SharedExternalContact>("contacts.external.update", {
    id: orgExternal.id, expectedVersion: 1,
    contact: { name: { full: "Acme Legal Counsel" }, emails: ["counsel@acme-law.example"], company: "Acme LLP", title: "Senior Partner" },
  }, ada);
  assert.equal(updatedExternal.version, 2);
  assert.equal(updatedExternal.title, "Senior Partner");

  // Cross-org isolation on external contacts
  assert.deepEqual((await ok<{ contacts: SharedExternalContact[] }>("contacts.external.list", {}, otherAdmin)).contacts, []);
  assert.equal((await app.capability("contacts.external.get", { id: orgExternal.id }, otherAdmin)).status, 404);

  /* ---- 4. Other contacts: auto-capture via Drive share + promote/dismiss + cross-user isolation ---- */
  const folder = await ok<{ id: string }>("drive.folder.create", { name: "BP50 Shared Folder" }, carol);
  await ok("drive.access.grant", { id: folder.id, subject: { kind: "user", id: "Ada" }, role: "viewer" }, carol);
  const adaEmail = membersList.find(m => m.userId === "Ada")?.email ?? "ada@example.com";

  const carolOtherAfterDrive = await ok<{ contacts: OtherContact[]; autoCaptureEnabled: boolean }>("contacts.other.list", {}, carol);
  assert.equal(carolOtherAfterDrive.autoCaptureEnabled, true);
  assert.ok(carolOtherAfterDrive.contacts.some(o => o.email === adaEmail.toLowerCase()), "Drive share auto-captures Other contact");

  const mailOther = await ok<{ recorded: boolean; contact?: OtherContact }>("contacts.other.record", {
    email: "prospect@client.example", name: "Pat Prospect", source: "mail",
  }, carol);
  assert.equal(mailOther.recorded, true);
  assert.ok(mailOther.contact);

  // Cross-user negative tests on Other contacts (Polish 5): Bob gets 404 trying to promote or dismiss Carol's Other contacts.
  assert.equal((await app.capability("contacts.other.promote", { id: mailOther.contact!.id }, bob)).status, 404);
  assert.equal((await app.capability("contacts.other.dismiss", { id: mailOther.contact!.id }, bob)).status, 404);

  const promoted = await ok<Contact>("contacts.other.promote", { id: mailOther.contact!.id }, carol);
  assert.equal(promoted.name.full, "Pat Prospect");
  assert.deepEqual(promoted.emails, ["prospect@client.example"]);
  assert.ok(promoted.sources.some(s => s.provider === "other"));
  assert.equal((await ok<{ contacts: OtherContact[] }>("contacts.other.list", {}, carol)).contacts.some(o => o.email === "prospect@client.example"), false);

  const adaOther = carolOtherAfterDrive.contacts.find(o => o.email === adaEmail.toLowerCase())!;
  await ok("contacts.other.dismiss", { id: adaOther.id }, carol);
  const retryAda = await ok<{ recorded: boolean }>("contacts.other.record", { email: adaEmail, name: "Ada", source: "mail" }, carol);
  assert.equal(retryAda.recorded, false, "Dismissed Other contact must not reappear");

  await ok("admin.setting.change", { key: "contacts.otherContacts.autoCapture", value: false, expectedVersion: 0 }, ada);
  const blockedCapture = await ok<{ recorded: boolean }>("contacts.other.record", { email: "nope@disabled.example", name: "Nope", source: "mail" }, carol);
  assert.equal(blockedCapture.recorded, false);
  await ok("admin.setting.change", { key: "contacts.otherContacts.autoCapture", value: true, expectedVersion: 1 }, ada);

  const liveOther = await ok<{ recorded: boolean; contact?: OtherContact }>("contacts.other.record", {
    email: "recent@lead.example", name: "Riley Recent", source: "mail",
  }, carol);
  assert.equal(liveOther.recorded, true);

  /* ---- 5. Unified Address-Book Search + Resolve + BP51/BP25 Indirect Leak Prevention (Finding 2 & Polish 1) ---- */
  const unifiedEveryone = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "", limit: 50 }, carol);
  const sourcesSeen = new Set(unifiedEveryone.results.map(r => r.source));
  assert.ok(sourcesSeen.has("directory"));
  assert.ok(sourcesSeen.has("group"));
  assert.ok(sourcesSeen.has("contact"));
  assert.ok(sourcesSeen.has("other"));
  assert.ok(sourcesSeen.has("external"));
  assert.ok(sourcesSeen.has("label"));
  assert.ok(unifiedEveryone.results.some(r => r.source === "group" && r.id === openGroup.id));
  assert.equal(unifiedEveryone.results.some(r => r.source === "group" && r.id === secretGroup.id), false, "BP25 non-discoverable group hidden from Carol");

  // Finding 2a: Person card `.groups` MUST strip non-discoverable `secretGroup`!
  const adaCardAsCarol = await ok<{ entries: AddressBookCard[] }>("contacts.addressbook.resolve", { ids: ["Ada", openGroup.id] }, carol);
  const adaCard = adaCardAsCarol.entries.find(c => c.id === "Ada")!;
  assert.ok(adaCard);
  assert.equal(adaCard.groups?.some(g => g.id === secretGroup.id), false, "Non-discoverable secretGroup must not leak on Ada's person card");
  const openGroupCardEveryone = adaCardAsCarol.entries.find(c => c.id === openGroup.id)!;
  assert.ok(openGroupCardEveryone);
  assert.equal(openGroupCardEveryone.members?.some(m => m.kind === "group" && m.id === secretGroup.id), false, "Non-discoverable nested secretGroup must not leak inside openGroup.members");

  const adaSearch = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Executive", sources: ["group"] }, ada);
  assert.ok(adaSearch.results.some(r => r.id === secretGroup.id), "Admin Ada sees non-discoverable group");

  // Enforce BP51 directoryVisibility = own_and_descendants!
  await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "own_and_descendants", expectedVersion: 0 }, ada);

  const restrictedDir = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, carol);
  assert.equal(restrictedDir.directoryRestricted, true);
  assert.deepEqual(restrictedDir.entries.map(e => e.id), ["Carol"]);
  assert.equal(restrictedDir.departments.some(d => d.id === eng.id || d.id === sales.id), false);
  assert.equal((await app.capability("contacts.directory.list", { departmentId: eng.id }, carol)).status, 404);

  // Finding 2b: Group card `.members` MUST filter out hidden-department persons (Dave, Bob) and nested secretGroup!
  const restrictedResolve = await ok<{ entries: AddressBookCard[] }>(
    "contacts.addressbook.resolve",
    { ids: [openGroup.id, "agent-carol", "agent-dave", "Dave", `external:${engOnlyExternal.id}`] },
    carol,
  );
  const restrictedGroupCard = restrictedResolve.entries.find(c => c.id === openGroup.id)!;
  assert.ok(restrictedGroupCard, "Carol still sees openGroup she is a member of");
  assert.ok(restrictedGroupCard.members?.some(m => m.kind === "person" && m.id === "Carol"), "Carol sees herself in openGroup.members");
  assert.equal(restrictedGroupCard.members?.some(m => m.id === "Dave" || m.id === "Bob"), false, "Hidden-department members must not leak in openGroup.members");
  assert.equal(restrictedGroupCard.members?.some(m => m.id === secretGroup.id), false, "Hidden nested secretGroup must not leak in openGroup.members");

  // Finding 2c: Agent cards MUST drop agents of hidden-department owners (agent-dave), while keeping Carol's own agent!
  assert.ok(restrictedResolve.entries.some(c => c.id === "agent-carol"), "Carol resolves her own agent");
  assert.equal(restrictedResolve.entries.some(c => c.id === "agent-dave"), false, "Hidden-department owner's agent must not leak via resolve");
  assert.equal(restrictedResolve.entries.some(c => c.id === "Dave"), false);
  assert.equal(restrictedResolve.entries.some(c => c.id === `external:${engOnlyExternal.id}`), false);

  // Polish 1: Agent-only search (`sources: ["agent"]`, `kinds: ["agent"]`) returns Carol's own agent and hides Dave's agent!
  const agentOnlySearch = await ok<{ results: AddressBookEntry[] }>(
    "contacts.addressbook.search", { query: "Assistant", sources: ["agent"], kinds: ["agent"] }, carol,
  );
  assert.ok(agentOnlySearch.results.some(r => r.id === "agent-carol"), "Agent-only search must still return visible member's agent");
  assert.equal(agentOnlySearch.results.some(r => r.id === "agent-dave"), false, "Agent-only search must hide restricted member's agent");

  // Finding 2d: Label resolution (`membersByEmail`) MUST NOT act as an org-membership oracle for hidden-department members!
  const restrictedLabelResolve = await ok<{ emails: string[]; userIds: string[] }>("contacts.label.resolve", { id: vipLabel.id }, carol);
  assert.ok(restrictedLabelResolve.emails.includes(daveEmail), "Personal contact email stays in label emails");
  assert.equal(restrictedLabelResolve.userIds.includes("Dave"), false, "Hidden-department member Dave must not leak into label userIds");
  assert.equal(restrictedLabelResolve.userIds.includes("Bob"), false, "Hidden-department member Bob must not leak into label userIds");

  // MCP resolve enforces exact same BP51 rules!
  const carolApp = await app.app("Carol MCP", carol, {
    scope: "read",
    items: [{ type: "open_workspace_grant", actions: ["read"], resource: { kind: "contacts.list", id: "Carol" } }],
  });
  const mcpResolve = await app.mcp("tools/call", {
    name: "contacts_addressbook_resolve",
    arguments: { ids: [`contact:${partnerContact.id}`, `external:${orgExternal.id}`, `external:${engOnlyExternal.id}`, "Dave", "agent-dave", "Carol"] },
  }, carolApp.headers);
  assert.ok(!mcpResolve.body.result?.isError, JSON.stringify(mcpResolve.body));
  const resolvedCards = (JSON.parse(mcpResolve.body.result.content[0].text) as { entries: AddressBookCard[] }).entries;
  assert.ok(resolvedCards.some(c => c.id === `contact:${partnerContact.id}`));
  assert.ok(resolvedCards.some(c => c.id === `external:${orgExternal.id}`));
  assert.equal(resolvedCards.some(c => c.id === `external:${engOnlyExternal.id}`), false);
  assert.equal(resolvedCards.some(c => c.id === "Dave"), false);
  assert.equal(resolvedCards.some(c => c.id === "agent-dave"), false);

  // Guest gets 403 on directory.list and zero non-directory entries in addressbook.search
  assert.equal((await app.capability("contacts.directory.list", {}, guest)).status, 403);
  const guestAb = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "" }, guest);
  assert.equal(guestAb.results.some(r => r.source !== "directory"), false);

  // Restore directoryVisibility to everyone
  await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "everyone", expectedVersion: 1 }, ada);

  // BP50 Contacts Directory "and below" toggle (`includeDescendants` defaults to true; false returns direct members only).
  const salesWithDescendants = await ok<DirectoryBrowseResult>("contacts.directory.list", { departmentId: sales.id }, carol);
  assert.ok(salesWithDescendants.entries.some(e => e.id === "Bob"), "Direct member Bob appears in Sales with descendants");
  assert.ok(salesWithDescendants.entries.some(e => e.id === "Carol"), "Child-department member Carol appears in Sales with descendants");

  const salesDirectOnly = await ok<DirectoryBrowseResult>("contacts.directory.list", { departmentId: sales.id, includeDescendants: false }, carol);
  assert.ok(salesDirectOnly.entries.some(e => e.id === "Bob"), "Direct member Bob appears when includeDescendants=false");
  assert.equal(salesDirectOnly.entries.some(e => e.id === "Carol"), false, "Child-department member Carol is excluded when includeDescendants=false");

  /* ---- 6. Google CSV & Outlook CSV Import + Leading-Whitespace Formula-Safe Export + vCard Export ---- */
  const googleCsv = [
    "Name,Given Name,Family Name,Organization Name,Organization Title,Notes,Group Membership,E-mail 1 - Value,Phone 1 - Type,Phone 1 - Value",
    "Grace Hopper,Grace,Hopper,Navy,Rear Admiral,\" =HYPERLINK(\"\"http://evil.invalid\"\")\",* myContacts ::: Pioneers,grace@navy.example,Work,+1 202 555 0111",
    "Linus Torvalds,Linus,Torvalds,Linux Foundation,Creator,\"  +1+2 formula\",Pioneers,linus@kernel.example,Mobile,+1 503 555 0122",
  ].join("\r\n");

  const batch = { csv: googleCsv, departmentIds: [eng.id] };
  assert.equal((await app.capability("contacts.external.import", { ...batch, commit: true }, carol)).status, 403);
  const preview = await ok<{ pending: number; created: number }>("contacts.external.import", batch);
  assert.equal(preview.pending, 2);
  assert.equal(preview.created, 0);
  const importedShared = await ok<{ created: number }>("contacts.external.import", { ...batch, commit: true });
  assert.equal(importedShared.created, 2);
  const repeatedShared = await ok<{ created: number; existing: number }>("contacts.external.import", { ...batch, commit: true });
  assert.equal(repeatedShared.created, 0);
  assert.equal(repeatedShared.existing, 2);
  const sharedCsv = await ok<{ contacts: SharedExternalContact[] }>("contacts.external.list", { query: "grace@navy.example" });
  assert.deepEqual(sharedCsv.contacts[0]?.departmentIds, [eng.id]);

  const importedGoogle = await ok<{ format: string; created: number; existing: number; labelsCreated: number }>(
    "contacts.csv.import", { csv: googleCsv }, carol,
  );
  assert.equal(importedGoogle.format, "google_csv");
  assert.equal(importedGoogle.created, 2);
  assert.equal(importedGoogle.labelsCreated, 1);

  const repeatedCsv = await ok<{ created: number; existing: number }>("contacts.csv.import", { csv: googleCsv }, carol);
  assert.equal(repeatedCsv.created, 0);
  assert.equal(repeatedCsv.existing, 2);

  const outlookCsv = [
    "First Name,Last Name,Company,Job Title,E-mail Address,Mobile Phone,Categories",
    "Alan,Turing,Bletchley,Mathematician,alan@bletchley.example,+44 20 7946 0199,Pioneers",
  ].join("\r\n");
  const importedOutlook = await ok<{ format: string; created: number }>("contacts.csv.import", { csv: outlookCsv }, carol);
  assert.equal(importedOutlook.format, "outlook_csv");
  assert.equal(importedOutlook.created, 1);

  // Finding 3: Neutralize both direct and leading-whitespace formula payloads in CSV export!
  await ok<Contact>("contacts.contact.create", {
    contact: { name: { full: "Formula Tester" }, emails: ["formula@example.com"], notes: "\n=CMD|'calc'!A0" },
  }, carol);
  const exportedGoogle = await ok<{ format: string; count: number; content: string }>(
    "contacts.source.export", { format: "google_csv", scope: "all" }, carol,
  );
  assert.ok(exportedGoogle.content.includes("'=HYPERLINK("), "Formula '=' must be neutralized");
  assert.ok(exportedGoogle.content.includes("'+1+2 formula"), "Formula '+' must be neutralized");

  const exportedOutlook = await ok<{ format: string; count: number; content: string }>(
    "contacts.source.export", { format: "outlook_csv", scope: "all" }, carol,
  );
  assert.ok(exportedOutlook.content.includes("First Name,Middle Name,Last Name"));
  assert.ok(exportedOutlook.content.includes("'=HYPERLINK("));

  const exportedVcard = await ok<{ format: string; count: number; content: string }>(
    "contacts.source.export", { format: "vcard", scope: "all" }, carol,
  );
  assert.ok(exportedVcard.content.includes("BEGIN:VCARD"));
  assert.ok(exportedVcard.content.includes("VERSION:4.0"));
  assert.ok(exportedVcard.content.includes("FN:Grace Hopper"));

  // Merge & Fix duplicate detection across address book
  await ok<Contact>("contacts.contact.create", {
    contact: { name: { full: "Grace H." }, emails: ["grace@navy.example"] },
  }, carol);
  const allDups = await ok<{ pairs: DuplicatePair[] }>("contacts.contact.duplicates.all", {}, carol);
  assert.ok(allDups.pairs.some(p => p.reasons.includes("email")));

  // Deleting a label removes label while keeping contacts!
  await ok("contacts.label.delete", { id: vipLabel.id }, carol);
  const stillThere = await ok<Contact>("contacts.contact.get", { id: partnerContact.id }, carol);
  assert.equal(stillThere.id, partnerContact.id);
  assert.equal(stillThere.labelIds, undefined);

  /* ---- 7. Standards-Compliant CardDAV Client Harness + Security Hardening (Finding 4) ---- */
  const dav = (method: string, url: string, headers: Record<string, string> = {}, payload?: string) =>
    app.server.app.inject({ method: method as never, url, headers, ...(payload !== undefined ? { payload } : {}) });

  const wellKnown = await dav("GET", "/.well-known/carddav");
  assert.equal(wellKnown.statusCode, 301);
  assert.equal(wellKnown.headers.location, "/workspace-api/carddav/");

  const unauth = await dav("PROPFIND", "/workspace-api/carddav/");
  assert.equal(unauth.statusCode, 401);
  assert.match(String(unauth.headers["www-authenticate"] ?? ""), /Bearer/);

  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/", guest)).statusCode, 403);

  const opt = await dav("OPTIONS", "/workspace-api/carddav/", carol);
  assert.equal(opt.statusCode, 200);
  assert.match(String(opt.headers.dav ?? ""), /addressbook/);

  const rootProp = await dav("PROPFIND", "/workspace-api/carddav/", { ...carol, depth: "0" });
  assert.equal(rootProp.statusCode, 207);
  assert.match(rootProp.body, /\/workspace-api\/carddav\/principals\/Carol\//);

  const principalProp = await dav("PROPFIND", "/workspace-api/carddav/principals/Carol/", { ...carol, depth: "0" });
  assert.equal(principalProp.statusCode, 207);
  assert.match(principalProp.body, /\/workspace-api\/carddav\/addressbooks\/Carol\//);

  const homeProp = await dav("PROPFIND", "/workspace-api/carddav/addressbooks/Carol/", { ...carol, depth: "1" });
  assert.equal(homeProp.statusCode, 207);
  assert.match(homeProp.body, /\/workspace-api\/carddav\/addressbooks\/Carol\/contacts\//);
  assert.match(homeProp.body, /<CS:getctag>/);

  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/addressbooks/Carol/contacts/", { ...bob, depth: "1" })).statusCode, 403);
  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/addressbooks/Carol/contacts/", { ...otherAdmin, depth: "1" })).statusCode, 403);

  // Finding 4 negative tests: path traversal (`..`), `%2f`, control chars `%0d%0a`, malformed `%ZZ`, oversized multiget & body!
  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/principals/%ZZ/", carol)).statusCode, 400, "Malformed %ZZ in principal must return 400, not 500");
  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/addressbooks/%ZZ/", carol)).statusCode, 400);
  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/addressbooks/%ZZ/contacts/", carol)).statusCode, 400);
  assert.equal((await dav("REPORT", "/workspace-api/carddav/addressbooks/%ZZ/contacts/", carol, "<C:addressbook-query/>")).statusCode, 400);

  const davItemUrl = "/workspace-api/carddav/addressbooks/Carol/contacts/dav-sync-1.vcf";
  const vcardV1 = [
    "BEGIN:VCARD",
    "VERSION:4.0",
    "UID:dav-sync-1",
    "FN:CardDAV Sync Person",
    "EMAIL:sync@carddav.example",
    "TEL;TYPE=cell:+1 415 555 0188",
    "END:VCARD",
  ].join("\r\n");

  for (const badResource of ["..vcf", "%2e%2e.vcf", "bad%2fid.vcf", "bad%0d%0aid.vcf", "bad%22quote.vcf", "%ZZ.vcf"]) {
    const badUrl = `/workspace-api/carddav/addressbooks/Carol/contacts/${badResource}`;
    assert.equal((await dav("PUT", badUrl, { ...carol, "content-type": "text/vcard" }, vcardV1)).statusCode, 400, `PUT ${badResource} must return 400`);
    assert.equal((await dav("GET", badUrl, carol)).statusCode, 400, `GET ${badResource} must return 400`);
    assert.equal((await dav("DELETE", badUrl, carol)).statusCode, 400, `DELETE ${badResource} must return 400`);
  }

  // Oversized REPORT body (> 256 KiB) -> 413
  const hugeReport = `<C:addressbook-query>${"a".repeat(270_000)}</C:addressbook-query>`;
  assert.equal((await dav("REPORT", "/workspace-api/carddav/addressbooks/Carol/contacts/", { ...carol, "content-type": "application/xml" }, hugeReport)).statusCode, 413);

  // Oversized multiget fan-out (> 500 hrefs) -> 400
  const tooManyHrefs = Array.from({ length: 501 }, (_, i) => `<D:href>/workspace-api/carddav/addressbooks/Carol/contacts/c-${i}.vcf</D:href>`).join("");
  assert.equal((await dav("REPORT", "/workspace-api/carddav/addressbooks/Carol/contacts/", { ...carol, "content-type": "application/xml" },
    `<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${tooManyHrefs}</C:addressbook-multiget>`)).statusCode, 400);

  // Valid CardDAV CRUD + ETag + REPORT cycle
  const putNew = await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard; charset=utf-8", "if-none-match": "*" }, vcardV1);
  assert.equal(putNew.statusCode, 201, putNew.body);
  const etag1 = String(putNew.headers.etag ?? "");
  assert.ok(etag1.includes("v1"));

  assert.equal((await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard", "if-none-match": "*" }, vcardV1)).statusCode, 412);

  const get1 = await dav("GET", davItemUrl, carol);
  assert.equal(get1.statusCode, 200);
  assert.equal(get1.headers.etag, etag1);
  assert.match(get1.body, /FN:CardDAV Sync Person/);

  assert.equal((await dav("GET", davItemUrl, { ...carol, "if-none-match": etag1 })).statusCode, 304);
  const head1 = await dav("HEAD", davItemUrl, carol);
  assert.equal(head1.statusCode, 200);
  assert.equal(head1.headers.etag, etag1);

  const multiget = await dav(
    "REPORT",
    "/workspace-api/carddav/addressbooks/Carol/contacts/",
    { ...carol, "content-type": "application/xml; charset=utf-8" },
    `<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><D:prop><D:getetag/><C:address-data/></D:prop><D:href>${davItemUrl}</D:href><D:href>/workspace-api/carddav/addressbooks/Carol/contacts/%ZZ.vcf</D:href></C:addressbook-multiget>`,
  );
  assert.equal(multiget.statusCode, 207);
  assert.match(multiget.body, /CardDAV Sync Person/);
  assert.match(multiget.body, /404 Not Found/);

  const queryReport = await dav(
    "REPORT",
    "/workspace-api/carddav/addressbooks/Carol/contacts/",
    { ...carol, "content-type": "application/xml; charset=utf-8" },
    `<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><C:filter><C:prop-filter name="EMAIL"><C:text-match>sync@carddav.example</C:text-match></C:prop-filter></C:filter></C:addressbook-query>`,
  );
  assert.equal(queryReport.statusCode, 207);
  assert.match(queryReport.body, /dav-sync-1\.vcf/);

  const vcardV2 = vcardV1.replace("FN:CardDAV Sync Person", "FN:CardDAV Sync Updated");
  assert.equal((await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard", "if-match": '"stale-etag"' }, vcardV2)).statusCode, 412);

  const putUpdate = await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard", "if-match": etag1 }, vcardV2);
  assert.equal(putUpdate.statusCode, 204);
  const etag2 = String(putUpdate.headers.etag ?? "");
  assert.ok(etag2.includes("v2"));

  const syncedContact = await ok<Contact>("contacts.contact.get", { id: "dav-sync-1" }, carol);
  assert.equal(syncedContact.name.full, "CardDAV Sync Updated");
  assert.equal(syncedContact.version, 2);

  assert.equal((await dav("DELETE", davItemUrl, { ...carol, "if-match": etag1 })).statusCode, 412);
  assert.equal((await dav("DELETE", davItemUrl, { ...carol, "if-match": etag2 })).statusCode, 204);
  assert.equal((await dav("GET", davItemUrl, carol)).statusCode, 404);

  await ok("admin.setting.change", { key: "contacts.carddav.enabled", value: false, expectedVersion: 0 }, ada);
  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/", carol)).statusCode, 403);
  await ok("admin.setting.change", { key: "contacts.carddav.enabled", value: true, expectedVersion: 1 }, ada);

  await ok("contacts.external.delete", { id: updatedExternal.id, expectedVersion: updatedExternal.version }, ada);
  await ok("contacts.external.delete", { id: engOnlyExternal.id, expectedVersion: engOnlyExternal.version }, ada);
});
