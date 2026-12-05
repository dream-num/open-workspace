import assert from "node:assert/strict";
import type { AddressBookCard, AddressBookEntry, DirectoryBrowseResult } from "@open-workspace/core/address-book";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer } from "./testing.ts";

/*
 * Batch 41 cross-package integration regressions (SQLite + PostgreSQL):
 *  - BP50 (ADDRESS_BOOK_DIRECTORY / Contacts Directory & PeoplePicker) <-> BP38 (directorySharing,
 *    hiddenFromDirectory, directoryVisibleFields).
 */

copilotScenario("Batch 41: BP38 directory privacy (hiddenFromDirectory, directorySharing, visibleFields) enforced across BP50 Contacts Directory and Address Book", async (t, db) => {
  const app = await accountsServer(t, {
    ...db,
    WORKSPACE_TESTING: "1",
    WORKSPACE_MODULES: "admin,organization,authorization,contacts,region",
  });

  const ada = await app.person("Ada", "owner");
  const bob = await app.person("Bob", "member");
  const carol = await app.person("Carol", "member");

  async function ok<T>(id: string, input: object = {}, who = ada): Promise<T> {
    const res = await app.capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  }

  // Create a department and assign Bob + Carol with titles so visibleFields can also be verified.
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  await ok("organization.member.departments.set", { userId: "Bob", primaryDepartmentId: eng.id }, ada);
  await ok("organization.member.departments.set", { userId: "Carol", primaryDepartmentId: eng.id }, ada);
  await ok("organization.directory.profile.update", { userId: "Bob", title: "Staff Engineer" }, ada);
  await ok("organization.directory.profile.update", { userId: "Carol", title: "Principal Researcher" }, ada);

  // Add a personal contact for Bob to prove disabling org directorySharing does NOT hide personal contacts.
  await ok("contacts.contact.create", {
    contact: { name: { full: "Elena External" }, emails: ["elena@partner.example"] },
  }, bob);

  // Baseline: Bob sees Carol in contacts.directory.list and contacts.addressbook.search.
  const beforeDir = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, bob);
  assert.ok(beforeDir.entries.some((e) => e.id === "Carol"), "Carol should initially appear in directory");
  const beforeSearch = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Carol" }, bob);
  assert.ok(beforeSearch.results.some((e) => e.id === "Carol"), "Carol should initially appear in addressbook search");

  /* ---- 1. BP38 hiddenFromDirectory: true hides Carol from Bob across BP50, stays visible to Admin & Carol ---- */
  await ok("organization.directory.profile.update", { userId: "Carol", hiddenFromDirectory: true }, ada);

  const bobDirAfterHide = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, bob);
  assert.equal(bobDirAfterHide.entries.some((e) => e.id === "Carol"), false, "hidden member must not appear to non-admin in contacts.directory.list");

  const bobSearchAfterHide = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Carol" }, bob);
  assert.equal(bobSearchAfterHide.results.some((e) => e.id === "Carol"), false, "hidden member must not appear to non-admin in contacts.addressbook.search");

  const bobResolveAfterHide = await ok<{ entries: AddressBookCard[] }>("contacts.addressbook.resolve", { ids: ["Carol"] }, bob);
  assert.equal(bobResolveAfterHide.entries.some((e) => e.id === "Carol"), false, "hidden member must not resolve by id for non-admin");

  // Org admin still sees Carol in both contacts.directory.list and contacts.addressbook.search.
  const adaDirAfterHide = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, ada);
  assert.ok(adaDirAfterHide.entries.some((e) => e.id === "Carol"), "org admin must still see hidden member in contacts.directory.list");

  const adaSearchAfterHide = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Carol" }, ada);
  assert.ok(adaSearchAfterHide.results.some((e) => e.id === "Carol"), "org admin must still see hidden member in contacts.addressbook.search");

  // Hidden member still sees herself in directory browse.
  const carolDirSelf = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, carol);
  assert.ok(carolDirSelf.entries.some((e) => e.id === "Carol"), "hidden member should still see themselves");

  // Unhide Carol and verify directoryVisibleFields omits title & department for non-admins when excluded.
  await ok("organization.directory.profile.update", { userId: "Carol", hiddenFromDirectory: false }, ada);
  await ok("organization.directory.settings.update", { visibleFields: ["phone"] }, ada);

  const bobDirRestrictedFields = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, bob);
  const carolAsBob = bobDirRestrictedFields.entries.find((e) => e.id === "Carol");
  assert.ok(carolAsBob, "unhidden Carol should be visible again");
  assert.equal(carolAsBob.title, undefined, "title should be omitted when excluded from visibleFields");
  assert.equal(carolAsBob.departmentPath, undefined, "departmentPath should be omitted when excluded from visibleFields");

  const adaDirFullFields = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, ada);
  const carolAsAda = adaDirFullFields.entries.find((e) => e.id === "Carol");
  assert.equal(carolAsAda?.title, "Principal Researcher", "org admin still sees title");

  /* ---- 2. BP38 organization.directorySharing = disabled hides org directory for non-admins ---- */
  await ok("organization.directory.settings.update", { sharing: "disabled" }, ada);

  const bobDirDisabled = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, bob);
  assert.deepEqual(bobDirDisabled.entries, [], "disabled directorySharing must hide org directory entries in contacts.directory.list");
  assert.deepEqual(bobDirDisabled.departments, [], "disabled directorySharing must hide departments in contacts.directory.list");
  assert.deepEqual(bobDirDisabled.groups, [], "disabled directorySharing must hide groups in contacts.directory.list");
  assert.equal(bobDirDisabled.directoryRestricted, true);

  const bobSearchDirDisabled = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Carol" }, bob);
  assert.equal(bobSearchDirDisabled.results.some((e) => e.source === "directory"), false, "disabled directorySharing must hide org directory entries in contacts.addressbook.search");

  const bobSearchPersonalStillWorks = await ok<{ results: AddressBookEntry[] }>("contacts.addressbook.search", { query: "Elena" }, bob);
  assert.ok(bobSearchPersonalStillWorks.results.some((e) => e.email === "elena@partner.example"), "personal contacts remain searchable when org directory sharing is disabled");

  // Org admin retains full visibility when directorySharing is disabled.
  const adaDirDisabled = await ok<DirectoryBrowseResult>("contacts.directory.list", {}, ada);
  assert.ok(adaDirDisabled.entries.some((e) => e.id === "Bob"), "org admin still sees directory entries when sharing is disabled");
  assert.ok(adaDirDisabled.entries.some((e) => e.id === "Carol"), "org admin still sees Carol when sharing is disabled");
});
