import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { toolName } from "@open-workspace/core/capability";
import type { ResolvedCard, ResolvedCardKind } from "@open-workspace/core/resource-links";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./server.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * LK3 API integration tests (CHAT-130, CHAT-134 to CHAT-138; acceptance scenarios 4–11) on SQLite and PostgreSQL
 * over both HTTP and MCP:
 *  - Workspace link recognition, 5-card cap, spoofed-ref rejection, explicit dismissal, edit updates, and chat.link.resolve
 *  - Per-reader owner/editor/viewer resolution, cover/activity transitions after open & edit, and model-gated summarize
 *  - chat.file.grant create/update/remove with strict manager-only guard, manager-role refusal, and audit trail
 *  - Restricted reader zero-leakage (message list/get, chat.link.resolve, trashed, nonexistent)
 *  - Trashed, deleted, and EN2-protected (no-cover, no-summarize) card states
 *  - Per-reader CHAT-138 conversation list and notification previews ("[Docs] <title>" vs "shared a file")
 *  - Search never indexes resolved titles; forward preview exposes per-recipient cannotOpen/canShare & bare URLs
 */

interface FileCardView {
  id: string;
  state: "ok" | "restricted" | "trashed" | "deleted";
  name?: string;
  card?: ResolvedCard;
}

interface ChatMessageView {
  id: string;
  conversation: string;
  text: string;
  files: FileCardView[];
  links?: ResolvedCard[];
}

interface ConversationView {
  id: string;
  last?: {
    id: string;
    snippet: string;
    card?: { state: "ok"; kind: ResolvedCardKind; name: string } | { state: "restricted" };
  };
}

interface ChatNotificationView {
  id: string;
  conversation: string;
  message: string;
  preview?: string;
  card?: { state: "ok"; kind: ResolvedCardKind; name: string } | { state: "restricted" };
}

interface ForwardPreviewView {
  preview: string;
  destinations: {
    name: string;
    conversationId?: string;
    text: string;
    files: { id: string; name: string; mode: "link" | "copy"; allCanOpen: boolean; cannotOpen?: number; canShare?: boolean; fromLink?: boolean }[];
  }[];
}

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await new Promise<string[]>((resolve) =>
    createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])),
  );
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});

