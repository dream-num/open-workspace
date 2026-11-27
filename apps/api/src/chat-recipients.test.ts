import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The conversation with oneself (BRG-012) and the recipients a person may send to (BRG-011) through the server's
 * ways in, HTTP and MCP, on both databases, with the Matrix stand-in of tests/support as the organization's
 * homeserver: nobody else reads one's own conversation, and a guest is offered only what a guest may reach. What a
 * person sees of both is in tests/chat-recipients.spec.ts.
 */

interface ConversationView { id: string; kind: string; people: { id: string }[]; may: Record<string, { allowed: boolean; why?: string }> }
interface Recipient { kind: string; id?: string; name: string; external?: boolean; conversationKind?: string }
interface ChatMessage { id: string; text: string; thread?: string }

const MATRIX_KEY = "chat-recipients-test-key";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

/** The stand-in homeserver as a program of its own, on a free port. */
async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: one's own conversation is read by nobody else, and recipients are only what the caller may send to, over HTTP and MCP (BRG-011, BRG-012)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const { capability, mcp, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat", WORKSPACE_TESTING: "1",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner"), grace = await person("grace", "member"), bob = await person("bob", "member");
    const hedy = await person("hedy", "guest");
    const ok = async <T>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const refused = async (id: string, input: object, actor: Headers) => (await capability(id, input, actor)).status;
    const tool = async <T>(name: string, input: object, actor: Headers) => {
      const { result } = (await mcp("tools/call", { name, arguments: input }, actor)).body as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: T } };
      return { isError: Boolean(result.isError), value: (result.structuredContent ?? (result.isError ? undefined : JSON.parse(result.content[0]?.text ?? "null"))) as T, text: result.content[0]?.text ?? "" };
    };

    // Ada's own conversation, made on first use over HTTP and found again over MCP: one, with her alone.
    const own = await ok<ConversationView>("chat.conversation.self", {}, ada);
    assert.deepEqual([own.kind, own.people.map((entry) => entry.id)], ["self", ["ada"]]);
    const again = await tool<ConversationView>("chat_conversation_self", {}, ada);
    assert.equal(again.isError, false, again.text);
    assert.equal(again.value.id, own.id);
    assert.equal(own.may.addMembers.allowed, false);

    const note = await ok<ChatMessage>("chat.message.send", { conversation: own.id, text: "Quarterly numbers to check" }, ada);
    const reply = await tool<ChatMessage>("chat_message_send", { conversation: own.id, thread: note.id, text: "and the forecast" }, ada);
    assert.equal(reply.isError, false, reply.text);
    const listed = await ok<ConversationView[]>("chat.conversation.list", {}, ada);
    assert.equal(listed[0]?.id, own.id, "listed first once it holds anything");
    const found = await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly" }, ada);
    assert.deepEqual(found.results.map((entry) => entry.id), [note.id]);

    // Nobody else reads it, joins it, posts in it or is added to it, over either way in.
    assert.equal(await refused("chat.conversation.get", { conversation: own.id }, grace), 404);
    assert.equal(await refused("chat.message.list", { conversation: own.id }, grace), 404);
    assert.equal(await refused("chat.conversation.join", { conversation: own.id }, grace), 404);
    assert.equal(await refused("chat.member.add", { conversation: own.id, people: ["grace"] }, ada), 403);
    assert.equal((await tool("chat_message_list", { conversation: own.id }, grace)).isError, true);
    assert.equal((await tool("chat_message_send", { conversation: own.id, text: "hi" }, grace)).isError, true);
    assert.deepEqual((await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly" }, grace)).results, []);
    assert.ok(!(await ok<ConversationView[]>("chat.conversation.list", {}, grace)).some((entry) => entry.id === own.id));

    // Recipients: Me first, then Ada's spaces and people of the organization; nothing outside before targets exist.
    const partners = await ok<ConversationView>("chat.conversation.create", { kind: "space", name: "Partners", people: ["grace", "hedy"], allowsGuests: true }, ada);
    const internal = await ok<ConversationView>("chat.conversation.create", { kind: "space", name: "Internal", people: ["grace", "bob"] }, ada);
    const mine = await ok<{ results: Recipient[]; more: boolean }>("chat.recipient.search", {}, ada);
    assert.deepEqual(mine.results[0], { kind: "me", name: "ada" });
    for (const id of [partners.id, internal.id]) assert.ok(mine.results.some((entry) => entry.kind === "conversation" && entry.id === id), id);
    for (const id of ["grace", "bob", "hedy"]) assert.ok(mine.results.some((entry) => entry.kind === "member" && entry.id === id), id);
    assert.equal(mine.results.find((entry) => entry.id === "hedy")?.external, true);
    assert.ok(!mine.results.some((entry) => entry.kind === "target" || entry.kind === "outsidePerson"));
    const overMcp = await tool<{ results: Recipient[] }>("chat_recipient_search", { query: "int" }, ada);
    assert.equal(overMcp.isError, false, overMcp.text);
    assert.deepEqual(overMcp.value.results.map((entry) => [entry.kind, entry.id]), [["conversation", internal.id]]);

    // A guest is offered Me, the space that admits them and the people they share it with; never the internal space or Bob.
    const guest = await ok<{ results: Recipient[] }>("chat.recipient.search", {}, hedy);
    const offered = guest.results.map((entry) => `${entry.kind}:${entry.id ?? ""}`);
    assert.equal(offered[0], "me:");
    assert.ok(offered.includes(`conversation:${partners.id}`), offered.join());
    assert.ok(!offered.includes(`conversation:${internal.id}`), offered.join());
    assert.ok(!offered.includes("member:bob"), offered.join());
    assert.ok(!guest.results.some((entry) => entry.kind === "target" || entry.kind === "outsidePerson"));
    const guestOverMcp = await tool<{ results: Recipient[] }>("chat_recipient_search", { query: "int" }, hedy);
    assert.equal(guestOverMcp.isError, false, guestOverMcp.text);
    assert.deepEqual(guestOverMcp.value.results, []);
    // The guest's own conversation is theirs, and Ada's stays Ada's.
    const theirs = await ok<ConversationView>("chat.conversation.self", {}, hedy);
    assert.notEqual(theirs.id, own.id);
    assert.equal(await refused("chat.message.list", { conversation: own.id }, hedy), 404);
    // A source conversation is one the caller reads.
    assert.equal(await refused("chat.recipient.search", { from: own.id }, bob), 404);
  });
}
