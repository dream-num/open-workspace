import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import { coreCapabilities, toolsetsOf } from "@open-workspace/protocol-mcp";
import { accountsServer, bearer, PAGE, type Headers } from "./testing.ts";
import { version } from "./server.ts";

/*
 * Ways in for agents (X7, AGF-016 to AGF-020, decision 0035), against the server with accounts: the address a person
 * copies lists the core tools to an app that signed in once (AGT-12); a refusal names the field, the values there are
 * and the call to make first (AGT-14); an access that ran out mid-session is a 401 that sends the client to sign in
 * again (AGT-15); a create sent again with its key makes one document (AGT-16). The skills and instructions come with
 * the server's version. AGT-13 is the command line's (apps/cli, tests/cli.spec.ts).
 */

type Tool = { name: string; inputSchema: { properties?: Record<string, unknown> } };
type Result = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** The address "Connect an AI assistant" gives, as a person copies it. */
const ADDRESS = "/workspace-api/mcp";

function scenario(name: string, run: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"]) {
    test(`${name} (${kind})`, async (context) => {
      const pg = kind === "postgres" ? await startTestPostgres() : undefined;
      try {
        await run(context, { WORKSPACE_DATABASE: kind, ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }) });
      } finally {
        if (pg) context.after(() => pg.stop());
      }
    });
  }
}

scenario("an app that signed in once at the copied address lists the core tools and makes a document; nothing is installed (AGT-12)", async (context, variables) => {
  const { mcp, call, person, app, capability } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const chat = await app("A chat app", ada, "read write");
  const hello = (await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chat", version: "1" } }, chat.headers, ADDRESS)).body;
  assert.equal(hello.result.serverInfo.version, version);
  assert.match(hello.result.instructions, /^Open Workspace .+: the organization's files/);
  assert.match(hello.result.instructions, /`drive_file_list`/);
  assert.deepEqual(hello.result.capabilities.extensions, { "io.modelcontextprotocol/skills": {} });

  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, chat.headers, ADDRESS)).body;
    tools.push(...result.tools);
    cursor = result.nextCursor;
  } while (cursor);
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, chat.headers)).body as CatalogEntry[];
  const core = catalog.filter((entry) => entry.channels.includes("mcp") && entry.availability.state === "ready" && toolsetsOf(entry).has("core"));
  assert.deepEqual(tools.map((tool) => tool.name), core.map((entry) => toolName(entry.id)).sort());
  for (const name of ["drive_file_list", "office_document_create", "office_sheet_write", "workspace_skills_get"]) assert.ok(tools.some((tool) => tool.name === name), name);
  assert.ok(!tools.some((tool) => tool.name.startsWith("automation_")), "flows are a toolset of their own");
  assert.ok(coreCapabilities.length > 0);

  const made = (await mcp("tools/call", { name: "office_document_create", arguments: { kind: "doc", name: "Trip notes", text: "Day one" } }, chat.headers, ADDRESS)).body.result as Result;
  assert.ok(!made.isError, made.content[0].text);
  const document = JSON.parse(made.content[0].text) as { id: string; name: string };
  const listed = (await capability("drive.file.list", {}, ada)).body as { id: string; name: string }[];
  assert.ok(listed.some((file) => file.id === document.id && file.name === "Trip notes"));

  // Other toolsets are named in the address; one the server does not have is refused with the ones it has.
  const flows = (await mcp("tools/list", {}, chat.headers, `${ADDRESS}?toolsets=flows`)).body.result.tools as Tool[];
  assert.ok(flows.length && flows.every((tool) => tool.name.startsWith("automation_")));
  const pathToolset = (await mcp("tools/list", {}, chat.headers, `${ADDRESS}/flows`)).body.result.tools as Tool[];
  assert.deepEqual(pathToolset.map((tool) => tool.name), flows.map((tool) => tool.name));
  const unknown = await mcp("tools/list", {}, chat.headers, `${ADDRESS}?toolsets=core,nonsense`);
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error.message, /^This server has no toolset nonsense\. It has .*core.*flows/);
  // A toolset chooses what is listed, not what is allowed: a tool of flows is called from the core address.
  const flowsListed = (await mcp("tools/call", { name: "automation_flow_list", arguments: {} }, chat.headers, ADDRESS)).body.result as Result;
  assert.ok(!flowsListed.isError, flowsListed.content[0]?.text);
});

