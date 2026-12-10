import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { accountsServer } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Personal custom Chat sidebar sections (Google Chat / Slack model), over HTTP and MCP, on SQLite and PostgreSQL:
 *   - Create, list, rename, collapse/expand, reorder, delete custom sections
 *   - Mix direct messages and spaces inside one custom section with single-membership semantics
 *   - Strict per-user isolation and active-membership enforcement
 *   - Leaving a conversation automatically filters it from section views
 *   - Deleting a custom section returns conversations to defaults without deleting any conversation
 *   - Emits `chat.section.changed` inbox events for live multi-device sync
 */

interface ChatSectionView {
  id: string;
  name: string;
  position: number;
  collapsed: boolean;
  conversations: string[];
  createdAt: number;
  changedAt: number;
}

for (const database of ["sqlite", "postgres"] as const) {
  test(`personal custom Chat sidebar sections work over HTTP and MCP on ${database}`, async (context) => {
    let postgres: TestPostgres | undefined;
    if (database === "postgres") {
      postgres = await startTestPostgres();
      context.after(() => postgres!.stop());
    }
    const recordedEvents: { type: string; workspace: string; data: Record<string, unknown> }[] = [];
    const spy: ServerModule = {
      manifest: { id: "chatsectionsspy", version: "0.0.0", platform: PLATFORM_API, requires: [EVENTS] },
      start(_ctx, services) {
        const stop = services.get(EVENTS).listen((event) => {
          if (event.type === "chat.section.changed") {
            recordedEvents.push({ type: event.type, workspace: event.workspace, data: event.data as Record<string, unknown> });
          }
        });
        return { close: () => { stop(); } };
      },
    };
    const site = await accountsServer(
      context,
      database === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres!.database() } : {},
      [...installed, spy],
    );

    const ada = await site.person("ada", "member");
    const grace = await site.person("grace", "member");
    const outsider = await site.person("outsider", "member");
    const adaApp = await site.app("sections-mcp", ada, "read write");
    const callMcp = async <T>(capId: string, args: Record<string, unknown>): Promise<T> => {
      const res = await site.mcp("tools/call", { name: toolName(capId), arguments: args }, adaApp.headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(!res.body.result?.isError, JSON.stringify(res.body));
      return JSON.parse(res.body.result.content[0].text as string) as T;
    };

    // Create a DM between Ada & Grace, a Space with Ada & Grace, and a private Space for Outsider.
    const dmRes = await site.capability("chat.conversation.create", { kind: "direct", people: ["grace"] }, ada);
    assert.equal(dmRes.status, 200, JSON.stringify(dmRes.body));
    const dmId = dmRes.body.id as string;

    const spaceRes = await site.capability("chat.conversation.create", { kind: "space", name: "Core Launch", people: ["grace"] }, ada);
    assert.equal(spaceRes.status, 200, JSON.stringify(spaceRes.body));
    const spaceId = spaceRes.body.id as string;

    const secretSpaceRes = await site.capability("chat.conversation.create", { kind: "space", name: "Secret Room", people: [] }, outsider);
    assert.equal(secretSpaceRes.status, 200, JSON.stringify(secretSpaceRes.body));
    const secretSpaceId = secretSpaceRes.body.id as string;

    // 1. Starts empty for both users.
    const empty = await site.capability("chat.section.list", {}, ada);
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.deepEqual(empty.body, []);

    // 2. Create two sections (one over HTTP, one over MCP) and enforce duplicate/empty validation.
    const s1Res = await site.capability("chat.section.create", { name: "Core projects" }, ada);
    assert.equal(s1Res.status, 200, JSON.stringify(s1Res.body));
    const s1 = s1Res.body as ChatSectionView;
    assert.equal(s1.name, "Core projects");
    assert.equal(s1.position, 0);
    assert.equal(s1.collapsed, false);
    assert.deepEqual(s1.conversations, []);

    const dup = await site.capability("chat.section.create", { name: "  core projects " }, ada);
    assert.equal(dup.status, 409, "duplicate section name (case-insensitive) is refused with conflict");

    const blank = await site.capability("chat.section.create", { name: "   " }, ada);
    assert.equal(blank.status, 400, "blank section name is refused");

    const s2 = await callMcp<ChatSectionView>("chat.section.create", { name: "Clients" });
    assert.equal(s2.name, "Clients");
    assert.equal(s2.position, 1);

    // 3. Mix both a DM and a Space inside "Core projects", then move the DM to "Clients" (single-membership).
    const assignDm = await site.capability("chat.section.assign", { conversation: dmId, section: s1.id }, ada);
    assert.equal(assignDm.status, 200);
    const assignSpace = await callMcp<{ conversation: string; section: string | null }>("chat.section.assign", { conversation: spaceId, section: s1.id });
    assert.equal(assignSpace.section, s1.id);

    const listed1 = await callMcp<ChatSectionView[]>("chat.section.list", {});
    assert.equal(listed1.length, 2);
    assert.deepEqual(new Set(listed1[0]!.conversations), new Set([dmId, spaceId]));
    assert.deepEqual(listed1[1]!.conversations, []);

    // Moving DM from s1 -> s2 automatically removes it from s1.
    const moveDm = await site.capability("chat.section.assign", { conversation: dmId, section: s2.id }, ada);
    assert.equal(moveDm.status, 200);
    const listed2 = (await site.capability("chat.section.list", {}, ada)).body as ChatSectionView[];
    assert.deepEqual(listed2[0]!.conversations, [spaceId]);
    assert.deepEqual(listed2[1]!.conversations, [dmId]);

    // Moving DM to null returns it to its default built-in section.
    const unassignDm = await site.capability("chat.section.assign", { conversation: dmId, section: null }, ada);
    assert.equal(unassignDm.status, 200);
    const listed3 = (await site.capability("chat.section.list", {}, ada)).body as ChatSectionView[];
    assert.deepEqual(listed3[1]!.conversations, []);

    // 4. Rename, toggle collapse, and reorder sections.
    const updated = await site.capability("chat.section.update", { section: s2.id, name: "VIP Clients", collapsed: true }, ada);
    assert.equal(updated.status, 200);
    assert.equal((updated.body as ChatSectionView).name, "VIP Clients");
    assert.equal((updated.body as ChatSectionView).collapsed, true);

    const reordered = await callMcp<ChatSectionView[]>("chat.section.reorder", { sections: [s2.id, s1.id] });
    assert.deepEqual(reordered.map((entry) => entry.id), [s2.id, s1.id]);
    assert.equal(reordered[0]!.position, 0);
    assert.equal(reordered[1]!.position, 1);

    // 5. Strict per-user isolation & active conversation membership enforcement.
    assert.deepEqual((await site.capability("chat.section.list", {}, grace)).body, [], "Grace does not see Ada's personal sections");
    assert.equal((await site.capability("chat.section.update", { section: s1.id, name: "Hijacked" }, grace)).status, 404);
    assert.equal((await site.capability("chat.section.delete", { section: s1.id }, grace)).status, 404);
    assert.equal((await site.capability("chat.section.assign", { conversation: dmId, section: s1.id }, grace)).status, 404);
    assert.equal((await site.capability("chat.section.assign", { conversation: secretSpaceId, section: s1.id }, ada)).status, 404, "Ada cannot assign a space she is not a member of");

    // 6. Deleting a section returns its conversations safely without deleting the conversation itself.
    const del = await site.capability("chat.section.delete", { section: s1.id }, ada);
    assert.equal(del.status, 200);
    assert.deepEqual(del.body, { section: s1.id, deleted: true });

    const remainingSections = (await site.capability("chat.section.list", {}, ada)).body as ChatSectionView[];
    assert.deepEqual(remainingSections.map((entry) => entry.id), [s2.id]);
    assert.equal(remainingSections[0]!.position, 0, "remaining positions compact cleanly");

    const spaceStillAlive = await site.capability("chat.conversation.get", { conversation: spaceId }, ada);
    assert.equal(spaceStillAlive.status, 200, "deleting a custom section never deletes the assigned conversation");

    // 7. Leaving a conversation filters it out of section views automatically.
    assert.equal((await site.capability("chat.section.assign", { conversation: spaceId, section: s2.id }, ada)).status, 200);
    assert.deepEqual(((await site.capability("chat.section.list", {}, ada)).body as ChatSectionView[])[0]!.conversations, [spaceId]);
    // Promote Grace to manager so Ada can leave the space cleanly.
    const promote = await site.capability("chat.member.update", { conversation: spaceId, user: "grace", role: "manager" }, ada);
    assert.equal(promote.status, 200, JSON.stringify(promote.body));
    const left = await site.capability("chat.conversation.leave", { conversation: spaceId }, ada);
    assert.equal(left.status, 200, JSON.stringify(left.body));
    assert.deepEqual(((await site.capability("chat.section.list", {}, ada)).body as ChatSectionView[])[0]!.conversations, [], "left conversation no longer appears in section list");

    // 8. Declared inbox events were emitted for every mutation.
    const actions = new Set(recordedEvents.map((entry) => entry.data.action));
    for (const expected of ["created", "assigned", "updated", "reordered", "deleted"]) {
      assert.ok(actions.has(expected), `expected chat.section.changed event with action=${expected}`);
    }
  });
}
