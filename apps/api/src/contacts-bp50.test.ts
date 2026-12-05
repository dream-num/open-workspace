import assert from "node:assert/strict";
import type { Contact, ContactLabel, DuplicatePair, OtherContact, SharedExternalContact } from "@open-workspace/contacts-server/repository";
import type { AddressBookCard, AddressBookEntry, DirectoryBrowseResult } from "@open-workspace/core/address-book";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer } from "./testing.ts";

copilotScenario("BP50: unified address-book port, BP51/BP25 visibility, Other contacts, shared external, labels, CSV/vCard & CardDAV", async (t, db) => {
  const app = await accountsServer(t, {
    ...db,
    WORKSPACE_TESTING: "1",
    WORKSPACE_MODULES: "admin,organization,authorization,files,drive,calendar,contacts",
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

  /* ---- 1. Set up BP51 department tree + BP25 discoverable & hidden groups ---- */
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales" }, ada);
  const east = await ok<{ id: string }>("organization.department.create", { name: "East", parentId: sales.id }, ada);

  await ok("organization.member.departments.set", { userId: "Ada", primaryDepartmentId: eng.id }, ada);
  await ok("organization.member.departments.set", { userId: "Bob", primaryDepartmentId: sales.id }, ada);
  await ok("organization.member.departments.set", { userId: "Carol", primaryDepartmentId: east.id }, ada);
  await ok("organization.member.departments.set", { userId: "Dave", primaryDepartmentId: eng.id }, ada);
  await ok("organization.member.profile.update", { userId: "Carol", title: "Account Executive" }, ada);

  const openGroup = await ok<{ id: string }>("organization.group.create", { name: "All Hands", email: "allhands@example.com" }, ada);
  const secretGroup = await ok<{ id: string }>("organization.group.create", { name: "Executive Secret", email: "exec@example.com" }, ada);
  await ok("organization.group.member.add", { id: secretGroup.id, kind: "user", member: "Ada" }, ada);
  await ok("organization.group.settings.update", { id: secretGroup.id, settings: { discoverable: false } }, ada);

  /* ---- 2. Personal contacts, Labels & label resolution (HTTP + MCP) ---- */
  const vipLabel = await ok<ContactLabel>("contacts.label.create", { name: "VIP Partners", color: "#1a73e8" }, carol);
  assert.equal(vipLabel.name, "VIP Partners");
  assert.equal(vipLabel.contactCount, 0);
  assert.equal((await app.capability("contacts.label.create", { name: "vip partners" }, carol)).status, 409);

  const renamed = await ok<ContactLabel>("contacts.label.update", { id: vipLabel.id, name: "Key Partners" }, carol);
  assert.equal(renamed.name, "Key Partners");

  // Create two personal contacts: one matching org member Carol's colleague Bob by email, one external partner.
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

  const internalContact = await ok<Contact>("contacts.contact.create", {
    contact: {
      name: { full: "Bob Colleague" },
      emails: [bobEmail],
    },
  }, carol);
  const afterAssign = await ok<ContactLabel>("contacts.label.assign", { labelId: vipLabel.id, add: [internalContact.id] }, carol);
  assert.equal(afterAssign.contactCount, 2);

  // Filter personal contacts by labelId
  const labeledList = await ok<{ contacts: Contact[] }>("contacts.contact.list", { labelId: vipLabel.id }, carol);
  assert.equal(labeledList.contacts.length, 2);

  // Resolve label expands to BOTH emails AND matching workspace member userIds!
  const resolvedLabel = await ok<{ label: { id: string; name: string }; emails: string[]; userIds: string[] }>(
    "contacts.label.resolve", { id: vipLabel.id }, carol,
  );
  assert.ok(resolvedLabel.emails.includes("elena@partner.example"));
  assert.ok(resolvedLabel.emails.includes(bobEmail));
  assert.ok(resolvedLabel.userIds.includes("Bob"));

  /* ---- 3. Shared external contacts (admin-managed, dept-scoped visibility) ---- */
  // Non-admin member cannot create shared external contact!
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

  // Cross-org cannot see Org A's shared external contacts
  assert.deepEqual((await ok<{ contacts: SharedExternalContact[] }>("contacts.external.list", {}, otherAdmin)).contacts, []);
  assert.equal((await app.capability("contacts.external.get", { id: orgExternal.id }, otherAdmin)).status, 404);

  /* ---- 4. Other contacts: auto-capture via Drive share + Calendar invite + promote/dismiss ---- */
  // Share a Drive folder from Carol to Dave -> auto-captures Dave into Carol's Other contacts!
  const folder = await ok<{ id: string }>("drive.folder.create", { name: "BP50 Shared Folder" }, carol);
  await ok("drive.access.grant", { id: folder.id, subject: { kind: "user", id: "Dave" }, role: "viewer" }, carol);

  const carolOtherAfterDrive = await ok<{ contacts: OtherContact[]; autoCaptureEnabled: boolean }>("contacts.other.list", {}, carol);
  assert.equal(carolOtherAfterDrive.autoCaptureEnabled, true);
  assert.ok(carolOtherAfterDrive.contacts.some(o => o.email === daveEmail.toLowerCase()), "Drive share must auto-capture Other contact");

  // Record a manual/mail interaction, dismiss one, promote one
  const mailOther = await ok<{ recorded: boolean; contact?: OtherContact }>("contacts.other.record", {
    email: "prospect@client.example", name: "Pat Prospect", source: "mail",
  }, carol);
  assert.equal(mailOther.recorded, true);
  assert.ok(mailOther.contact);

  const promoted = await ok<Contact>("contacts.other.promote", { id: mailOther.contact!.id }, carol);
  assert.equal(promoted.name.full, "Pat Prospect");
  assert.deepEqual(promoted.emails, ["prospect@client.example"]);
  assert.ok(promoted.sources.some(s => s.provider === "other"));
  // Promoted entry is removed from Other contacts
  assert.equal((await ok<{ contacts: OtherContact[] }>("contacts.other.list", {}, carol)).contacts.some(o => o.email === "prospect@client.example"), false);

  // Dismiss Dave's other contact entry -> stays hidden even if re-recorded!
  const daveOther = carolOtherAfterDrive.contacts.find(o => o.email === daveEmail.toLowerCase())!;
  await ok("contacts.other.dismiss", { id: daveOther.id }, carol);
  const retryDave = await ok<{ recorded: boolean }>("contacts.other.record", { email: daveEmail, name: "Dave", source: "mail" }, carol);
  assert.equal(retryDave.recorded, false, "Dismissed Other contact must not reappear");

  // Turning off contacts.otherContacts.autoCapture stops automatic capture
  await ok("admin.setting.change", { key: "contacts.otherContacts.autoCapture", value: false, expectedVersion: 0 }, ada);
  const blockedCapture = await ok<{ recorded: boolean }>("contacts.other.record", { email: "nope@disabled.example", name: "Nope", source: "mail" }, carol);
  assert.equal(blockedCapture.recorded, false);
  await ok("admin.setting.change", { key: "contacts.otherContacts.autoCapture", value: true, expectedVersion: 1 }, ada);

  // Re-add one live Other contact for PeoplePicker aggregation test
  const liveOther = await ok<{ recorded: boolean; contact?: OtherContact }>("contacts.other.record", {
    email: "recent@lead.example", name: "Riley Recent", source: "mail",
  }, carol);
  assert.equal(liveOther.recorded, true);

  /* ---- 5. Unified Address-Book Search + Resolve + BP51/BP25 Visibility Enforcement ---- */
  // Under directoryVisibility = "everyone": Carol sees Directory, discoverable group, contacts, other, external, labels,
  // but NEVER sees non-discoverable BP25 group "Executive Secret"!
  const unifiedEveryone = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "", limit: 50 }, carol);
  const sourcesSeen = new Set(unifiedEveryone.results.map(r => r.source));
  assert.ok(sourcesSeen.has("directory"), "includes directory");
  assert.ok(sourcesSeen.has("group"), "includes discoverable group");
  assert.ok(sourcesSeen.has("contact"), "includes personal contact");
  assert.ok(sourcesSeen.has("other"), "includes other contact");
  assert.ok(sourcesSeen.has("external"), "includes shared external contact");
  assert.ok(sourcesSeen.has("label"), "includes personal label");
  assert.ok(unifiedEveryone.results.some(r => r.source === "group" && r.id === openGroup.id));
  assert.equal(unifiedEveryone.results.some(r => r.source === "group" && r.id === secretGroup.id), false, "BP25 non-discoverable group must be hidden from non-member Carol");

  // Admin Ada DOES see secretGroup!
  const adaSearch = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Executive", sources: ["group"] }, ada);
  assert.ok(adaSearch.results.some(r => r.id === secretGroup.id), "Admin Ada sees non-discoverable group");

  // Enforce BP51 directoryVisibility = own_and_descendants!
  await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "own_and_descendants", expectedVersion: 0 }, ada);

  // Carol is in /Sales/East -> Directory browse & addressBook search MUST NOT leak Engineering members (Ada, Dave),
  // parent Sales member (Bob), Engineering department, or Engineering-scoped external contact!
  const restrictedDir = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, carol);
  assert.equal(restrictedDir.directoryRestricted, true);
  assert.deepEqual(restrictedDir.entries.map(e => e.id), ["Carol"], "Restricted directory only shows Carol in /Sales/East");
  assert.equal(restrictedDir.departments.some(d => d.id === eng.id || d.id === sales.id), false, "Hidden departments omitted");
  assert.equal((await app.capability("contacts.directory.list", { departmentId: eng.id }, carol)).status, 404, "Hidden department filter returns 404");

  const restrictedAb = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "", limit: 50 }, carol);
  assert.equal(restrictedAb.results.some(r => r.source === "directory" && (r.id === "Dave" || r.id === "Bob")), false, "Hidden-dept members must not appear in addressbook.search");
  assert.equal(restrictedAb.results.some(r => r.source === "external" && r.contactId === engOnlyExternal.id), false, "Hidden-dept external contact must not appear in addressbook.search");
  assert.ok(restrictedAb.results.some(r => r.source === "external" && r.contactId === orgExternal.id), "Org-wide external contact remains visible");
  assert.equal((await app.capability("contacts.external.get", { id: engOnlyExternal.id }, carol)).status, 404, "Hidden-dept external contact returns 404 on direct get");

  // Resolve over MCP respects the exact same BP51 rules!
  const carolApp = await app.app("Carol MCP", carol, {
    scope: "read",
    items: [{ type: "open_workspace_grant", actions: ["read"], resource: { kind: "contacts.list", id: "Carol" } }],
  });
  const mcpResolve = await app.mcp("tools/call", {
    name: "contacts_addressbook_resolve",
    arguments: { ids: [`contact:${partnerContact.id}`, `external:${orgExternal.id}`, `external:${engOnlyExternal.id}`, "Dave", "Carol"] },
  }, carolApp.headers);
  assert.ok(!mcpResolve.body.result?.isError, JSON.stringify(mcpResolve.body));
  const resolvedCards = (JSON.parse(mcpResolve.body.result.content[0].text) as { entries: AddressBookCard[] }).entries;
  assert.ok(resolvedCards.some(c => c.id === `contact:${partnerContact.id}`));
  assert.ok(resolvedCards.some(c => c.id === `external:${orgExternal.id}`));
  assert.equal(resolvedCards.some(c => c.id === `external:${engOnlyExternal.id}`), false, "MCP resolve must hide restricted external contact");
  assert.equal(resolvedCards.some(c => c.id === "Dave"), false, "MCP resolve must hide restricted directory member");

  // Guest gets 403 on directory.list and zero contacts/groups/externals in addressbook.search
  assert.equal((await app.capability("contacts.directory.list", {}, guest)).status, 403);
  const guestAb = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "" }, guest);
  assert.equal(guestAb.results.some(r => r.source !== "directory"), false, "Guest never sees contacts, other, external, groups or labels");

  // Restore directoryVisibility to everyone
  await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "everyone", expectedVersion: 1 }, ada);

  /* ---- 6. Google CSV & Outlook CSV Import + Formula-Injection-Safe Export + vCard Export ---- */
  const googleCsv = [
    "Name,Given Name,Family Name,Organization Name,Organization Title,Notes,Group Membership,E-mail 1 - Value,Phone 1 - Type,Phone 1 - Value",
    "Grace Hopper,Grace,Hopper,Navy,Rear Admiral,=HYPERLINK(\"http://evil.invalid\"),* myContacts ::: Pioneers,grace@navy.example,Work,+1 202 555 0111",
    "Linus Torvalds,Linus,Torvalds,Linux Foundation,Creator,+1+2 formula,Pioneers,linus@kernel.example,Mobile,+1 503 555 0122",
  ].join("\r\n");

  const importedGoogle = await ok<{ format: string; created: number; existing: number; labelsCreated: number }>(
    "contacts.csv.import", { csv: googleCsv }, carol,
  );
  assert.equal(importedGoogle.format, "google_csv");
  assert.equal(importedGoogle.created, 2);
  assert.equal(importedGoogle.labelsCreated, 1);

  // Repeating identical CSV import skips duplicates
  const repeatedCsv = await ok<{ created: number; existing: number }>("contacts.csv.import", { csv: googleCsv }, carol);
  assert.equal(repeatedCsv.created, 0);
  assert.equal(repeatedCsv.existing, 2);

  // Outlook CSV import
  const outlookCsv = [
    "First Name,Last Name,Company,Job Title,E-mail Address,Mobile Phone,Categories",
    "Alan,Turing,Bletchley,Mathematician,alan@bletchley.example,+44 20 7946 0199,Pioneers",
  ].join("\r\n");
  const importedOutlook = await ok<{ format: string; created: number }>("contacts.csv.import", { csv: outlookCsv }, carol);
  assert.equal(importedOutlook.format, "outlook_csv");
  assert.equal(importedOutlook.created, 1);

  // Export Google CSV -> MUST neutralize CSV formula injection (`=`, `+`) with leading apostrophe!
  const exportedGoogle = await ok<{ format: string; count: number; content: string }>(
    "contacts.source.export", { format: "google_csv", scope: "all" }, carol,
  );
  assert.ok(exportedGoogle.count >= 5);
  assert.ok(exportedGoogle.content.includes("'=HYPERLINK("), "Formula '=' must be neutralized in CSV export");
  assert.ok(exportedGoogle.content.includes("'+1+2 formula"), "Formula '+' must be neutralized in CSV export");

  // Export Outlook CSV & vCard 4.0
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
  assert.ok(exportedVcard.content.includes("ORG:Navy"));

  // Merge & Fix duplicate detection across address book
  await ok<Contact>("contacts.contact.create", {
    contact: { name: { full: "Grace H." }, emails: ["grace@navy.example"] },
  }, carol);
  const allDups = await ok<{ pairs: DuplicatePair[] }>("contacts.contact.duplicates.all", {}, carol);
  assert.ok(allDups.pairs.some(p => p.reasons.includes("email")), "Merge & Fix detects duplicate pair across book");

  // Deleting a label removes label while keeping contacts!
  await ok("contacts.label.delete", { id: vipLabel.id }, carol);
  const stillThere = await ok<Contact>("contacts.contact.get", { id: partnerContact.id }, carol);
  assert.equal(stillThere.id, partnerContact.id);
  assert.equal(stillThere.labelIds, undefined);

  /* ---- 7. Standards-Compliant CardDAV Client Harness ---- */
  const dav = (method: string, url: string, headers: Record<string, string> = {}, payload?: string) =>
    app.server.app.inject({ method: method as never, url, headers, ...(payload !== undefined ? { payload } : {}) });

  // Well-known redirect
  const wellKnown = await dav("GET", "/.well-known/carddav");
  assert.equal(wellKnown.statusCode, 301);
  assert.equal(wellKnown.headers.location, "/workspace-api/carddav/");

  // Unauthenticated PROPFIND -> 401 with WWW-Authenticate
  const unauth = await dav("PROPFIND", "/workspace-api/carddav/");
  assert.equal(unauth.statusCode, 401);
  assert.match(String(unauth.headers["www-authenticate"] ?? ""), /Bearer/);

  // Guest PROPFIND -> 403
  const guestDav = await dav("PROPFIND", "/workspace-api/carddav/", guest);
  assert.equal(guestDav.statusCode, 403);

  // OPTIONS -> DAV header includes addressbook
  const opt = await dav("OPTIONS", "/workspace-api/carddav/", carol);
  assert.equal(opt.statusCode, 200);
  assert.match(String(opt.headers.dav ?? ""), /addressbook/);

  // Discovery chain: root -> principal -> home-set -> contacts collection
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

  // Cross-user CardDAV access MUST return 403!
  const crossUserDav = await dav("PROPFIND", "/workspace-api/carddav/addressbooks/Carol/contacts/", { ...bob, depth: "1" });
  assert.equal(crossUserDav.statusCode, 403);

  // Cross-org CardDAV access MUST return 403!
  const crossOrgDav = await dav("PROPFIND", "/workspace-api/carddav/addressbooks/Carol/contacts/", { ...otherAdmin, depth: "1" });
  assert.equal(crossOrgDav.statusCode, 403);

  // PUT creates new contact over CardDAV -> 201 Created + ETag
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
  const putNew = await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard; charset=utf-8", "if-none-match": "*" }, vcardV1);
  assert.equal(putNew.statusCode, 201, putNew.body);
  const etag1 = String(putNew.headers.etag ?? "");
  assert.ok(etag1.includes("v1"));

  // Duplicate PUT with If-None-Match: * fails with 412
  const putDup = await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard", "if-none-match": "*" }, vcardV1);
  assert.equal(putDup.statusCode, 412);

  // GET returns vCard + ETag; If-None-Match returns 304 Not Modified
  const get1 = await dav("GET", davItemUrl, carol);
  assert.equal(get1.statusCode, 200);
  assert.equal(get1.headers.etag, etag1);
  assert.match(get1.body, /FN:CardDAV Sync Person/);

  const get304 = await dav("GET", davItemUrl, { ...carol, "if-none-match": etag1 });
  assert.equal(get304.statusCode, 304);

  // HEAD returns 200 + ETag
  const head1 = await dav("HEAD", davItemUrl, carol);
  assert.equal(head1.statusCode, 200);
  assert.equal(head1.headers.etag, etag1);

  // REPORT addressbook-multiget & addressbook-query
  const multiget = await dav(
    "REPORT",
    "/workspace-api/carddav/addressbooks/Carol/contacts/",
    { ...carol, "content-type": "application/xml; charset=utf-8" },
    `<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><D:prop><D:getetag/><C:address-data/></D:prop><D:href>${davItemUrl}</D:href></C:addressbook-multiget>`,
  );
  assert.equal(multiget.statusCode, 207);
  assert.match(multiget.body, /CardDAV Sync Person/);

  const queryReport = await dav(
    "REPORT",
    "/workspace-api/carddav/addressbooks/Carol/contacts/",
    { ...carol, "content-type": "application/xml; charset=utf-8" },
    `<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><C:filter><C:prop-filter name="EMAIL"><C:text-match>sync@carddav.example</C:text-match></C:prop-filter></C:filter></C:addressbook-query>`,
  );
  assert.equal(queryReport.statusCode, 207);
  assert.match(queryReport.body, /dav-sync-1\.vcf/);

  // PUT update with stale ETag -> 412; valid ETag -> 204 + updated ETag
  const vcardV2 = vcardV1.replace("FN:CardDAV Sync Person", "FN:CardDAV Sync Updated");
  const putStale = await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard", "if-match": '"stale-etag"' }, vcardV2);
  assert.equal(putStale.statusCode, 412);

  const putUpdate = await dav("PUT", davItemUrl, { ...carol, "content-type": "text/vcard", "if-match": etag1 }, vcardV2);
  assert.equal(putUpdate.statusCode, 204);
  const etag2 = String(putUpdate.headers.etag ?? "");
  assert.ok(etag2.includes("v2"));

  // Verify CardDAV update reflected in HTTP capability immediately!
  const syncedContact = await ok<Contact>("contacts.contact.get", { id: "dav-sync-1" }, carol);
  assert.equal(syncedContact.name.full, "CardDAV Sync Updated");
  assert.equal(syncedContact.version, 2);

  // DELETE with stale ETag -> 412; valid ETag -> 204
  assert.equal((await dav("DELETE", davItemUrl, { ...carol, "if-match": etag1 })).statusCode, 412);
  assert.equal((await dav("DELETE", davItemUrl, { ...carol, "if-match": etag2 })).statusCode, 204);
  assert.equal((await dav("GET", davItemUrl, carol)).statusCode, 404);

  // Disabling contacts.carddav.enabled rejects CardDAV with 403
  await ok("admin.setting.change", { key: "contacts.carddav.enabled", value: false, expectedVersion: 0 }, ada);
  assert.equal((await dav("PROPFIND", "/workspace-api/carddav/", carol)).statusCode, 403);
  await ok("admin.setting.change", { key: "contacts.carddav.enabled", value: true, expectedVersion: 1 }, ada);

  // Clean up admin-managed external contacts
  await ok("contacts.external.delete", { id: updatedExternal.id, expectedVersion: updatedExternal.version }, ada);
  await ok("contacts.external.delete", { id: engOnlyExternal.id, expectedVersion: engOnlyExternal.version }, ada);
});