scenario("the skills come with the server's version, by the skills extension, as resources and as a tool reading the same bytes (AGF-018)", async (context, variables) => {
  const { mcp, person, app } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const agent = (await app("An agent", ada, "read")).headers;
  const ask = async (method: string, params: object = {}) => (await mcp(method, params, agent, ADDRESS)).body;
  const { skills } = (await ask("skills/list")).result as { skills: { uri: string; frontmatter: { name: string; metadata: { version: string } }; resources: { uri: string; digest: string; size: number }[] }[] };
  assert.deepEqual(skills.map((skill) => skill.frontmatter.name), ["core", "documents", "sheets"]);
  assert.ok(skills.every((skill) => skill.frontmatter.metadata.version === version));
  const core = skills[0];
  assert.deepEqual((await ask("skills/get", { uri: core.uri })).result.skill, core);
  assert.equal((await ask("skills/get", { uri: "skill://open-workspace/nope/SKILL.md" })).error.code, -32602);
  const listed = (await ask("resources/list")).result.resources as { uri: string; mimeType: string }[];
  assert.deepEqual(listed.map((resource) => resource.uri), skills.map((skill) => skill.uri));
  const read = (await ask("resources/read", { uri: core.uri })).result.contents[0].text as string;
  assert.equal(`sha256:${createHash("sha256").update(read).digest("hex")}`, core.resources[0].digest);
  assert.equal(Buffer.byteLength(read), core.resources[0].size);
  // A client that reads no skills calls the tool, and gets the same bytes.
  const tool = (await ask("tools/call", { name: "workspace_skills_get", arguments: { name: "core" } })).result as Result;
  assert.equal(JSON.parse(tool.content[0].text).text, read);
});

scenario("a range on a sheet that is not there names the field, lists the sheets there are and hints at the lookup; the next call succeeds (AGT-14)", async (context, variables) => {
  const { mcp, person, app } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const agent = (await app("An agent", ada, "read write")).headers;
  const tool = async (name: string, args: object) => (await mcp("tools/call", { name, arguments: args }, agent, ADDRESS)).body.result as Result;
  const book = JSON.parse((await tool("office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Pens", 2]] })).content[0].text) as { id: string };
  const refused = await tool("office_sheet_reshape", { id: book.id, sheet: "Costs", change: "insert_rows", at: 2 });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.structuredContent, {
    code: "invalid_input", message: 'There is no sheet named "Costs". The sheets are: Sheet1.', retryable: false,
    detail: { fields: ["sheet"], allowed: { sheet: ["Sheet1"] } },
    hintCapabilities: ["office.sheet.read"], hint: "Read the workbook with `office_sheet_read` and the file's id alone first: it lists the sheets there are. Then use one of those names.",
  });
  assert.match(refused.content[0].text, /Hint: Read the workbook with `office_sheet_read`/);
  // The agent follows the hint, and its next call succeeds.
  const sheets = JSON.parse((await tool("office_sheet_read", { id: book.id })).content[0].text).sheets as { name: string }[];
  const done = await tool("office_sheet_reshape", { id: book.id, sheet: sheets[0].name, change: "insert_rows", at: 2 });
  assert.ok(!done.isError, done.content[0].text);
});

scenario("an access that runs out mid-session answers 401 with where to sign in again (AGT-15)", async (context, variables) => {
  const { mcp, person, app, capability, database, token } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const agent = await app("An agent", ada, "read write");
  assert.equal((await mcp("tools/list", {}, agent.headers, ADDRESS)).status, 200);
  // The access token the app holds runs out, as one does after an hour.
  const grant = ((await capability("identity.app.list", {}, ada)).body as { grant: string }[])[0].grant;
  const ran = randomBytes(24).toString("base64url");
  await database.apps.putToken(hash(ran), grant, "access", Date.now() - 2 * 60 * 60 * 1000, Date.now() - 1000);
  const answer = await mcp("tools/list", {}, bearer(ran), ADDRESS);
  assert.equal(answer.status, 401);
  assert.equal(answer.headers["www-authenticate"], `Bearer resource_metadata="${PAGE}/.well-known/oauth-protected-resource/workspace-api/mcp"`);
  // The client signs in again with its refresh token, and goes on.
  const renewed = (await token({ grant_type: "refresh_token", client_id: agent.client, refresh_token: agent.tokens.refresh_token })).body as { access_token: string };
  assert.equal((await mcp("tools/list", {}, bearer(renewed.access_token), ADDRESS)).status, 200);
});

scenario("a create that timed out and is sent again with its key makes one document, and answers with the first answer (AGT-16)", async (context, variables) => {
  const { mcp, person, app, capability } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const agent: Headers = (await app("An agent", ada, "read write")).headers;
  const create = async () => (await mcp("tools/call", { name: "office_document_create", arguments: { kind: "doc", name: "Launch plan", idempotencyKey: "launch-plan-1" } }, agent, ADDRESS)).body.result as Result;
  const first = await create();
  const again = await create();
  assert.ok(!first.isError, first.content[0].text);
  assert.deepEqual(again, first);
  const listed = (await capability("drive.file.list", {}, ada)).body as { name: string }[];
  assert.equal(listed.filter((file) => file.name === "Launch plan").length, 1);
  // The same key for another document is refused, with what to do.
  const other = (await mcp("tools/call", { name: "office_document_create", arguments: { kind: "doc", name: "Other", idempotencyKey: "launch-plan-1" } }, agent, ADDRESS)).body.result as Result;
  assert.equal(other.isError, true);
  assert.equal(other.structuredContent?.code, "conflict");
  assert.match(String(other.structuredContent?.hint), /new idempotency key/);
});
