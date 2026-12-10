import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "@open-workspace/core/live";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * E2's second part through the server's ways in, on both databases, over HTTP and MCP: drafts kept in the mailbox's
 * Drafts, saved again, reopened, sent once and discarded (MAIL-023, MAIL-021); folders and labels with their counts;
 * labels made, put on and deleted; Archive, Delete and Move to Inbox; and new mail told over the live channel to
 * whoever may read the mailbox and nobody else. The mail server is the JMAP stand-in of tests/support, not Stalwart;
 * what a person sees is in tests/mail-folders.spec.ts.
 */

const SECRET = "mail-folders-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test";
const MAIL_EVENTS = ["mail.message.arrived", "mail.message.moved", "mail.draft.changed", "mail.label.changed", "mail.message.labeled", "mail.message.starred"];

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }
interface Summary { id: string; subject: string; labels?: string[]; unread: boolean; starred?: boolean }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: drafts, counts, labels, archive and the Trash over HTTP and MCP, and new mail over the live channel`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const url = await launch(t);
    let events!: Events, tasks!: Tasks;
    const fixture: ServerModule = {
      manifest: { id: "mailflowfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [EVENTS, TASKS] },
      start(_context, services) { events = services.get(EVENTS); tasks = services.get(TASKS); return {}; },
    };
    const made = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,files,drive,automation,mail,mailflowfixture", WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { capability, mcp, person, server } = made;
    const hedy = await person("hedy", "owner");
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async <T = Record<string, unknown>>(name: string, input: object, actor: Headers = ada) => {
      const answer = (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
      assert.ok(!answer.isError, `${name}: ${answer.content[0]?.text}`);
      return JSON.parse(answer.content[0].text) as T;
    };
    const refusedTool = async (name: string, input: object, actor: Headers) => ((await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer).isError;

    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: url, expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: SECRET, expectedVersion: 0 }, hedy);
    await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true }, hedy);
    await ok("mail.admin.binding.set", { user: "grace", address: BOB, bound: true }, hedy);

    // The live channel as Ada's and Grace's Web Mail listen to it.
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = server.app.server.address() as AddressInfo;
    const listen = async (who: Headers) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${LIVE_ROUTE}`, { protocols: [LIVE_PROTOCOL], headers: who } as never);
      const received: EventEnvelope[] = [];
      socket.onmessage = (message) => { const said = JSON.parse(String(message.data)) as LiveServerMessage; if (said.type === "event") received.push((said as { event: EventEnvelope }).event); };
      await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The live channel did not open.")); });
      t.after(() => socket.close());
      socket.send(JSON.stringify({ type: "subscribe", types: MAIL_EVENTS }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      return received;
    };
    const adaHears = await listen(ada);
    const graceHears = await listen(grace);
    const until = async (heard: EventEnvelope[], type: string, ms = 8000) => {
      const end = Date.now() + ms;
      while (!heard.some((event) => event.type === type)) {
        if (Date.now() > end) assert.fail(`No ${type} within ${ms} ms; heard ${heard.map((event) => event.type).join(", ")}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return heard.filter((event) => event.type === type);
    };

    // Grace's Web Mail watches her inbox; mail Ada sends her is told to Grace's page, and not to Ada's.
    const watched = await ok<{ until: number; every: number }>("mail.mailbox.watch", { mailbox: BOB }, grace);
    assert.ok(watched.until > Date.now() && watched.every > 0);
    assert.equal((await capability("mail.mailbox.watch", { mailbox: BOB }, ada)).status, 403, "nobody watches a mailbox they may not read");
    await ok("mail.message.send", { mailbox: ALICE, to: [BOB], subject: "Kickoff", text: "Monday at nine." });
    await ok("mail.mailbox.watch", { mailbox: BOB }, grace);
    const [arrived] = await until(graceHears, "mail.message.arrived");
    assert.equal(arrived.subject, BOB);
    assert.ok(!JSON.stringify(arrived.data).includes("Kickoff"), "the event carries no subject");
    const inbox = (await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB }, grace)).messages;
    assert.deepEqual((arrived.data as { messages: string[] }).messages, [inbox[0].id]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!adaHears.some((event) => event.type === "mail.message.arrived"), "Ada may not read Bob's mailbox and hears nothing of it");

    // Counts over HTTP and MCP alike.
    const counted = await tool<{ folders: { folder: string; total: number; unread: number }[] }>("mail_folder_list", { mailbox: BOB }, grace);
    assert.deepEqual(counted.folders.find((entry) => entry.folder === "inbox"), { folder: "inbox", total: 1, unread: 1 });
    assert.equal((await capability("mail.folder.list", { mailbox: BOB }, ada)).status, 403);

    // Labels: made over MCP, put on over HTTP, found by, deleted with the message kept.
    const { label } = await tool<{ label: { id: string; name: string } }>("mail_label_create", { mailbox: BOB, name: "Projects" }, grace);
    await ok("mail.message.label", { mailbox: BOB, messages: [inbox[0].id], add: [label.id] }, grace);
    const labelled = (await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, label: label.id }, grace)).messages;
    assert.deepEqual(labelled.map((message) => [message.subject, message.labels]), [["Kickoff", [label.id]]]);
    const star = { mailbox: BOB, message: inbox[0].id, starred: true };
    const publish = events.publish.bind(events);
    const outage = t.mock.method(events, "publish", async (...args: Parameters<Events["publish"]>) => {
      const event = await publish(...args);
      if (args[1] === "mail.message.starred") throw new WorkspaceError("unavailable", "Test outbox interruption.", { retryable: true });
      return event;
    });
    try { assert.equal((await capability("mail.message.star", star, grace)).status, 503); } finally { outage.mock.restore(); }
    assert.equal((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB }, grace)).messages[0].starred, true, "the provider committed before the interruption");
    assert.equal((await events.list({ workspace: "default", type: "mail.message.starred", limit: 10 })).length, 0);
    assert.deepEqual(await Promise.all([tool("mail_message_star", star, grace), ok("mail.message.star", star, grace)]), [star, star]);
    assert.equal((await capability("mail.message.star", { ...star, starred: false }, ada)).status, 403);
    assert.equal((await capability("mail.message.star", { ...star, message: "missing" }, grace)).status, 404);
    assert.deepEqual((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, label: label.id }, grace)).messages.map(m => [m.starred, m.unread, m.labels]), [[true, true, [label.id]]]);
    assert.deepEqual((await until(graceHears, "mail.message.starred"))[0].data, star);
    assert.equal((await events.list({ workspace: "default", type: "mail.message.starred", limit: 10 })).length, 1);
    assert.ok(!adaHears.some(event => event.type === "mail.message.starred"));
    await tool("mail_label_rename", { mailbox: BOB, label: label.id, name: "Work" }, grace);
    assert.deepEqual((await ok<{ labels: { name: string; total: number }[] }>("mail.folder.list", { mailbox: BOB }, grace)).labels.map((entry) => [entry.name, entry.total]), [["Work", 1]]);
    assert.equal(await refusedTool("mail_label_create", { mailbox: BOB, name: "Mine" }, ada), true);

    // Archive, Delete and Move to Inbox over both ways in.
    await tool("mail_message_move", { mailbox: BOB, messages: [inbox[0].id], to: "trash" }, grace);
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: BOB }, grace)).total, 0);
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: BOB, folder: "trash" }, grace)).total, 1);
    await ok("mail.message.move", { mailbox: BOB, messages: [inbox[0].id], to: "inbox" }, grace);
    await ok("mail.message.move", { mailbox: BOB, messages: [inbox[0].id], to: "archive" }, grace);
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: BOB }, grace)).total, 0);
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: BOB, folder: "all" }, grace)).total, 1);
    await ok("mail.label.delete", { mailbox: BOB, label: label.id }, grace);
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: BOB, folder: "all" }, grace)).total, 1);
    assert.deepEqual((await until(graceHears, "mail.message.moved")).map((event) => (event.data as { to: string }).to).slice(0, 1), ["trash"]);
    assert.equal((await capability("mail.message.move", { mailbox: BOB, messages: [inbox[0].id], to: "trash" }, ada)).status, 403);

    // A draft: saved over HTTP as one types, saved again over MCP, reopened, sent once over MCP.
    const first = await ok<{ draft: { id: string; to: string[] } }>("mail.draft.save", { mailbox: ALICE, to: [BOB, "gra"], subject: "Agenda", text: "1." });
    assert.deepEqual(first.draft.to, [BOB]);
    const second = await tool<{ draft: { id: string } }>("mail_draft_save", { mailbox: ALICE, draft: first.draft.id, to: [BOB], subject: "Agenda", text: "1. Budget" });
    const drafts = (await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: ALICE, folder: "drafts" })).messages;
    assert.deepEqual(drafts.map((message) => message.id), [second.draft.id]);
    assert.equal((await tool<{ draft: { text: string } }>("mail_draft_get", { mailbox: ALICE, draft: second.draft.id })).draft.text, "1. Budget");
    assert.equal((await capability("mail.draft.get", { mailbox: ALICE, draft: second.draft.id }, grace)).status, 403);
    const sent = await tool<{ state: string }>("mail_draft_send", { mailbox: ALICE, draft: second.draft.id, send: "api-draft-1" });
    assert.equal(sent.state, "submitted");
    assert.deepEqual(await ok("mail.draft.send", { mailbox: ALICE, draft: second.draft.id, send: "api-draft-1" }), sent, "the same send id answers the first outcome");
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: ALICE, folder: "drafts" })).total, 0);
    assert.deepEqual((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB }, grace)).messages.map((message) => message.subject), ["Agenda"]);
    const scrap = await ok<{ draft: { id: string } }>("mail.draft.save", { mailbox: ALICE, subject: "Scrap" });
    await tool("mail_draft_discard", { mailbox: ALICE, draft: scrap.draft.id });
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: ALICE, folder: "drafts" })).total, 0);
    const changes = (await until(adaHears, "mail.draft.changed")).map((event) => (event.data as { state: string }).state);
    assert.ok(changes.includes("saved"));
    assert.ok(!graceHears.some((event) => event.type === "mail.draft.changed"), "Grace hears nothing of Ada's drafts");

    // A program preparing a reply can leave its subject and recipients to the selected message.
    const reply = await tool<{ draft: { id: string } }>("mail_draft_save", { mailbox: BOB, reply: inbox[0].id, messages: [inbox[0].id], text: "Ready for review" }, grace);
    const reopened = await ok<{ draft: { to: string[]; subject: string; text: string } }>("mail.draft.get", { mailbox: BOB, draft: reply.draft.id }, grace);
    assert.deepEqual([reopened.draft.to, reopened.draft.subject, reopened.draft.text], [[ALICE], "Re: Kickoff", "Ready for review"]);
    assert.equal((await ok<{ total: number }>("mail.message.search", { mailbox: BOB, folder: "sent" }, grace)).total, 0);
    assert.equal(await refusedTool("mail_draft_save", { mailbox: BOB, reply: inbox[0].id, text: "Private" }, ada), true);
    const revised = await ok<{ draft: { id: string; attachments: { name: string; blobId: string }[] } }>("mail.draft.save", {
      mailbox: BOB, draft: reply.draft.id, keep: [], messages: [inbox[0].id], text: "Updated review",
    }, grace);
    assert.deepEqual(revised.draft.attachments.map(file => file.name), ["Kickoff.eml"]);
    const snapshot = await tool<{ content: string }>("mail_attachment_get", { mailbox: BOB, message: revised.draft.id, attachment: revised.draft.attachments[0].blobId }, grace);
    const original = await ok<{ content: string }>("mail.message.original.get", { mailbox: BOB, message: inbox[0].id }, grace);
    assert.equal(snapshot.content, original.content);
    await ok("mail.draft.discard", { mailbox: BOB, draft: revised.draft.id }, grace);

    // Each employee activates the same Flow. Only a current reader may see a mailbox event or its inputs.
    assert.ok((await ok<{ name: string }[]>("automation.function.list", {}, grace)).some(item => item.name === "mail.message.star:1@default"));
    const definition = {
      document: { dsl: "1.0.0", namespace: "default", name: "clear-star", version: "1.0.0" },
      schedule: { on: { one: { with: { type: "mail.message.starred", data: { starred: true } } } } },
      do: [{ clear: { call: "mail.message.star:1@default", with: { mailbox: "${ $workflow.input[0].data.mailbox }", message: "${ $workflow.input[0].data.message }", starred: false } } }],
    };
    const activate = async (actor: Headers) => {
      const flow = await ok<{ id: string; draftRevision: number }>("automation.flow.create", { definition }, actor);
      await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, actor);
      return flow.id;
    };
    const reader = await activate(grace), stranger = await activate(ada);
    const runs = (flow: string, actor: Headers) => ok<{ state: string }[]>("automation.run.list", { flow, format: "document" }, actor);
    await ok("mail.message.star", { ...star, starred: false }, grace);
    await Promise.all([ok("mail.message.star", star, grace), tool("mail_message_star", star, grace)]);
    await t.waitFor(async () => {
      await events.dispatch();
      await tasks.tick();
      assert.deepEqual((await runs(reader, grace)).map(run => run.state), ["done"]);
    }, { interval: 25, timeout: 20_000 });
    assert.deepEqual(await runs(stranger, ada), []);
    assert.equal((await ok<{ messages: Summary[] }>("mail.thread.get", { mailbox: BOB, message: star.message }, grace)).messages.find(m => m.id === star.message)?.starred, false);
    assert.deepEqual((await events.list({ workspace: "default", type: "mail.message.starred", limit: 10 })).map(event => (event.data as { starred: boolean }).starred), [false, true, false, true]);
  });
}
