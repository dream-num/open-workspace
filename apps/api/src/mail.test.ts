import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer } from "./testing.ts";

/*
 * Mail through the server's ways in (E1, E2): the local test started as a task over HTTP, as `open-workspace add mail
 * --test` starts it; Alice and Bob writing to each other over HTTP and MCP alike; the attachment and `.eml` routes;
 * Admin › Apps › Mail kept from people who do not administer, and from MCP. The Stalwart the local test runs is the
 * stand-in of tests/support, started as a program the way the release would be: no mail server is reached.
 */

const STANDIN = fileURLToPath(new URL("../../../tests/support/stalwart-standin.mjs", import.meta.url));

async function localServer(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-mail-"));
  const server = await compose(readConfig({
    WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MAIL_STALWART_COMMAND: `"${process.execPath}" "${STANDIN}"`,
  }));
  context.after(async () => { await server.close(); rmSync(data, { recursive: true, force: true }); });
  const call = async (method: "GET" | "POST", url: string, payload?: object | Buffer, headers: Record<string, string> = {}) => {
    const response = await server.app.inject({ method, url, payload, headers });
    const text = response.body;
    return { status: response.statusCode, headers: response.headers, raw: response.rawPayload, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
  };
  const capability = (id: string, input: object = {}) => call("POST", `/workspace-api/capabilities/${id}`, input);
  const mcp = async (method: string, params: object) => (await server.app.inject({
    method: "POST", url: "/workspace-api/mcp", payload: { jsonrpc: "2.0", id: 1, method, params }, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
  })).json().result;
  return { call, capability, mcp };
}

async function waited(capability: (id: string, input?: object) => Promise<{ body: { state: string; error?: unknown } }>, id: string) {
  for (let tries = 0; tries < 200; tries++) {
    const task = (await capability("workspace.task.get", { id })).body;
    if (["done", "failed", "cancelled"].includes(task.state)) return task;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("The task did not end.");
}

test("the local test starts as a task, and Alice and Bob mail each other over HTTP and MCP (MAT-01)", async (context) => {
  const { call, capability, mcp } = await localServer(context);
  assert.deepEqual((await capability("mail.instance.get")).body, { mode: "off", available: true, domains: [], version: 0 });
  // The menu of mailboxes is empty, and reading says how to get one.
  assert.deepEqual((await capability("mail.mailbox.list")).body, []);

  const started = (await capability("mail.test.start")).body as { id: string; state: string };
  assert.ok(started.id, JSON.stringify(started));
  const task = await waited(capability, started.id);
  assert.equal(task.state, "done", JSON.stringify(task));
  const instance = (await capability("mail.instance.get")).body;
  assert.deepEqual([instance.mode, instance.testAddresses, instance.domains, instance.health.ok], ["test", ["alice@openworkspace.test", "bob@openworkspace.test"], ["openworkspace.test"], true]);
  assert.equal("adminSecret" in instance, false);

  const [alice, bob] = (await capability("mail.mailbox.list")).body as { id: string; address: string; test: boolean; abilities: { search: string[] } }[];
  assert.deepEqual([alice.address, bob.address, alice.test], ["alice@openworkspace.test", "bob@openworkspace.test", true]);
  assert.ok(alice.abilities.search.includes("hasAttachment"));

  // An attachment goes up through the route, and the message goes out over HTTP.
  const uploaded = await call("POST", `/workspace-api/mail/mailboxes/${alice.id}/blobs?name=notes.txt&type=text/plain`, Buffer.from("Bring the slides."), { "content-type": "application/octet-stream" });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const sent = (await capability("mail.message.send", {
    mailbox: alice.id, sendId: "http-send-0001", to: [{ name: "Bob", email: "bob@openworkspace.test" }], subject: "Monday", text: "Notes attached.", attachments: [uploaded.body],
  })).body;
  assert.deepEqual([sent.state, sent.from, sent.delivery[0].status], ["submitted", "alice@openworkspace.test", "delivered"]);
  // A domain other than the demonstration one is refused.
  const outside = await capability("mail.message.send", { mailbox: alice.id, sendId: "http-send-0002", to: [{ email: "someone@example.com" }], subject: "Out", text: "No." });
  assert.equal(outside.status, 400);
  assert.match(outside.body.message, /openworkspace\.test/);

  // Bob answers over MCP: the tools are there, and they find Alice's message by sender and attachment together.
  const tools = (await mcp("tools/list", {})).tools.map((tool: { name: string }) => tool.name);
  for (const name of ["mail_mailbox_list", "mail_thread_list", "mail_thread_get", "mail_message_send", "mail_send_get"]) assert.ok(tools.includes(name), name);
  assert.ok(!tools.includes("mail_instance_connect"), "administration reaches MCP only where an organization opens it");
  const found = await mcp("tools/call", { name: "mail_thread_list", arguments: { mailbox: bob.id, from: "alice", hasAttachment: true } });
  assert.ok(!found.isError, found.content[0].text);
  const [thread] = JSON.parse(found.content[0].text).threads;
  assert.equal(thread.subject, "Monday");
  const read = JSON.parse((await mcp("tools/call", { name: "mail_thread_get", arguments: { mailbox: bob.id, thread: thread.threadId } })).content[0].text);
  const [message] = read.messages;
  assert.equal(message.attachments[0].name, "notes.txt");
  const bytes = await call("GET", `/workspace-api/mail/mailboxes/${bob.id}/blobs/${message.attachments[0].blobId}?name=notes.txt`);
  assert.deepEqual([bytes.status, bytes.raw.toString()], [200, "Bring the slides."]);
  const original = await call("GET", `/workspace-api/mail/mailboxes/${bob.id}/messages/${message.id}/original`);
  assert.equal(original.status, 200);
  assert.match(String(original.headers["content-disposition"]), /Monday\.eml/);
  assert.match(original.raw.toString(), /Subject: Monday/);

  const reply = await mcp("tools/call", { name: "mail_message_send", arguments: { mailbox: bob.id, sendId: "mcp-reply-0001", to: [{ email: "alice@openworkspace.test" }], subject: "Re: Monday", text: "Thanks!", replyTo: message.id } });
  assert.ok(!reply.isError, reply.content[0].text);
  const conversation = (await capability("mail.thread.list", { mailbox: alice.id, subject: "Monday" })).body;
  assert.deepEqual(conversation.threads.map((entry: { subject: string; count: number }) => [entry.subject, entry.count]), [["Re: Monday", 2]]);
});

test("a remote picture comes through the workspace, only one the message holds, and never with the reader's request (MAIL-060, MAT-10)", async (context) => {
  const { call, capability } = await localServer(context);
  assert.equal((await waited(capability, (await capability("mail.test.start")).body.id)).state, "done");
  const instance = (await capability("mail.instance.get")).body as { address: string };
  const [, bob] = (await capability("mail.mailbox.list")).body as { id: string }[];
  const asked: { url?: string; agent?: string; cookie?: string }[] = [];
  const sender = createServer((request, response) => { asked.push({ url: request.url, agent: request.headers["user-agent"], cookie: request.headers.cookie }); response.writeHead(200, { "Content-Type": "image/gif" }); response.end(Buffer.from("R0lGODlhAQABAAAAACw=", "base64")); });
  await new Promise<void>((done) => sender.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => sender.close(() => done())));
  const picture = `http://127.0.0.1:${(sender.address() as { port: number }).port}/open.gif?who=bob`;
  const raw = ["From: shop@shop.example", "To: bob@openworkspace.test", "Subject: Offers", "Message-ID: <offers@shop.example>", "Content-Type: text/html", "", `<p>Hi</p><img src="${picture}">`].join("\r\n");
  await fetch(`${instance.address}/stub/deliver`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "bob@openworkspace.test", raw }) });
  const [thread] = (await capability("mail.thread.list", { mailbox: bob.id, subject: "Offers" })).body.threads;
  const [message] = (await capability("mail.thread.get", { mailbox: bob.id, thread: thread.threadId })).body.messages;
  assert.equal(message.remoteContent, 1);
  assert.equal(asked.length, 0, "nothing is fetched until the reader asks");
  const route = `/workspace-api/mail/mailboxes/${bob.id}/messages/${message.id}/remote`;
  const shown = await call("GET", `${route}?url=${encodeURIComponent(picture)}`, undefined, { cookie: "reader=secret" });
  assert.deepEqual([shown.status, shown.headers["content-type"]], [200, "image/gif"]);
  assert.deepEqual(asked, [{ url: "/open.gif?who=bob", agent: "Open Workspace image proxy", cookie: undefined }]);
  assert.equal((await call("GET", `${route}?url=${encodeURIComponent("http://127.0.0.1:9/other.gif")}`)).status, 404);
});

test("Mail in Admin is the administrators' alone: a member cannot reach it, and nobody reaches another's mailbox (MAT-01, MAIL-004)", async (context) => {
  const { person, capability } = await accountsServer(context);
  const ada = await person("ada", "member");
  const hedy = await person("hedy", "owner");
  for (const id of ["mail.instance.get", "mail.account.list", "mail.delivery.search"]) {
    assert.equal((await capability(id, {}, ada)).status, 403, id);
  }
  assert.equal((await capability("mail.instance.connect", { address: "https://mail.example.com", adminSecret: "x" }, ada)).status, 403);
  // An organization's owner manages its mailboxes; connecting an instance is the deployment's administrators'.
  assert.equal((await capability("mail.instance.get", {}, hedy)).status, 200);
  assert.equal((await capability("mail.instance.connect", { address: "https://mail.example.com", adminSecret: "x" }, hedy)).status, 403);
  assert.equal((await capability("mail.folder.list", { mailbox: "mb-someone-else" }, ada)).status, 404);
});
