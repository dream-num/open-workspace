import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { actTargetProblems, selectCapabilityActs, type CatalogEntry } from "@open-workspace/core/capability";
import { isFixtureGrantResourceKind, isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

// On Windows the native database releases its files when the process exits.
const data = process.env.WORKSPACE_ACTS_TEST_DATA;
if (process.platform === "win32" && !data) {
  test("registered grant declarations", async t => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-acts-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--test", "--test-concurrency=1",
        "--test-reporter=tap", fileURLToPath(import.meta.url)], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, WORKSPACE_ACTS_TEST_DATA: directory } });
      t.diagnostic(stdout);
    } catch (error) {
      if (error && typeof error === "object" && "stdout" in error) t.diagnostic(String(error.stdout));
      throw error;
    }
  });
} else test("modules declare grant acts on their registered capabilities (AGP-024, AGP-025)", async t => {
  let registry!: CapabilityRegistry;
  const reader: ServerModule = {
    manifest: { id: "grantcheck", version: "0.0.0", platform: PLATFORM_API, requires: [CAPABILITIES] },
    start(_context, services) {
      registry = services.get(CAPABILITIES);
      return {};
    },
  };
  const { call, capability, person } = await accountsServer(t, { ...(data ? { WORKSPACE_DATA: data } : {}), WORKSPACE_AUTH: "accounts", WORKSPACE_TESTING: "1" }, [...installed, reader]);
  const definitions = registry.definitions();
  const fixtures = installed.filter(module => module.manifest.testing).map(module => module.manifest.id);
  const owner = await person("ada", "owner");
  const modules = await capability("workspace.module.list", {}, owner);
  assert.equal(modules.status, 200);
  const contacts = modules.body.find((module: { id: string }) => module.id === "contacts");
  assert.equal(contacts?.state, definitions.some(entry => entry.module === "contacts") ? "running" : "planned");
  const response = await call("GET", "/workspace-api/capabilities", undefined, owner);
  assert.equal(response.status, 200);
  const catalog = response.body as CatalogEntry[];
  const actsOf = (id: string) => {
    const definition = definitions.find(entry => entry.id === id);
    assert.ok(definition, id);
    return definition.acts;
  };
  for (const entry of catalog) assert.deepEqual(entry.acts, actsOf(entry.id), entry.id);
  const expected = [
    "admin", "authorization", "automation", "calendar", "chat", "copilot", "directoryfixture", "drive",
    "exchange", "flowsfixture", "identity", "knowledge", "localization", "mail", "mailfixture", "meet",
    "models", "modelsfixture", "nextcloud", "notifications", "notificationsfixture", "office", "organization",
    "outbound", "recording", "region", "regionfixture", "regiontarget", "rtc", "sites", "todos", "translation", "workspace",
  ];
  const registered = new Set(definitions.map(entry => entry.module));
  t.diagnostic(`Checked ${definitions.length} capabilities from ${registered.size} modules.`);
  for (const module of expected) assert.ok(registered.has(module), module);
  for (const module of registered) await t.test(module, () => {
    const entries = definitions.filter(entry => entry.module === module);
    for (const { id, input, acts } of entries) {
      assert.ok(acts?.length, id);
      assert.deepEqual(actTargetProblems(acts, input), [], id);
      const fixture = fixtures.includes(module);
      if (fixture) assert.equal(acts.length, 1, id);
      for (const { act, resource, when, undo } of acts) {
        assert.ok(isGrantAct(act), id);
        assert.ok(isGrantResourceKind(resource), id);
        assert.equal(isFixtureGrantResourceKind(resource), fixture, id);
        if (fixture) {
          assert.ok(act === "read" || act === "edit", id);
          assert.deepEqual(acts, [{ act, resource: "test.fixture" }], id);
        }
        if (when !== undefined) assert.ok(Object.hasOwn(input.properties ?? {}, when), id);
        if (undo) assert.ok(definitions.some(entry => entry.id === undo && entry.kind === "command"), id);
      }
    }
  });
  assert.deepEqual(actsOf("recording.recording.export"), [{ act: "export", resource: "recording.recording", target: "recording" }]);
  assert.deepEqual(actsOf("admin.audit.export"), [{ act: "export", resource: "admin.audit" }]);
  assert.deepEqual(actsOf("admin.setting.change"), [{ act: "change", resource: "workspace.setting" }]);
  assert.deepEqual(actsOf("workspace.module.turn"), [{ act: "turn", resource: "workspace.module" }]);
  const metered = [
    "automation.ai.ask", "automation.ai.extract", "automation.ai.summarize", "automation.ai.classify",
    "automation.ai.write", "automation.ai.decide", "automation.ai.document", "automation.ai.research", "automation.flow.draft",
    "copilot.run.start", "copilot.run.speak", "copilot.agent.wake", "copilot.agent.step", "copilot.skill.draft",
    "models.voice.tidy", "translation.document.create", "translation.message.translate",
  ];
  for (const id of metered) assert.deepEqual(actsOf(id)[1], { act: "spend", resource: "models.use" }, id);
  // These calls can succeed with an existing resource, assignment or setting.
  for (const id of [
    "drive.file.trash", "drive.file.restore", "drive.source.mount", "drive.drive.member.add", "drive.admin.drive.member.add", "chat.conversation.join",
    "chat.reaction.add", "chat.reaction.remove", "nextcloud.account.connect", "notifications.device.register",
    "organization.domain.add", "organization.group.add", "organization.group.remove", "organization.adminscope.assign",
    "organization.adminscope.revoke", "automation.flow.turnon", "automation.connector.connect", "automation.connector.finish",
    "models.feature.enable", "copilot.skill.turnon", "copilot.skill.turnoff", "copilot.skill.publish",
  ]) assert.ok(actsOf(id).every(act => act.undo === undefined), id);
  assert.equal(actsOf("drive.file.read")[0].act, "read");
  // An Office tool that edits declares writing to the document's worktree beside editing it, and asks the one that
  // applies (AP5): an app is granted the one or the other.
  assert.deepEqual(actsOf("office.sheet.write"), [{ act: "edit", resource: "drive.file", target: "id" }, { act: "write_worktree", resource: "drive.file", target: "id" }]);
  assert.deepEqual(actsOf("office.tool.submit"), [{ act: "edit", resource: "drive.file" }]);
  assert.deepEqual(actsOf("office.page.render"), [{ act: "preview", resource: "office.input", reaches: ["outside"] }]);
  assert.deepEqual(actsOf("office.sheet.import.preview"), [{ act: "preview", resource: "office.input" }]);
  assert.deepEqual(actsOf("drive.file.update"), [
    { act: "edit", resource: "drive.file", target: "id" },
    { act: "move", resource: "drive.file", target: "id", when: "folder" },
    { act: "share", resource: "drive.file", target: "id", reaches: ["people"], when: "folder" },
  ]);
  assert.deepEqual(actsOf("drive.folder.create"), [
    { act: "create", resource: "drive.folder", target: "folder", undo: "drive.file.trash" },
    { act: "create", resource: "drive.drive", when: "project" },
  ]);
  assert.deepEqual(actsOf("drive.admin.owner.transfer"), [
    { act: "transfer_ownership", resource: "organization.member", target: "from", reaches: ["people"] },
  ]);
  assert.deepEqual(actsOf("mailfixture.provider.point"), [{ act: "edit", resource: "test.fixture" }]);
  const conditions = (id: string) => actsOf(id)
    .filter(entry => entry.when !== undefined).map(({ act, when }) => [act, when]);
  assert.deepEqual(conditions("chat.message.send"), [["read", "quote"], ["reply", "thread"], ["share", "share"]]);
  assert.deepEqual(conditions("chat.voice.send"), [["read", "quote"], ["reply", "thread"]]);
  assert.deepEqual(conditions("chat.message.list"), [["read", "thread"]]);
  assert.deepEqual(actsOf("chat.message.list").filter(entry => entry.unless !== undefined).map(({ act, resource, unless }) => [act, resource, unless]),
    [["read", "chat.conversation", "thread"]]);
  assert.deepEqual(conditions("chat.conversation.create"), [["add_member", "people"]]);
  assert.deepEqual(conditions("calendar.event.create"), [
    ["change_guests", "guestPermissions"], ["change_guests", "attendees"], ["send_invitation", "attendees"],
  ]);
  assert.deepEqual(conditions("calendar.event.update"), [
    ["change_guests", "guestPermissions"],
    ["change_guests", "attendees"], ["send_invitation", "attendees"], ["send_invitation", "time"], ["send_invitation", "recurrence"],
  ]);
  assert.deepEqual(conditions("calendar.event.delete"), []);

  // The grain of AGP-025's table, module by module: what is granted apart is declared apart (modules/authorization/DESIGN.md).
  const grain = (id: string, input: Record<string, unknown> = {}) => selectCapabilityActs(actsOf(id), input).map(({ act, resource, target }) => `${act} ${resource}${target ? ` ${target}` : ""}`);
  // Drive and Office: reach, read, edit, export, share and changing members are each their own act.
  assert.deepEqual(grain("drive.file.list"), ["reach drive.file"]);
  assert.deepEqual(grain("drive.file.read"), ["read drive.file id"]);
  assert.deepEqual(grain("office.sheet.write"), ["edit drive.file id", "write_worktree drive.file id"]);
  assert.deepEqual(grain("office.document.export"), ["export drive.file id"]);
  assert.deepEqual(grain("drive.access.grant"), ["share drive.file id"]);
  assert.deepEqual(grain("drive.drive.member.add"), ["add_member drive.drive id"]);
  assert.deepEqual(grain("drive.upload.start", { name: "a.bin" }), ["create drive.upload"]);
  assert.deepEqual(grain("drive.upload.start", { file: "f1" }), ["create drive.upload", "edit drive.file file"]);
  // Mail: a given mailbox, attachments, drafts, sending as and forwarding; whole messages attached are forwarded.
  assert.deepEqual(grain("mail.message.search"), ["read mail.mailbox mailbox"]);
  assert.deepEqual(grain("mail.attachment.get"), ["read mail.attachment attachment"]);
  assert.deepEqual(grain("mail.draft.save"), ["write_draft mail.draft draft"]);
  assert.deepEqual(grain("mail.message.send", { to: ["a@example.com"] }), ["send_as mail.mailbox mailbox"]);
  assert.deepEqual(grain("mail.message.send", { to: ["a@example.com"], messages: ["m1"] }), ["send_as mail.mailbox mailbox", "forward mail.message"]);
  assert.deepEqual(grain("mail.message.forward"), ["forward mail.message message"]);
  for (const id of ["mail.message.send", "mail.message.reply", "mail.message.forward", "mail.draft.send"]) {
    assert.ok(actsOf(id).every(act => act.reaches?.includes("people")), `${id} says it reaches people, so an item limited to an audience can bound it`);
  }
  // Calendar: free and busy is not reading events, and its answer holds time spans and nothing else of an event.
  assert.deepEqual(grain("calendar.freebusy.query"), ["read_freebusy calendar.calendar"]);
  assert.deepEqual(grain("calendar.event.get"), ["read calendar.event event"]);
  const busy = (definitions.find(entry => entry.id === "calendar.freebusy.query")!.output as { properties: { calendars: { items: { properties: Record<string, { items?: { additionalProperties?: boolean; properties?: object } }> } } } }).properties.calendars.items.properties.busy.items!;
  assert.deepEqual([busy.additionalProperties, Object.keys(busy.properties!)], [false, ["start", "end"]]);
  const guestPermissions = { modify: false, invite: false, seeList: false };
  assert.deepEqual(grain("calendar.event.create", { guestPermissions }), ["create calendar.event", "change_guests calendar.event"]);
  assert.deepEqual(grain("calendar.event.update", { event: "e1", guestPermissions }), ["edit calendar.event event", "change_guests calendar.event event"]);
  assert.deepEqual(grain("calendar.event.update", { event: "e1", attendees: [] }), ["edit calendar.event event", "change_guests calendar.event event", "send_invitation calendar.invitation"]);
  // Chat: reading a conversation, replying in a thread, making a room and adding members.
  assert.deepEqual(grain("chat.message.list"), ["read chat.conversation conversation"]);
  // A thread is a resource of its own: reading or replying in one asks for that thread alone (AGP-085).
  assert.deepEqual(grain("chat.message.list", { thread: "t1" }), ["read chat.thread thread"]);
  assert.deepEqual(grain("chat.message.send"), ["post chat.conversation conversation"]);
  assert.deepEqual(grain("chat.message.send", { thread: "t1" }), ["reply chat.thread thread"]);
  assert.deepEqual(grain("chat.conversation.create", { kind: "space" }), ["create chat.conversation"]);
  assert.deepEqual(grain("chat.member.add"), ["add_member chat.conversation conversation"]);
  // Posting a file's link asks only to post; sharing the file with the conversation asks share on drive.file apart (AGP-024, CHAT-041).
  assert.deepEqual(grain("chat.message.send", { files: ["f1"] }), ["post chat.conversation conversation"]);
  assert.deepEqual(grain("chat.message.send", { files: ["f1"], share: "viewer" }), ["post chat.conversation conversation", "share drive.file"]);
  assert.deepEqual(grain("chat.file.grant"), ["share drive.file"]);
  // To-dos: a given list, and assigning apart from changing.
  assert.deepEqual(grain("todos.list.update"), ["edit todos.list list"]);
  assert.deepEqual(grain("todos.item.assign"), ["assign todos.todo item"]);
  // Flows: editing, running once, turning on, using a connection and sending outside are each their own act.
  assert.deepEqual(grain("automation.flow.update", { id: "f1", definition: {} }), ["edit automation.flow id"]);
  assert.deepEqual(grain("automation.flow.update", { id: "f1", enabled: true }), ["edit automation.flow id", "enable automation.flow id"]);
  assert.deepEqual(grain("automation.flow.update", { id: "f1", enabled: false }), ["edit automation.flow id"]);
  assert.deepEqual(grain("automation.flow.run"), ["run_once automation.flow id"]);
  assert.deepEqual(grain("automation.flow.turnon"), ["enable automation.flow id"]);
  assert.deepEqual(grain("automation.connection.read"), ["use_connection automation.connection connection"]);
  assert.deepEqual(grain("automation.connection.write"), ["send_external automation.connection connection"]);
  assert.deepEqual(grain("automation.connection.list"), ["read automation.connection"]);
  // Sites: a draft, a preview and a publication are apart.
  assert.deepEqual(["sites.draft.update", "sites.preview.create", "sites.release.publish"].map(id => grain(id)[0]), ["write_draft sites.site site", "preview sites.site site", "publish sites.site site"]);
  // Admin: apps, service accounts, policies and settings are each granted on their own.
  const administration = ["identity.client.policy", "identity.serviceaccount.create", "identity.serviceaccount.rotate", "identity.serviceaccount.revoke",
    "copilot.policy.update", "admin.setting.change", "workspace.module.turn", "organization.member.update", "organization.member.remove", "models.default.set"].map(id => grain(id)[0]);
  assert.equal(new Set(administration).size, administration.length, administration.join("; "));

  // Every capability that changes something, or reaches outside, says the act and the kind of resource it is on.
  for (const { id, effect, acts } of definitions) {
    if (effect === "none") continue;
    assert.ok(acts.length > 0 && acts.every(({ act, resource }) => typeof act === "string" && act.length > 0 && typeof resource === "string" && resource.length > 0), `${id} has the effect ${effect} and must declare its act and resource kind`);
  }
});