after(() => stub.stop());

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: LK3 Chat file cards, link resolution, manager access grants, restricted isolation, and per-reader previews over HTTP & MCP`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
    timeout: 120_000,
  }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { call, capability, mcp, database, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,models,chat",
      WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, installed).finally(() => {
      if (pg) t.after(() => pg.stop());
    });

    const origin = PAGE;

    await database.accounts.addAdministrator("ada@example.com", Date.now());
    const ada = await person("ada", "owner");
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const bob = await person("bob", "member");
    const carol = await person("carol", "member");
    const dave = await person("dave", "member");

    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    const mcpOk = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await mcp("tools/call", { name: toolName(id), arguments: input }, actor);
      assert.equal(answer.status, 200, `MCP ${id}: ${JSON.stringify(answer.body)}`);
      assert.ok(!answer.body.result?.isError, `MCP ${id} error: ${JSON.stringify(answer.body)}`);
      return JSON.parse(answer.body.result.content[0].text) as T;
    };

    const createFile = async (kind: string, name: string, saveContent = true, actor: Headers = ada) => {
      const created = await call("POST", "/workspace-api/files", { kind, name, parentId: null }, actor);
      assert.equal(created.status, 201, `POST /workspace-api/files (${kind}): ${JSON.stringify(created.body)}`);
      const id = created.body.id as string;
      if (saveContent) {
        const saved = await call("PUT", `/workspace-api/files/${id}/content`, { content: { id, name }, preview: name }, actor);
        assert.equal(saved.status, 200, `PUT content (${kind}): ${JSON.stringify(saved.body)}`);
      }
      return { id, url: `${origin}/#/file/${id}` };
    };

    // Create workspace files for scenarios 4–11.
    const doc = await createFile("doc", "Quarterly Plan");
    const sheet = await createFile("sheet", "Budget 2027");
    const slide = await createFile("slide", "Board Pitch");
    const extra1 = await createFile("doc", "Extra One");
    const extra2 = await createFile("doc", "Extra Two");
    const extra3 = await createFile("doc", "Extra Three");
    const trashedDoc = await createFile("doc", "Deprecated Spec");
    const deletedDoc = await createFile("doc", "Soon Purged");
    const protectedDoc = await createFile("doc", "Executive Compensation");

    // Share doc with Bob (editor) and Carol (viewer); Dave has NO access.
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "carol" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: protectedDoc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    await ok("authorization.protection.set", {
      resource: { type: "drive.file", id: protectedDoc.id },
      reverifyHours: 1,
      approvers: "administrators",
    }, ada);

    // Create a group conversation with Ada, Bob, Carol, Dave.
    const group = await ok<ConversationView>("chat.conversation.create", {
      kind: "group",
      people: ["bob", "carol", "dave"],
    }, ada);

    // --- Scenario 4: Link recognition, 5-card limit, spoofed-ref drop, explicit dismissal, edit, and chat.link.resolve ---
    const sixLinksText = [
      doc.url,
      `${origin}/#/sheets/${sheet.id}?range=A1:B5`,
      `${origin}/#/slides/${slide.id}?slide=2`,
      extra1.url,
      extra2.url,
      extra3.url,
      "https://outside.example/not-workspace",
    ].join(" ");
    const sixMsg = await ok<ChatMessageView>("chat.message.send", {
      conversation: group.id,
      text: sixLinksText,
    }, ada);
    assert.equal(sixMsg.links?.length, 5, "At most 5 workspace link cards are kept in order");
    assert.deepEqual(
      sixMsg.links?.map((c) => c.ref.id),
      [doc.id, sheet.id, slide.id, extra1.id, extra2.id],
    );
    assert.equal(sixMsg.links?.[1]?.target?.range, "A1:B5");
    assert.equal(sixMsg.links?.[2]?.target?.slide, "2");

    // Raw DB persistence check: chat_messages.links stores ONLY { url, ref, target? } — never title/cover/excerpt.
    const storedSix = await database.chat.message("default", sixMsg.id);
    assert.equal(storedSix?.links?.length, 5);
    for (const storedLink of storedSix!.links!) {
      assert.deepEqual(
        Object.keys(storedLink).sort(),
        storedLink.target ? ["ref", "target", "url"] : ["ref", "url"],
      );
      assert.equal("name" in storedLink, false);
      assert.equal("cover" in storedLink, false);
    }

    // Spoofed ref is dropped; valid submitted link is re-parsed and kept.
    const spoofedMsg = await ok<ChatMessageView>("chat.message.send", {
      conversation: group.id,
      text: `See ${doc.url}`,
      links: [
        { url: doc.url, ref: { workspace: "default", type: "drive.file", id: sheet.id } },
        { url: doc.url, ref: { workspace: "default", type: "drive.file", id: doc.id } },
      ],
    }, ada);
    assert.equal(spoofedMsg.links?.length, 1);
    assert.equal(spoofedMsg.links?.[0]?.ref.id, doc.id);

    // Explicit links: [] suppresses cards when user dismissed previews in composer.
    const dismissedMsg = await ok<ChatMessageView>("chat.message.send", {
      conversation: group.id,
      text: `Dismissed ${doc.url}`,
      links: [],
    }, ada);
    assert.equal(dismissedMsg.links, undefined);

    // Edit updates links on the message.
    const editedMsg = await ok<ChatMessageView>("chat.message.edit", {
      conversation: group.id,
      message: dismissedMsg.id,
      text: `Now linking ${sheet.url}`,
    }, ada);
    assert.equal(editedMsg.links?.length, 1);
    assert.equal(editedMsg.links?.[0]?.ref.id, sheet.id);

    // chat.link.resolve over HTTP and MCP resolves targets and enriches grant/cannotOpen when conversation is given.
    const resolvedHttp = await ok<{ cards: ResolvedCard[] }>("chat.link.resolve", {
      urls: [`${origin}/#/sheets/${sheet.id}?range=C3:D4`, "https://outside.example/plain"],
      conversation: group.id,
    }, ada);
    assert.equal(resolvedHttp.cards.length, 1);
    assert.equal(resolvedHttp.cards[0]?.state, "ok");
    if (resolvedHttp.cards[0]?.state === "ok") {
      assert.equal(resolvedHttp.cards[0].name, "Budget 2027");
      assert.equal(resolvedHttp.cards[0].target?.range, "C3:D4");
      assert.equal(resolvedHttp.cards[0].cannotOpen, 3);
    }
    const resolvedMcp = await mcpOk<{ cards: ResolvedCard[] }>("chat.link.resolve", {
      urls: [doc.url],
      conversation: group.id,
    }, ada);
    assert.equal(resolvedMcp.cards.length, 1);
    assert.equal(resolvedMcp.cards[0]?.state, "ok");
    if (resolvedMcp.cards[0]?.state === "ok") {
      assert.equal(resolvedMcp.cards[0].cannotOpen, 1, "Only Dave cannot open doc");
      assert.deepEqual(resolvedMcp.cards[0].grant, { to: "members", count: 2 });
    }

    // --- Scenario 5 & 8: Owner / editor / viewer / restricted reader views & activity transitions ---
    const docMsg = await ok<ChatMessageView>("chat.message.send", {
      conversation: group.id,
      text: `Please review ${doc.url}`,
    }, ada);

    // Owner (Ada) via HTTP
    const adaView = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, ada);
    const adaCard = adaView.links?.[0];
    assert.ok(adaCard && adaCard.state === "ok");
    assert.equal(adaCard.owner.isCaller, true);
    assert.equal(adaCard.reader.role, "manager");
    assert.equal(adaCard.reader.canShare, true);
    assert.equal(adaCard.reader.canManage, true);
    assert.equal(adaCard.cannotOpen, 1);
    assert.equal(adaCard.cover && "unit" in adaCard.cover ? adaCard.cover.unit : undefined, "doc");
    assert.equal(adaCard.summarize, false, "summarize is false before any model is configured");

    // Editor (Bob) via MCP — has never opened the doc yet.
    const bobView1 = await mcpOk<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, bob);
    const bobCard1 = bobView1.links?.[0];
    assert.ok(bobCard1 && bobCard1.state === "ok");
    assert.equal(bobCard1.owner.isCaller, false);
    assert.equal(bobCard1.reader.role, "editor");
    assert.equal(bobCard1.reader.canShare, true);
    assert.equal(bobCard1.reader.canManage, false);
    assert.equal(bobCard1.activity.openedAt, undefined);

    // Viewer (Carol) via HTTP — cannot share, so grant/cannotOpen are omitted.
    const carolView = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, carol);
    const carolCard = carolView.links?.[0];
    assert.ok(carolCard && carolCard.state === "ok");
    assert.equal(carolCard.reader.role, "viewer");
    assert.equal(carolCard.reader.canShare, false);
    assert.equal(carolCard.cannotOpen, undefined);
    assert.equal(carolCard.grant, undefined);

    // Restricted reader (Dave) via HTTP, MCP, and chat.link.resolve — ZERO private metadata leaked!
    const daveMsgHttp = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, dave);
    const daveCard = daveMsgHttp.links?.[0];
    assert.ok(daveCard);
    assert.equal(daveCard.state, "restricted");
    assert.equal("name" in daveCard, false);
    assert.equal("cover" in daveCard, false);
    assert.equal("owner" in daveCard, false);
    assert.equal("activity" in daveCard, false);
    assert.equal("reader" in daveCard, false);
    assert.equal("grant" in daveCard, false);
    assert.equal("cannotOpen" in daveCard, false);
    assert.equal("summarize" in daveCard, false);

    const daveResolveMcp = await mcpOk<{ cards: ResolvedCard[] }>("chat.link.resolve", {
      urls: [doc.url, `${origin}/#/file/does-not-exist-999`],
      conversation: group.id,
    }, dave);
    assert.equal(daveResolveMcp.cards.length, 2);
    assert.equal(daveResolveMcp.cards[0]?.state, "restricted");
    assert.equal(daveResolveMcp.cards[1]?.state, "restricted");
    assert.equal("name" in daveResolveMcp.cards[0]!, false);
    assert.equal("name" in daveResolveMcp.cards[1]!, false);

    // Activity transitions: Bob marks file opened -> savedAt <= openedAt; then Ada saves -> savedAt > openedAt with lastEditorName.
    const openedNow = Date.now() + 1000;
    const openMarkRes = await call("PATCH", `/workspace-api/files/${doc.id}`, { openedAt: openedNow }, bob);
    assert.equal(openMarkRes.status, 200, JSON.stringify(openMarkRes.body));
    const bobViewOpened = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, bob);
    const bobCardOpened = bobViewOpened.links?.[0];
    assert.ok(bobCardOpened && bobCardOpened.state === "ok");
    assert.ok(typeof bobCardOpened.activity.openedAt === "number");
    assert.ok(bobCardOpened.activity.savedAt <= bobCardOpened.activity.openedAt);

    // Mark Bob's openedAt strictly before Ada's save so savedAt > openedAt cleanly.
    const openEarlierRes = await call("PATCH", `/workspace-api/files/${doc.id}`, { openedAt: Date.now() - 5000 }, bob);
    assert.equal(openEarlierRes.status, 200);
    const resaved = await call("PUT", `/workspace-api/files/${doc.id}/content`, { content: { id: doc.id, v: 2 }, preview: "v2" }, ada);
    assert.equal(resaved.status, 200);
    const bobViewAfterEdit = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, bob);
    const bobCardAfterEdit = bobViewAfterEdit.links?.[0];
    assert.ok(bobCardAfterEdit && bobCardAfterEdit.state === "ok");
    assert.ok(bobCardAfterEdit.activity.openedAt !== undefined);
    assert.ok(bobCardAfterEdit.activity.savedAt > bobCardAfterEdit.activity.openedAt);
    assert.ok(bobCardAfterEdit.activity.lastEditorName, "lastEditorName should be populated after Ada's edit");

    // --- Scenario 10: Per-reader CHAT-138 conversation list and notification previews ---
    const adaConvs = await ok<ConversationView[]>("chat.conversation.list", {}, ada);
    const carolConvs = await ok<ConversationView[]>("chat.conversation.list", {}, carol);
    const daveConvs = await ok<ConversationView[]>("chat.conversation.list", {}, dave);
    const adaGroup = adaConvs.find((c) => c.id === group.id);
    const carolGroup = carolConvs.find((c) => c.id === group.id);
    const daveGroup = daveConvs.find((c) => c.id === group.id);
    assert.equal(adaGroup?.last?.snippet, "[Docs] Quarterly Plan");
    assert.deepEqual(adaGroup?.last?.card, { state: "ok", kind: "doc", name: "Quarterly Plan" });
    assert.equal(carolGroup?.last?.snippet, "[Docs] Quarterly Plan");
    assert.equal(daveGroup?.last?.snippet, "shared a file");
    assert.deepEqual(daveGroup?.last?.card, { state: "restricted" });

    const carolNotifs = await ok<ChatNotificationView[]>("chat.notification.list", {}, carol);
    const daveNotifs = await ok<ChatNotificationView[]>("chat.notification.list", {}, dave);
    const carolDocNotif = carolNotifs.find((n) => n.message === docMsg.id);
    const daveDocNotif = daveNotifs.find((n) => n.message === docMsg.id);
    assert.equal(carolDocNotif?.preview, "[Docs] Quarterly Plan");
    assert.equal(daveDocNotif?.preview, "shared a file");

    // --- Scenario 11: Search never indexes resolved title; forward checks per-recipient access ---
    const titleSearch = await ok<{ results: ChatMessageView[] }>("chat.message.search", { query: "Quarterly Plan" }, ada);
    assert.equal(titleSearch.results.length, 0, "Search must never index resolved file titles");
    const urlSearch = await ok<{ results: ChatMessageView[] }>("chat.message.search", { query: doc.id }, ada);
    assert.ok(urlSearch.results.some((m) => m.id === docMsg.id), "Search still finds the bare link URL in message text");

    const otherGroup = await ok<ConversationView>("chat.conversation.create", {
      kind: "group",
      people: ["carol", "dave"],
    }, ada);
    const forwardPreview = await ok<ForwardPreviewView>("chat.forward.preview", {
      conversation: group.id,
      message: docMsg.id,
      recipients: [{ recipient: { kind: "conversation", id: otherGroup.id } }],
    }, ada);
    assert.equal(forwardPreview.destinations.length, 1);
    assert.equal(forwardPreview.destinations[0]?.conversationId, otherGroup.id);
    const fwdFile = forwardPreview.destinations[0]?.files.find((f) => f.id === doc.id);
    assert.ok(fwdFile, "Forward preview should inspect pasted Drive file links");
    assert.equal(fwdFile.allCanOpen, false);
    assert.equal(fwdFile.cannotOpen, 1);
    assert.equal(fwdFile.canShare, true);
    assert.equal(fwdFile.fromLink, true);
    assert.ok(!forwardPreview.destinations[0]!.text.includes("Quarterly Plan"), "Forwarded text keeps bare URL without resolved title");

    // --- Scenario 7: chat.file.grant create / update / remove & manager-only check ---
    await ok("chat.file.grant", {
      conversation: group.id,
      file: doc.id,
      scope: "conversation",
      role: "commenter",
    }, ada);

    const daveNow = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, dave);
    assert.equal(daveNow.links?.[0]?.state, "ok");
    if (daveNow.links?.[0]?.state === "ok") {
      assert.equal(daveNow.links[0].reader.role, "commenter");
    }
    const adaAfterGrant = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, ada);
    assert.equal(adaAfterGrant.links?.[0]?.state, "ok");
    if (adaAfterGrant.links?.[0]?.state === "ok") {
      assert.deepEqual(adaAfterGrant.links[0].grant, { to: "conversation", role: "commenter" });
      assert.equal(adaAfterGrant.links[0].cannotOpen, 0);
    }

    // Non-manager editor (Bob) CANNOT update or remove an existing conversation grant!
    const bobUpdate = await capability("chat.file.grant", {
      conversation: group.id,
      file: doc.id,
      scope: "conversation",
      role: "editor",
    }, bob);
    assert.equal(bobUpdate.status, 403, `Non-manager update must be forbidden, got ${bobUpdate.status}`);
    const bobRemove = await capability("chat.file.grant", {
      conversation: group.id,
      file: doc.id,
      scope: "conversation",
      remove: true,
    }, bob);
    assert.equal(bobRemove.status, 403, `Non-manager remove must be forbidden, got ${bobRemove.status}`);

    // Manager role can NEVER be granted from Chat!
    const managerAttempt = await capability("chat.file.grant", {
      conversation: group.id,
      file: doc.id,
      scope: "conversation",
      role: "manager",
    }, ada);
    assert.equal(managerAttempt.status, 400, "Manager role must be rejected by chat.file.grant");

    // Ada (owner/manager) updates conversation grant to editor via MCP, then removes it via HTTP.
    await mcpOk("chat.file.grant", {
      conversation: group.id,
      file: doc.id,
      scope: "conversation",
      role: "editor",
    }, ada);
    const adaAfterEditGrant = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, ada);
    assert.equal(adaAfterEditGrant.links?.[0]?.state, "ok");
    if (adaAfterEditGrant.links?.[0]?.state === "ok") {
      assert.deepEqual(adaAfterEditGrant.links[0].grant, { to: "conversation", role: "editor" });
    }

    await ok("chat.file.grant", {
      conversation: group.id,
      file: doc.id,
      scope: "conversation",
      remove: true,
    }, ada);
    const daveRevoked = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: docMsg.id }, dave);
    assert.equal(daveRevoked.links?.[0]?.state, "restricted", "Removing conversation grant revokes Dave's access");

    // Audit records exist for chat.file.grant.
    const auditEntries = await database.work.audit.list({ workspace: "default", capability: "chat.file.grant", limit: 20 });
    assert.ok(auditEntries.length >= 3, `Expected audited chat.file.grant entries, found ${auditEntries.length}`);

    // --- Scenario 6 & 9: Model-gated summarize, EN2 protected no-cover, trashed, and deleted ---
    const conn = await ok<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "Stub LLM",
      address: stub.url,
      key: KEY,
    }, ada);
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: conn.id }, ada)).ok, true);

    const specialMsg = await ok<ChatMessageView>("chat.message.send", {
      conversation: group.id,
      text: `${doc.url} ${protectedDoc.url} ${trashedDoc.url}`,
      files: [deletedDoc.id],
    }, ada);
    // Trash trashedDoc and permanently delete deletedDoc.
    const trashRes = await call("PATCH", `/workspace-api/files/${trashedDoc.id}`, { trashedAt: Date.now() }, ada);
    assert.equal(trashRes.status, 200);
    const delTrashRes = await call("PATCH", `/workspace-api/files/${deletedDoc.id}`, { trashedAt: Date.now() }, ada);
    assert.equal(delTrashRes.status, 200);
    const purgeRes = await call("DELETE", `/workspace-api/files/${deletedDoc.id}`, undefined, ada);
    assert.ok(purgeRes.status === 200 || purgeRes.status === 204, `DELETE status: ${purgeRes.status}`);

    const specialAda = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: specialMsg.id }, ada);
    // Normal doc now has summarize: true!
    const normalDocCard = specialAda.links?.[0];
    assert.ok(normalDocCard && normalDocCard.state === "ok");
    assert.equal(normalDocCard.summarize, true);
    // Protected doc omits cover and has summarize: false!
    const protCard = specialAda.links?.[1];
    assert.ok(protCard && protCard.state === "ok");
    assert.equal(protCard.cover, undefined);
    assert.equal(protCard.summarize, false);
    // Trashed doc shows state: "trashed" with name for authorized Ada, and "restricted" without name for Dave!
    const trashedAda = specialAda.links?.[2];
    assert.ok(trashedAda && trashedAda.state === "trashed");
    assert.equal(trashedAda.name, "Deprecated Spec");
    const specialDave = await ok<ChatMessageView>("chat.message.get", { conversation: group.id, message: specialMsg.id }, dave);
    assert.equal(specialDave.links?.[2]?.state, "restricted");
    assert.equal("name" in specialDave.links![2]!, false);
    // Permanently deleted attached file reports state: "deleted".
    assert.equal(specialAda.files[0]?.state, "deleted");
    assert.equal(specialAda.files[0]?.card?.state, "deleted");

    // --- Turning chat.linkCards.workspace off stops new link cards ---
    await ok("admin.setting.change", { key: "chat.linkCards.workspace", value: false, expectedVersion: 0 }, ada);
    const offMsg = await ok<ChatMessageView>("chat.message.send", {
      conversation: group.id,
      text: `Link while off: ${doc.url}`,
    }, ada);
    assert.equal(offMsg.links, undefined, "When chat.linkCards.workspace is off, no link cards are stored");
  });
}
