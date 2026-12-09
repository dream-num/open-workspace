import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

interface ChatPerson {
  id: string;
  name: string;
  email?: string;
  picture?: string;
  external?: boolean;
  state?: "active" | "suspended" | "departed" | "erased";
}

interface ChatMessage {
  id: string;
  text: string;
  sender: (ChatPerson & { kind: "person" }) | { kind: "app"; id: string; name: string };
}

interface Permission {
  allowed: boolean;
  why?: string;
  reason?: string;
}

interface ConversationView {
  id: string;
  kind: "direct" | "group" | "space" | "self";
  name: string;
  people: ChatPerson[];
  peerDeparted?: boolean;
  peerState?: "active" | "suspended" | "departed" | "erased";
  may: { post: Permission; voiceMessage: Permission };
}

/*
 * OFF2 (#1258; OFF-006, OFF-007): Read-only historical 1v1 chat, `chat.direct.find`, departed/erased author
 * attribution and privacy toggle (`organization.departed.showAvatar`), verified over HTTP and MCP on SQLite & PostgreSQL.
 */

const engines = ["sqlite", "postgres"] as const;

for (const engine of engines) {
  test(`${engine}: OFF2 chat.direct.find, read-only departed 1v1 DM, showAvatar toggle, and erasure over HTTP & MCP`, { timeout: 120_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,localization,chat",
      WORKSPACE_DATABASE: engine,
      WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
    const { capability, mcp, person, database } = server;

    const ok = async <T>(id: string, input: object, who: Headers) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const mcpCall = async (who: Headers, id: string, args: object) =>
      (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as {
        isError?: boolean;
        content: { text: string }[];
      };

    const admin = await person("admin", "owner");
    const alice = await person("alice", "member");
    const bob = await person("bob", "member");
    const charlie = await person("charlie", "member");

    await database.accounts.putUser(
      { id: "bob", name: "Bob Grant", email: "bob@example.com", picture: "https://cdn.example/bob.png" },
      Date.now(),
      true,
    );
    await ok("organization.member.profile.update", { userId: "bob", title: "Staff Engineer" }, admin);

    // 1. Active Alice & Bob have an existing 1v1 DM with messages, plus a shared Space with Charlie.
    const dm = await ok<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, alice);
    const aliceDmMsg = await ok<ChatMessage>("chat.message.send", { conversation: dm.id, text: "Hey Bob, sending the Q4 notes." }, alice);
    const bobDmMsg = await ok<ChatMessage>("chat.message.send", { conversation: dm.id, text: "Thanks Alice, reviewed everything." }, bob);

    const space = await ok<ConversationView>("chat.conversation.create", {
      kind: "space",
      name: "Core Team",
      people: ["bob", "charlie"],
    }, alice);
    const bobSpaceMsg = await ok<ChatMessage>("chat.message.send", { conversation: space.id, text: "Handing off the release checklist." }, bob);

    // 2. Admin offboards Bob.
    await ok("organization.member.offboard", { userId: "bob", reason: "Left company" }, admin);

    // 3. `chat.direct.find` over HTTP & MCP: Alice finds existing DM; Charlie gets `{}` without creating one.
    const aliceFindHttp = await ok<{ conversation?: string }>("chat.direct.find", { user: "bob" }, alice);
    assert.equal(aliceFindHttp.conversation, dm.id);

    const aliceFindMcp = await mcpCall(alice, "chat.direct.find", { user: "bob" });
    assert.equal(aliceFindMcp.isError ?? false, false, aliceFindMcp.content?.[0]?.text);
    assert.deepEqual(JSON.parse(aliceFindMcp.content[0].text), { conversation: dm.id });

    const charlieFindHttp = await ok<{ conversation?: string }>("chat.direct.find", { user: "bob" }, charlie);
    assert.deepEqual(charlieFindHttp, {});

    const charlieFindMcp = await mcpCall(charlie, "chat.direct.find", { user: "bob" });
    assert.equal(charlieFindMcp.isError ?? false, false, charlieFindMcp.content?.[0]?.text);
    assert.deepEqual(JSON.parse(charlieFindMcp.content[0].text), {});

    const charlieConvs = await ok<ConversationView[]>("chat.conversation.list", {}, charlie);
    assert.equal(charlieConvs.some((c) => c.kind === "direct"), false, "chat.direct.find must never create a DM");

    // 4. Departed 1v1 DM metadata & historical messages are readable with snapshot name + picture.
    const dmView = await ok<ConversationView>("chat.conversation.get", { conversation: dm.id }, alice);
    assert.equal(dmView.peerDeparted, true);
    assert.equal(dmView.peerState, "departed");
    assert.equal(dmView.may.post.allowed, false);
    if (!dmView.may.post.allowed) assert.equal(dmView.may.post.why, "departed");
    assert.equal(dmView.may.voiceMessage.allowed, false);
    const dmBob = dmView.people.find((p) => p.id === "bob");
    assert.ok(dmBob, "departed peer must remain in 1v1 DM people list");
    assert.equal(dmBob.name, "Bob Grant");
    assert.equal(dmBob.picture, "https://cdn.example/bob.png");
    assert.equal(dmBob.state, "departed");

    const dmList = await ok<ConversationView[]>("chat.conversation.list", { kind: "direct" }, alice);
    const listedDm = dmList.find((c) => c.id === dm.id);
    assert.ok(listedDm);
    assert.equal(listedDm.peerDeparted, true);
    assert.equal(listedDm.peerState, "departed");

    const dmPage = await ok<{ messages: ChatMessage[] }>("chat.message.list", { conversation: dm.id }, alice);
    const foundBobDm = dmPage.messages.find((m) => m.id === bobDmMsg.id);
    assert.ok(foundBobDm);
    assert.equal(foundBobDm.text, "Thanks Alice, reviewed everything.");
    assert.equal(foundBobDm.sender.kind, "person");
    assert.equal(foundBobDm.sender.name, "Bob Grant");
    if (foundBobDm.sender.kind === "person") {
      assert.equal(foundBobDm.sender.picture, "https://cdn.example/bob.png");
      assert.equal(foundBobDm.sender.state, "departed");
    }

    // Read-only actions (star, search) remain allowed in the historical DM.
    const starred = await ok<{ starred: boolean }>("chat.message.star", { conversation: dm.id, message: bobDmMsg.id }, alice);
    assert.equal(starred.starred, true);
    const searched = await ok<{ results: ChatMessage[] }>("chat.message.search", { conversation: dm.id, query: "reviewed" }, alice);
    assert.ok(searched.results.some((m) => m.id === bobDmMsg.id));

    // 5. Posting into the departed 1v1 DM is rejected (403) over both HTTP and MCP; editing & voice are also rejected.
    const sendHttp = await capability("chat.message.send", { conversation: dm.id, text: "Should fail" }, alice);
    assert.equal(sendHttp.status, 403);

    const sendMcp = await mcpCall(alice, "chat.message.send", { conversation: dm.id, text: "Should fail via MCP" });
    assert.equal(sendMcp.isError, true, "chat.message.send over MCP must reject departed 1v1 DM");

    const editHttp = await capability("chat.message.edit", { conversation: dm.id, message: aliceDmMsg.id, text: "Edited" }, alice);
    assert.equal(editHttp.status, 403);

    // 6. Charlie cannot start a new 1v1 DM with departed Bob (403).
    const createNewDm = await capability("chat.conversation.create", { kind: "direct", people: ["bob"] }, charlie);
    assert.equal(createNewDm.status, 403);

    // 7. Active members can still post normally in the shared Space; Bob's historical message keeps attribution.
    const aliceSpacePost = await ok<ChatMessage>("chat.message.send", { conversation: space.id, text: "Continuing the release!" }, alice);
    assert.equal(aliceSpacePost.text, "Continuing the release!");
    const spacePage = await ok<{ messages: ChatMessage[] }>("chat.message.list", { conversation: space.id }, alice);
    const foundBobSpace = spacePage.messages.find((m) => m.id === bobSpaceMsg.id);
    assert.ok(foundBobSpace);
    assert.equal(foundBobSpace.sender.kind, "person");
    assert.equal(foundBobSpace.sender.name, "Bob Grant");
    if (foundBobSpace.sender.kind === "person") {
      assert.equal(foundBobSpace.sender.picture, "https://cdn.example/bob.png");
      assert.equal(foundBobSpace.sender.state, "departed");
    }

    // 8. Turning off `organization.departed.showAvatar` omits Bob's photo in DM header & message authors.
    await ok("admin.setting.change", {
      key: "organization.departed.showAvatar",
      value: false,
      expectedVersion: 0,
    }, admin);

    const dmHiddenAvatar = await ok<ConversationView>("chat.conversation.get", { conversation: dm.id }, alice);
    const dmBobNoPic = dmHiddenAvatar.people.find((p) => p.id === "bob");
    assert.equal(dmBobNoPic?.name, "Bob Grant");
    assert.equal(dmBobNoPic?.picture, undefined);
    assert.equal(dmBobNoPic?.state, "departed");

    const spacePageNoPic = await ok<{ messages: ChatMessage[] }>("chat.message.list", { conversation: space.id }, alice);
    const bobSpaceNoPic = spacePageNoPic.messages.find((m) => m.id === bobSpaceMsg.id);
    assert.equal(bobSpaceNoPic?.sender.kind, "person");
    if (bobSpaceNoPic?.sender.kind === "person") {
      assert.equal(bobSpaceNoPic.sender.picture, undefined);
      assert.equal(bobSpaceNoPic.sender.state, "departed");
    }

    // 9. Admin permanently erases Bob: name becomes "", picture omitted, state "erased"; history readable, send still 403.
    await ok("organization.member.erase", { userId: "bob", confirm: true }, admin);

    const aliceFindErased = await ok<{ conversation?: string }>("chat.direct.find", { user: "bob" }, alice);
    assert.equal(aliceFindErased.conversation, dm.id);

    const dmErased = await ok<ConversationView>("chat.conversation.get", { conversation: dm.id }, alice);
    assert.equal(dmErased.peerDeparted, true);
    assert.equal(dmErased.peerState, "erased");
    assert.equal(dmErased.may.post.allowed, false);
    const erasedPeer = dmErased.people.find((p) => p.id === "bob");
    assert.equal(erasedPeer?.name, "");
    assert.equal(erasedPeer?.picture, undefined);
    assert.equal(erasedPeer?.email, undefined);
    assert.equal(erasedPeer?.state, "erased");

    const dmErasedPage = await ok<{ messages: ChatMessage[] }>("chat.message.list", { conversation: dm.id }, alice);
    const erasedMsg = dmErasedPage.messages.find((m) => m.id === bobDmMsg.id);
    assert.ok(erasedMsg);
    assert.equal(erasedMsg.text, "Thanks Alice, reviewed everything.");
    assert.equal(erasedMsg.sender.kind, "person");
    assert.equal(erasedMsg.sender.name, "");
    if (erasedMsg.sender.kind === "person") {
      assert.equal(erasedMsg.sender.picture, undefined);
      assert.equal(erasedMsg.sender.state, "erased");
    }

    const sendErased = await capability("chat.message.send", { conversation: dm.id, text: "Still blocked" }, alice);
    assert.equal(sendErased.status, 403);
  });
}
