import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP0 Business Plus parity qualification: searchable/discoverable Chat spaces
 * (`chat.conversation.browse`, `chat.conversation.join`, `chat.join.request`, discoverability and
 * guest/audience restrictions CHAT-006, CHAT-064) over HTTP and MCP on both SQLite and PostgreSQL.
 */

interface BrowseEntry {
  id: string;
  name: string;
  description?: string;
  joined: boolean;
  joinApproval?: boolean;
  memberCount: number;
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: discoverable Chat spaces enforce visibility, direct join, approval-gated join, and guest refusals over HTTP and MCP`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const matrix = await homeserver(t);
    const server = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });

    const ada = await server.person("ada", "owner");
    const grace = await server.person("grace", "member");
    const bob = await server.person("bob", "member");
    const gus = await server.person("gus", "guest");
    const graceApp = await server.app("Grace MCP Client", grace, "read write");
    const bobApp = await server.app("Bob MCP Client", bob, "read write");

    const ok = async <T = any>(id: string, input: object, as: Headers): Promise<T> => {
      const answer = await server.capability(id, input, as);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    const mcp = async <T = any>(id: string, input: object, as: Headers): Promise<T> => {
      const answer = await server.mcp("tools/call", { name: toolName(id), arguments: input }, as);
      assert.ok(answer.body.result && !answer.body.result.isError, `${id} over MCP: ${JSON.stringify(answer.body)}`);
      return JSON.parse(answer.body.result.content[0].text) as T;
    };

    // 1. Ada creates an open discoverable space, a private space, and an approval-gated discoverable space.
    const openSpace = await ok<{ id: string; discoverable: boolean }>("chat.conversation.create", {
      kind: "space",
      name: "Company Engineering",
      description: "Open engineering announcements",
      people: [],
      discoverable: true,
    }, ada);
    assert.equal(openSpace.discoverable, true);

    const privateSpace = await ok<{ id: string; discoverable: boolean }>("chat.conversation.create", {
      kind: "space",
      name: "Board Confidential",
      people: [],
      discoverable: false,
    }, ada);
    assert.equal(privateSpace.discoverable, false);

    const gatedSpace = await ok<{ id: string }>("chat.conversation.create", {
      kind: "space",
      name: "Security Guild",
      description: "Manager approval required",
      people: [],
      discoverable: true,
    }, ada);
    await ok("chat.conversation.update", {
      conversation: gatedSpace.id,
      settings: { joinApproval: true },
    }, ada);

    // 2. A space that allows guests cannot be made discoverable (CHAT-006).
    const guestSpace = await ok<{ id: string; allowsGuests: boolean; discoverable: boolean }>("chat.conversation.create", {
      kind: "space",
      name: "Partner Room",
      people: [],
      allowsGuests: true,
      discoverable: true,
    }, ada);
    assert.equal(guestSpace.allowsGuests, true);
    assert.equal(guestSpace.discoverable, false);
    const makeGuestDiscoverable = await server.capability("chat.conversation.update", {
      conversation: guestSpace.id,
      discoverable: true,
    }, ada);
    assert.equal(makeGuestDiscoverable.status, 403);

    // 3. Organization member Grace browses spaces over HTTP and MCP: sees only discoverable spaces, never private or guest spaces.
    const browsedHttp = await ok<BrowseEntry[]>("chat.conversation.browse", {}, grace);
    const browsedMcp = await mcp<BrowseEntry[]>("chat.conversation.browse", {}, graceApp.headers);
    for (const listed of [browsedHttp, browsedMcp]) {
      assert.deepEqual(listed.map((s) => s.id).sort(), [gatedSpace.id, openSpace.id].sort());
      const openEntry = listed.find((s) => s.id === openSpace.id)!;
      assert.equal(openEntry.joined, false);
      assert.equal(openEntry.joinApproval, false);
      assert.equal(openEntry.memberCount, 1);
      const gatedEntry = listed.find((s) => s.id === gatedSpace.id)!;
      assert.equal(gatedEntry.joined, false);
      assert.equal(gatedEntry.joinApproval, true);
    }

    // 4. Grace joins the open discoverable space via HTTP; Bob joins via MCP.
    const joinedGrace = await ok<{ id: string }>("chat.conversation.join", { conversation: openSpace.id }, grace);
    assert.equal(joinedGrace.id, openSpace.id);
    const joinedBob = await mcp<{ id: string }>("chat.conversation.join", { conversation: openSpace.id }, bobApp.headers);
    assert.equal(joinedBob.id, openSpace.id);

    const afterJoin = await ok<BrowseEntry[]>("chat.conversation.browse", {}, grace);
    const openAfter = afterJoin.find((s) => s.id === openSpace.id)!;
    assert.equal(openAfter.joined, true);
    assert.equal(openAfter.memberCount, 3);

    // 5. Joining a private space directly is refused (404).
    const joinPrivate = await server.capability("chat.conversation.join", { conversation: privateSpace.id }, grace);
    assert.equal(joinPrivate.status, 404);

    // 6. Direct join on an approval-gated space is refused (403) and directs to chat.join.request.
    const directGated = await server.capability("chat.conversation.join", { conversation: gatedSpace.id }, grace);
    assert.equal(directGated.status, 403);
    const reqAnswer = await ok<{ admitted: boolean; request?: { id: string } }>("chat.join.request", { conversation: gatedSpace.id }, grace);
    assert.equal(reqAnswer.admitted, false);
    assert.ok(reqAnswer.request?.id);

    // 7. Guests are refused from both browsing and joining discoverable spaces (CHAT-064).
    assert.equal((await server.capability("chat.conversation.browse", {}, gus)).status, 403);
    assert.equal((await server.capability("chat.conversation.join", { conversation: openSpace.id }, gus)).status, 403);
  });
}
