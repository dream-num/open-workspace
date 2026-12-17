import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import { coreCapabilities, toolsetsOf } from "@open-workspace/protocol-mcp";
import { accountsServer, bearer, PAGE, type Headers } from "./testing.ts";
import { installed, version } from "./server.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { Picture } from "@open-workspace/server-core/capabilities";
import type { ServerModule } from "@open-workspace/server-core/module";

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
      const directory = mkdtempSync(join(tmpdir(), "workspace-agent-tests-"));
      try {
        await run(context, { WORKSPACE_DATA: directory, WORKSPACE_DATABASE: kind, ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }) });
      } finally {
        if (pg) context.after(() => pg.stop());
        context.after(() => removeTestDirectory(directory));
      }
    });
  }
}

scenario("an app that signed in once at the copied address lists the core tools and makes a document; nothing is installed (AGT-12)", async (context, variables) => {
  const { mcp, call, person, app, capability } = await accountsServer(context, { ...variables, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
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

scenario("the compact MCP and CLI adapters discover one schema and read one skill through the same grants", async (context, variables) => {
  const { call, mcp, person, app } = await accountsServer(context, variables);
  const member = await person("ada", "member");
  const { headers } = await app("Agent directory", member, "read");
  const compact = ADDRESS + "/agent";
  const cli = async (payload: object) => call("POST", "/workspace-api/capabilities", payload, { ...headers, "x-workspace-client": "cli" });
  const listed = (await mcp("tools/list", {}, headers, compact)).body.result;
  assert.deepEqual(listed.tools, (await cli({})).body);
  assert.deepEqual(listed.tools.map((tool: Tool) => tool.name), [
    "find_workspace_tools", "describe_workspace_tool", "call_workspace_tool", "read_workspace_context",
  ]);
  const both = async (tool: string, args: object) => {
    const remote = (await mcp("tools/call", { name: tool, arguments: args }, headers, compact)).body.result;
    assert.ok(!remote.isError, remote.content[0].text);
    const response = await cli({ tool, arguments: args });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(remote.content[0].text), response.body);
    return response.body;
  };
  const found = await both("find_workspace_tools", { query: "drive_file_list" });
  assert.equal(found.tools[0].name, "drive_file_list");
  assert.equal(found.tools[0].inputSchema, undefined);
  assert.equal((await both("describe_workspace_tool", { name: "drive_file_list" })).inputSchema.type, "object");
  await both("call_workspace_tool", { name: "drive_file_list", input: {} });
  const skills = await both("read_workspace_context", { source: "skills", limit: 1 });
  assert.equal(skills.next, 1);
  assert.equal(JSON.parse(skills.items[0]).source, "skill/core");
  const hidden = { name: "drive_folder_create", input: { name: "Denied" } };
  assert.equal((await cli({ tool: "call_workspace_tool", arguments: hidden })).status, 404);
  const denied = (await mcp("tools/call", { name: "call_workspace_tool", arguments: hidden }, headers, compact)).body.result;
  assert.equal(denied.structuredContent.code, "not_found");
  const skill = (await cli({ tool: "read_workspace_context", arguments: { source: "skill/core" } })).body;
  assert.match(skill.items[0], /name: core/);
  assert.equal(JSON.parse(skills.items[0]).version, skill.version);
  assert.equal((await call("POST", "/workspace-api/capabilities", {}, { "x-workspace-client": "cli" })).status, 401);
});

const memberSkills = ["core", "decision-brief", "documents", "host-a-meeting", "manage-a-space", "projects", "sheets", "studio-flows"];

scenario("the skills come with the server's version, by the skills extension, as resources and as a tool reading the same bytes (AGF-018)", async (context, variables) => {
  const { mcp, person, app } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const agent = (await app("An agent", ada, "read")).headers;
  const ask = async (method: string, params: object = {}) => (await mcp(method, params, agent, ADDRESS)).body;
  const { skills } = (await ask("skills/list")).result as { skills: { uri: string; frontmatter: { name: string; metadata: { version: string } }; resources: { uri: string; digest: string; size: number }[] }[] };
  assert.deepEqual(skills.map((skill) => skill.frontmatter.name), memberSkills);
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

scenario("a skill for administrators is listed and read by an administrator, over HTTP and MCP, and does not exist for a member (X9, AGF-018)", async (context, variables) => {
  const { mcp, person, app, capability } = await accountsServer(context, variables);
  const ada = await person("ada", "member");
  const grace = await person("grace", "admin");
  type Listed = { name: string; audience: string; version: string }[];
  const names = (listed: Listed) => listed.map((skill) => skill.name);
  const administration = ["admin-agent-permissions", "admin-agent-rules", "admin-apps", "admin-chat-targets", "admin-drive", "admin-models", "admin-sign-in", "admin-slack", "admin-dingtalk", "admin-workspace-mail"];

  // Over HTTP: added by the parts that own them, with no list edited, and only for whoever administers.
  const forGrace = (await capability("workspace.skills.list", {}, grace)).body as Listed;
  for (const name of [...administration, ...memberSkills]) assert.ok(names(forGrace).includes(name), name);
  assert.ok(forGrace.every((skill) => skill.version === version));
  assert.equal(forGrace.find((skill) => skill.name === "admin-slack")?.audience, "administrators");
  const forAda = (await capability("workspace.skills.list", {}, ada)).body as Listed;
  assert.deepEqual(names(forAda), memberSkills);
  const read = await capability("workspace.skills.get", { name: "admin-slack" }, grace);
  assert.equal(read.status, 200);
  assert.match(read.body.text, /`identity\.platform\.installation\.create`/);
  assert.match(read.body.text, /Never ask for a secret/);
  // For a member it is a name nobody has, answered as one, and the names it offers instead are the member's.
  const refused = await capability("workspace.skills.get", { name: "admin-slack" }, ada);
  assert.equal(refused.status, 404);
  assert.equal(refused.body.message, "There is no skill admin-slack.");
  assert.deepEqual(refused.body.detail.allowed.name, memberSkills);

  // Over MCP: the skills extension, the resources and the tool, by the app's grant.
  const as = async (headers: Headers) => {
    const ask = async (method: string, params: object = {}) => (await mcp(method, params, headers, ADDRESS)).body;
    return {
      ask,
      extension: ((await ask("skills/list")).result.skills as { frontmatter: { name: string } }[]).map((skill) => skill.frontmatter.name),
      resources: ((await ask("resources/list")).result.resources as { name: string }[]).map((resource) => resource.name),
    };
  };
  const administering = await as((await app("Grace's agent", grace, "read write administer")).headers);
  for (const name of administration) {
    assert.ok(administering.extension.includes(name), name);
    assert.ok(administering.resources.includes(name), name);
  }
  const uri = "skill://open-workspace/admin-slack/SKILL.md";
  assert.equal((await administering.ask("skills/get", { uri })).result.skill.uri, uri);
  const text = (await administering.ask("resources/read", { uri })).result.contents[0].text as string;
  assert.match(text, /`identity_platform_installation_create`/);
  const tool = (await administering.ask("tools/call", { name: "workspace_skills_get", arguments: { name: "admin-slack" } })).result as Result;
  assert.equal(JSON.parse(tool.content[0].text).text, text);

  // An administrator's app that was not given administration is told no more than a member's.
  for (const headers of [(await app("Grace's reader", grace, "read")).headers, (await app("Ada's agent", ada, "read")).headers]) {
    const member = await as(headers);
    assert.deepEqual(member.extension, memberSkills);
    assert.deepEqual(member.resources, memberSkills);
    assert.equal((await member.ask("skills/get", { uri })).error.code, -32602);
    assert.match((await member.ask("resources/read", { uri })).error.message, /There is no resource/);
    const hidden = (await member.ask("tools/call", { name: "workspace_skills_get", arguments: { name: "admin-slack" } })).result as Result;
    assert.equal(hidden.isError, true);
    assert.equal(hidden.structuredContent?.code, "not_found");
  }
});

scenario("a range on a sheet that is not there names the field, lists the sheets there are and hints at the lookup; the next call succeeds (AGT-14)", async (context, variables) => {
  const { mcp, person, app } = await accountsServer(context, { ...variables, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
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

scenario("a large picture downloads through an expiring address and a long command response continues without repeating the command", async (context, variables) => {
  let writes = 0;
  let canReadCreatedNote = true;
  const bytes = Buffer.alloc(1024 * 1024 + 1, 23);
  const module: ServerModule = {
    manifest: { id: "previewfixture", version: "1.0.0", platform: 1 },
    start: () => ({ capabilities: [
      { definition: { acts: [{ act: "read", resource: "drive.file" }], id: "previewfixture.image.read", module: "previewfixture", version: 1, kind: "query", description: "Reads a preview.",
        channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, input: { type: "object" }, output: {}, idempotent: true, openWorld: false, execution: "inline", effect: "none" },
        run: () => new Picture(bytes, "image/png") },
      { definition: { acts: [{ act: "create", resource: "drive.file" }], id: "previewfixture.note.create", module: "previewfixture", version: 1, kind: "command", description: "Creates a long note.",
        channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, input: { type: "object" }, output: {}, idempotent: false, openWorld: false, execution: "inline", effect: "write" },
        authorizeResult: () => { if (!canReadCreatedNote) throw new WorkspaceError("forbidden", "The note is no longer shared."); },
        run: () => { writes++; return "x".repeat(100_004); } },
    ] }),
  };
  const { server, data, person, app, mcp, capability } = await accountsServer(context, variables, [...installed, module]);
  const replica = await accountsServer(context, { ...variables, WORKSPACE_DATA: data }, [...installed, module]);
  const ada = await person("ada", "member");
  const agent = await app("Notes", ada, "read write");
  const other = await app("Other app", ada, "read write");
  const tool = async (name: string, args: object) => (await mcp("tools/call", { name, arguments: args }, agent.headers, ADDRESS)).body.result;
  const image = await tool("previewfixture_image_read", {});
  const download = new URL(image.structuredContent.download);
  assert.equal(download.origin, PAGE);
  const read = (headers: Headers) => replica.server.app.inject({ method: "GET", url: download.pathname, headers: { host: new URL(PAGE).host, ...headers } });
  const downloaded = await read(agent.headers);
  assert.equal(downloaded.statusCode, 200);
  assert.deepEqual(downloaded.rawPayload, bytes);
  assert.equal(downloaded.headers["cache-control"], "private, no-store");
  assert.equal((await read(other.headers)).statusCode, 404);
  const changed = await tool("previewfixture_note_create", { idempotencyKey: "a-long-note" });
  assert.equal(changed.structuredContent.truncated, true);
  assert.equal(changed.content[0].text.length, 100_000);
  const resume = async () => (await replica.mcp("tools/call", { name: "workspace_result_continue", arguments: { cursor: changed.structuredContent.cursor } }, agent.headers, ADDRESS)).body.result;
  const rest = await resume();
  assert.equal(rest.content[0].text, "xxxx");
  assert.equal(writes, 1);
  canReadCreatedNote = false;
  assert.equal((await resume()).structuredContent.code, "forbidden");
  assert.equal(writes, 1);
  assert.equal((await replica.server.app.inject({ method: "GET", url: download.pathname, headers: { host: "unconfigured.invalid", ...agent.headers } })).statusCode, 403);
  const badHost = await server.app.inject({ method: "POST", url: ADDRESS, headers: { host: "unconfigured.invalid", ...agent.headers }, payload: { jsonrpc: "2.0", id: 1, method: "skills/list", params: {} } });
  assert.equal(badHost.statusCode, 403);
  const grants = (await capability("identity.app.list", {}, ada)).body as { id?: string; grant: string; name: string }[];
  await capability("identity.app.revoke", { grant: grants.find((item) => item.name === "Notes")!.grant }, ada);
  assert.equal((await read(agent.headers)).statusCode, 401);
});

scenario("separate grants can repeat their own writes while a one-time subscription secret is excluded from receipts", async (context, variables) => {
  const { person, app, mcp, capability } = await accountsServer(context, { ...variables, WORKSPACE_TESTING: "1" });
  const ada = await person("ada", "owner");
  const a = await app("First client", ada, "read write");
  const b = await app("Second client", ada, "read write");
  const invoke = async (headers: Headers, name: string, input: object) => (await mcp("tools/call", { name, arguments: input }, headers, ADDRESS)).body.result;
  const folder = async (headers: Headers, name: string) => {
    const answer = await invoke(headers, "drive_folder_create", { name, idempotencyKey: "weekly-plans" });
    assert.ok(!answer.isError);
    return JSON.parse(answer.content[0].text).id as string;
  };
  const first = await folder(a.headers, "First plans");
  const second = await folder(b.headers, "Second plans");
  assert.notEqual(first, second);
  assert.equal(await folder(a.headers, "First plans"), first);
  assert.equal(await folder(b.headers, "Second plans"), second);
  const input = { address: "http://127.0.0.1:12345/events", types: ["files.file.created"], resource: { type: "drive.file", id: first } };
  // Sending events to an outside address is asked about first: Ada confirms each operation, and the same call then runs.
  const confirmed = async (given: object) => {
    const asked = await invoke(a.headers, "workspace_subscription_create", given);
    assert.deepEqual([asked.isError, asked.structuredContent.detail.resolution, asked.structuredContent.detail.request.state], [true, "approve_yourself", "waiting"]);
    assert.equal((await capability("workspace.request.get", { id: asked.structuredContent.detail.request.id }, ada)).status, 200);
    assert.equal((await capability("workspace.request.decide", { id: asked.structuredContent.detail.request.id, decision: "approve" }, ada)).status, 200);
    return invoke(a.headers, "workspace_subscription_create", given);
  };
  const noKey = await confirmed(input);
  assert.ok(!noKey.isError);
  const initial = await confirmed({ ...input, idempotencyKey: "notify" });
  assert.ok(!initial.isError);
  const subscription = JSON.parse(initial.content[0].text);
  assert.ok(typeof subscription.secret === "string" && subscription.secret.length > 20);
  const again = await invoke(a.headers, "workspace_subscription_create", { ...input, idempotencyKey: "notify" });
  assert.equal(again.structuredContent.code, "conflict");
  // Each confirmed creation ran under its confirmation's own key, and the keyed one keeps a receipt under the caller's
  // key "notify" too, so that its repeat is answered from it rather than asked about again (issue 483). None of the
  // three keeps the one-time secret: each is completed with nothing, and the repeat above is a conflict, not the secret.
  const sql = "SELECT output FROM idempotency_keys WHERE capability = 'workspace.subscription.create'";
  if (variables.WORKSPACE_DATABASE === "postgres") {
    const { Client } = await import("pg");
    const client = new Client({ connectionString: variables.WORKSPACE_DATABASE_URL });
    await client.connect();
    try { assert.deepEqual((await client.query(sql)).rows.map(row => row.output), ["null", "null", "null"]); }
    finally { await client.end(); }
  } else {
    const { default: Database } = await import("libsql");
    const db = new Database(join(variables.WORKSPACE_DATA, "workspace.sqlite"), { readonly: true });
    try { assert.deepEqual((db.prepare(sql).all() as { output: string }[]).map(row => row.output), ["null", "null", "null"]); }
    finally { db.close(); }
  }
  const bob = await person("bob", "member");
  const bobApp = await app("Notes editor", bob);
  const shared = { id: first, subject: { kind: "user", id: "bob" } };
  assert.equal((await capability("drive.access.grant", { ...shared, role: "editor" }, ada)).status, 200);
  const update = () => invoke(bobApp.headers, "drive_file_update", { id: first, name: "Shared plans", idempotencyKey: "rename" });
  const renamed = await update();
  assert.ok(!renamed.isError);
  assert.deepEqual(await update(), renamed);
  assert.equal((await capability("drive.access.revoke", shared, ada)).status, 200);
  const denied = await update();
  assert.equal(denied.isError, true);
  assert.ok(["not_found", "forbidden"].includes(denied.structuredContent.code));
  const records = (await capability("workspace.subscription.list", {}, a.headers)).body as { id: string }[];
  assert.equal(records.filter(entry => entry.id === subscription.id).length, 1);
});
