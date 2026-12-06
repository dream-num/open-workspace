import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { flowDslVersion, type FlowDocument, type FlowRunView, type FlowView } from "@open-workspace/automation-server/flows";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Outside connections for flows through the server as it is put together (X6; AGF-013 to AGF-015): an administrator
 * registers an outside service over HTTP and, where the organization opened administration to apps, over MCP; a
 * member's flow calls it through the connection and waits for its signed callback (AGT-10); a flow's first use waits
 * for an administrator's approval, which is audited (AGT-11). On SQLite and on PostgreSQL. The outside service is a
 * stand-in on this machine, which the server reaches over plain HTTP because it runs for the tests
 * (WORKSPACE_TESTING); its signatures are written here from the Standard Webhooks specification, apart from the
 * server's code, so that the two must agree.
 */

interface Call { method: string; path: string; headers: IncomingHttpHeaders; body: string; json: Record<string, unknown> | undefined }

async function outsideService(context: TestContext) {
  const calls: Call[] = [];
  let answer: (call: Call) => { status: number; body?: unknown } = () => ({ status: 202, body: { accepted: true } });
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      let json: Record<string, unknown> | undefined;
      try { json = body ? JSON.parse(body) as Record<string, unknown> : undefined; } catch { json = undefined; }
      const call: Call = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, body, json };
      calls.push(call);
      const { status, body: sent } = answer(call);
      response.writeHead(status, { "content-type": "application/json" }).end(sent === undefined ? "" : JSON.stringify(sent));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  return {
    calls, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    at: (path: string) => calls.filter((call) => call.path.startsWith(`/api${path}`)),
    answer: (next: typeof answer) => { answer = next; },
  };
}

/** A signature as Standard Webhooks defines it: `v1,` and the HMAC-SHA256 of `id.timestamp.body` under the secret after `whsec_`. */
const signature = (secret: string, id: string, timestamp: number, body: string) =>
  `v1,${createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
const signedHeaders = (secret: string, body: string, id = `cb-${Math.random().toString(16).slice(2)}`, timestamp = Math.floor(Date.now() / 1000)): Headers =>
  ({ "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": signature(secret, id, timestamp, body) });

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const settled = (ms = 500) => new Promise((resolve) => setTimeout(resolve, ms));

interface Connection { id: string; name: string; address: string; secretSet: boolean; enabled: boolean; version: number; signingSecret?: string; health?: { ok: boolean; status?: number } }
interface Approval { id: string; state: string; scope: string; flow: { id: string; name: string }; connection: { id: string; name: string }; owner: { id: string }; decidedBy?: { id: string }; note?: string }
interface AuditEntry { capability: string; outcome: string; actor: { id: string }; operation?: { connection?: string; onBehalfOf?: string; resource?: { type: string; id: string }; service?: string; ending?: string } }

async function workspace(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const server = await accountsServer(context, {
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  // After the server's own closing, which was registered first: the database goes once nothing is connected to it.
  if (pg) context.after(() => pg.stop());
  const tool = async <T>(name: string, input: object, headers: Headers): Promise<{ isError?: boolean; text: string; value: T }> => {
    const answer = await server.mcp("tools/call", { name, arguments: input }, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, `${name}: ${JSON.stringify(answer.body)}`);
    const text = result.content[0].text;
    return { ...(result.isError ? { isError: true } : {}), text, value: (result.isError ? undefined : JSON.parse(text)) as T };
  };
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const done = async <T>(name: string, input: object, headers: Headers): Promise<T> => {
    const answer = await tool<T>(name, input, headers);
    assert.equal(answer.isError, undefined, `${name}: ${answer.text}`);
    return answer.value;
  };
  const hedy = await server.person("hedy", "admin");
  const ada = await server.person("ada", "member");
  const bob = await server.person("bob", "member");
  // Administration reaches MCP only where the organization opened it, and only through an app granted `administer`.
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, hedy);
  const console = await server.app("Operations console", hedy, "read write administer");
  const assistant = await server.app("Ada's assistant", ada);
  /** Posts to a callback address as the outside service would: the path of the address it was given, on this server. */
  const callback = (url: string, body: string, headers: Headers) => server.call("POST", new URL(url).pathname, body, headers);
  const run = (id: string, headers: Headers = ada) => ok<FlowRunView>("automation.run.get", { id }, headers);
  const audit = (capability: string) => ok<AuditEntry[]>("admin.audit.list", { capability }, hedy);
  const events = async (type: string) => (await ok<{ type: string; data: Record<string, unknown> }[]>("admin.event.list", { type }, hedy)).map((event) => event.data);
  return { ...server, tool, ok, done, hedy, ada, bob, console, assistant, callback, run, audit, events };
}

const head = (name: string, title: string): FlowDocument["document"] => ({ dsl: flowDslVersion, namespace: "default", name, version: "1.0.0", title });
const exported = (name: string) => ({ as: `\${ $context + { ${name}: . } }` });
const itemInput = { schema: { format: "json" as const, document: { type: "object", required: ["item"], properties: { item: { type: "string" } } } } };

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AGT-10 a flow calls an outside service through a connection an administrator authorized and waits for its signed callback, over HTTP and MCP`, async (context) => {
    const { ok, done, tool, capability, hedy, ada, bob, console, assistant, callback, run, audit, events } = await workspace(context, engine);
    const service = await outsideService(context);

    // Over HTTP, an administrator registers the service: requests signed, two operations, Ada alone may use it.
    const erp = await ok<Connection>("automation.admin.connection.create", {
      name: "ERP", address: service.address, proof: { kind: "signed" },
      operations: [{ name: "orders.create", method: "POST", path: "/orders", description: "Places an order." }, { name: "orders.list", method: "GET", path: "/orders" }],
      users: { people: ["ada"] }, data: { kinds: ["input"] }, approval: { firstUse: false },
    }, hedy);
    assert.match(erp.signingSecret ?? "", /^whsec_/, "the signing secret is answered once");
    const signing = erp.signingSecret!;
    // Over MCP, opened to an app that administers, a second one proved by a key, which is never shown again.
    const billing = await done<Connection>("automation_admin_connection_create", {
      name: "Billing", address: service.address, proof: { kind: "key", header: "X-Api-Key" }, secret: "k-4be1-test",
      operations: [{ name: "invoices.create", method: "POST", path: "/invoices" }], users: { everyone: true }, data: { kinds: ["outside"] }, approval: { firstUse: false },
    }, console.headers);
    const listed = await done<Connection[]>("automation_admin_connection_list", {}, console.headers);
    assert.deepEqual(listed.map((entry) => [entry.name, entry.secretSet, "signingSecret" in entry]), [["Billing", true, false], ["ERP", false, false]]);
    assert.equal(JSON.stringify(listed).includes("k-4be1-test"), false, "a key is only said to be set");
    assert.equal(JSON.stringify(listed).includes(signing), false);
    // A member manages nothing, and an app without `administer` does not either.
    assert.equal((await capability("automation.admin.connection.list", {}, ada)).status, 403);
    assert.equal((await tool("automation_admin_connection_list", {}, assistant.headers)).isError, true);
    // A test asks the service with the connection's proof and records how it went.
    const tested = await ok<{ ok: boolean; status: number; connection: Connection }>("automation.admin.connection.test", { id: billing.id }, hedy);
    assert.deepEqual([tested.ok, tested.status, tested.connection.health?.ok], [true, 202, true]);
    assert.equal(service.calls.at(-1)?.headers["x-api-key"], "k-4be1-test");
    // An address the server may not reach for someone else is refused when it is given.
    const metadata = await capability("automation.admin.connection.create", { name: "Metadata", address: "http://169.254.169.254/latest", proof: { kind: "signed" } }, hedy);
    assert.equal(metadata.status, 400);

    // Ada's assistant sees what she may use in a flow: what a step names, and nothing of how it is reached.
    const usable = await done<{ id: string; name: string; operations: { name: string }[]; address?: string }[]>("automation_connection_list", {}, assistant.headers);
    assert.deepEqual(usable.map((entry) => [entry.name, entry.operations.map((operation) => operation.name), entry.address]), [["Billing", ["invoices.create"], undefined], ["ERP", ["orders.create", "orders.list"], undefined]]);
    assert.deepEqual((await ok<{ name: string }[]>("automation.connection.list", {}, bob)).map((entry) => entry.name), ["Billing"], "Bob is not named on ERP");

    // Over MCP, the assistant makes the flow: place the order and wait for the service to confirm it, then bill it.
    const definition: FlowDocument = {
      document: head("orders", "Order and bill"), input: itemInput,
      do: [
        { order: { call: "automation.connection.wait:1@default", export: exported("order"), with: {
          connection: erp.id, operation: "orders.create", body: { item: "${ $workflow.input.item }" }, timeoutSeconds: 60, schema: { type: "object", required: ["order"], properties: { order: { type: "integer" } } },
        } } },
        { bill: { call: "automation.connection.call:1@default", export: exported("bill"), with: { connection: billing.id, operation: "invoices.create", body: { order: "${ $context.order.body.order }" } } } },
      ],
    };
    const flow = await done<FlowView>("automation_flow_create", { definition }, assistant.headers);
    const checked = await done<{ findings: { severity: string; code: string }[] }>("automation_flow_verify", { id: flow.id, revision: flow.draftRevision }, assistant.headers);
    assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error"), []);
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);
    // Her assistant starts it over MCP: the run is the app's, and each step that leaves the workspace asks Ada first
    // (decision 0042, AGP-031, section 13 item 2). The run waits for her confirmation, which her assistant cannot give;
    // she approves it, and the step runs once.
    const started = await done<{ run: string }>("automation_flow_run", { id: flow.id, mode: "live", input: { item: "Pens" } }, assistant.headers);
    const confirm = async (step: number) => {
      const asking = await until(() => run(started.run), (view) => view.state === "failed" || (view.state === "waiting" && view.steps[step]?.awaiting?.for === "request"));
      assert.equal(asking.state, "waiting", JSON.stringify(asking.steps));
      const request = asking.steps[step].awaiting!.request!;
      assert.match(asking.reason ?? "", /^Waiting for ada to approve/i);
      assert.equal((await tool("workspace_request_decide", { id: request, decision: "approve" }, assistant.headers)).isError, true, "an app does not decide for its person");
      await ok("workspace.request.get", { id: request }, ada);
      await ok("workspace.request.decide", { id: request, decision: "approve" }, ada);
      return request;
    };
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(service.at("/orders").length, 0, "nothing is sent before Ada's yes");
    const ordering = await confirm(0);

    // The call carries the connection's proof: signed with its secret, by the scheme the service checks itself.
    const [placed] = await until(() => service.at("/orders").filter((call) => call.method === "POST"), (all) => all.length >= 1);
    assert.equal(placed.headers["webhook-signature"], signature(signing, String(placed.headers["webhook-id"]), Number(placed.headers["webhook-timestamp"]), placed.body));
    assert.equal(placed.json?.item, "Pens");
    const address = String(placed.headers["workspace-callback-url"]);
    assert.equal((placed.json?.callback as { url: string }).url, address);
    assert.match(new URL(address).pathname, /^\/workspace-api\/automation\/callbacks\/[A-Za-z0-9_-]{40,}$/);
    // The run waits, and says so, to its owner over MCP as on the page.
    const waiting = await until(() => done<FlowRunView>("automation_run_get", { id: started.run }, assistant.headers), (view) => view.state === "waiting");
    assert.equal(waiting.reason, "Waiting for ERP to call back.");
    assert.deepEqual([waiting.steps[0].state, waiting.steps[0].waiting?.for, waiting.steps[0].waiting?.connection], ["waiting", "callback", erp.id]);
    assert.equal(service.at("/invoices").filter((call) => call.method === "POST").length, 0);

    // A callback signed with another secret, one whose body is not what the step waits for, and an unsigned one are refused.
    const body = JSON.stringify({ order: 7 });
    assert.equal((await callback(address, body, signedHeaders("whsec_" + Buffer.from("another secret, 32 bytes long....").toString("base64"), body))).status, 401);
    assert.equal((await callback(address, body, { "content-type": "application/json" })).status, 401);
    const tampered = signedHeaders(signing, body);
    assert.equal((await callback(address, JSON.stringify({ order: 8 }), tampered)).status, 401, "a body changed after it was signed");
    const malformed = JSON.stringify({ confirmed: true });
    const refused = await callback(address, malformed, signedHeaders(signing, malformed));
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_input"]);
    assert.equal((await run(started.run)).state, "waiting", "a refused callback leaves the run waiting");

    // The right one resumes the flow, once; its next step, which bills, asks Ada again.
    const good = signedHeaders(signing, body);
    assert.deepEqual((await callback(address, body, good)).status, 202);
    const invoicing = await confirm(1);
    assert.notEqual(invoicing, ordering, "each act is confirmed on its own");
    const ended = await until(() => run(started.run), (view) => view.state === "done" || view.state === "failed");
    assert.equal(ended.state, "done", JSON.stringify(ended.steps));
    assert.deepEqual(ended.steps.map((step) => [step.name, step.state]), [["order", "done"], ["bill", "done"]]);
    assert.deepEqual(ended.steps[0].outputValue, { state: "received", status: 202, body: { order: 7 } });
    const [billed] = service.at("/invoices").filter((call) => call.method === "POST");
    assert.deepEqual([billed.headers["x-api-key"], billed.json], ["k-4be1-test", { order: 7 }], "the second call carries its connection's key");
    // The same callback again, and a new one, are refused: the address is valid once.
    assert.deepEqual([(await callback(address, body, good)).status, (await callback(address, body, signedHeaders(signing, body))).status], [409, 409]);
    await settled();
    assert.equal(service.at("/invoices").filter((call) => call.method === "POST").length, 1, "the flow went on once");

    // A late callback: the step waits a second, the run takes its timeout branch, and the address is gone.
    const hurried: FlowDocument = {
      document: head("hurried", "Order in a hurry"), input: itemInput,
      do: [
        { order: { call: "automation.connection.wait:1@default", export: exported("order"), with: { connection: erp.id, operation: "orders.create", body: { item: "${ $workflow.input.item }" }, timeoutSeconds: 1 } } },
        { outcome: { set: { timedOut: "${ $context.order.state == \"timeout\" }" }, export: exported("outcome") } },
      ],
    };
    const late = await ok<FlowView>("automation.flow.create", { definition: hurried }, ada);
    await ok("automation.flow.turnon", { id: late.id, revision: late.draftRevision }, ada);
    const lateRun = await ok<{ run: string }>("automation.flow.run", { id: late.id, mode: "live", input: { item: "Ink" } }, ada);
    const timedOut = await until(() => run(lateRun.run), (view) => view.state === "done" || view.state === "failed");
    assert.equal(timedOut.state, "done", JSON.stringify(timedOut.steps));
    assert.deepEqual([timedOut.steps[0].outputValue, timedOut.steps[1].outputValue], [{ state: "timeout", status: 202 }, { timedOut: true }]);
    const lateAddress = String(service.at("/orders").filter((call) => call.json?.item === "Ink")[0].headers["workspace-callback-url"]);
    const tooLate = await callback(lateAddress, body, signedHeaders(signing, body));
    assert.deepEqual([tooLate.status, tooLate.body.code], [410, "precondition_failed"]);
    // A callback signed long ago is not taken either, whatever its address: a recorded one cannot be sent again later.
    assert.equal((await callback(lateAddress, body, signedHeaders(signing, body, "cb-old", Math.floor(Date.now() / 1000) - 3600))).status, 401);
    assert.equal((await callback("http://x/workspace-api/automation/callbacks/" + "a".repeat(43), body, signedHeaders(signing, body))).status, 404);

    // With the connection turned off, over MCP by the console, the step stops with the reason.
    const off = await done<Connection>("automation_admin_connection_update", { id: erp.id, expectedVersion: erp.version, enabled: false }, console.headers);
    assert.equal(off.enabled, false);
    const stopped = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live", input: { item: "Paper" } }, ada);
    const failed = await until(() => run(stopped.run), (view) => view.state === "failed" || view.state === "done" || view.state === "waiting");
    assert.deepEqual([failed.state, failed.steps[0].error?.code, failed.steps[0].error?.message], ["failed", "not_enabled", "The connection ERP is turned off."]);
    assert.match(failed.steps[0].error?.hint ?? "", /Admin › Apps › Connections for flows/);
    assert.equal(service.at("/orders").filter((call) => call.json?.item === "Paper").length, 0);
    assert.equal((await ok<{ name: string }[]>("automation.connection.list", {}, ada)).some((entry) => entry.name === "ERP"), false);

    // Without the connection: removed, a flow that names it stops at the step, and no longer passes its checks.
    const direct = await ok<FlowView>("automation.flow.create", { definition: {
      document: head("bill", "Bill"), do: [{ bill: { call: "automation.connection.call:1@default", with: { connection: billing.id, operation: "invoices.create", body: { order: 1 } } } }],
    } }, ada);
    await ok("automation.flow.turnon", { id: direct.id, revision: direct.draftRevision }, ada);
    assert.deepEqual(await ok("automation.admin.connection.remove", { id: billing.id }, hedy), { removed: billing.id });
    const orphan = await ok<{ run: string }>("automation.flow.run", { id: direct.id, mode: "live" }, ada);
    const missing = await until(() => run(orphan.run), (view) => view.state === "failed" || view.state === "done");
    assert.deepEqual([missing.state, missing.steps[0].error?.code], ["failed", "not_found"]);
    assert.match(missing.steps[0].error?.message ?? "", /There is no connection .* in this organization/);
    const recheck = await ok<{ findings: { severity: string; code: string }[] }>("automation.flow.verify", { id: direct.id, revision: direct.draftRevision }, ada);
    assert.deepEqual(recheck.findings.filter((finding) => finding.severity === "error").map((finding) => finding.code), ["connection_not_found"]);
    // A step never names an address: a flow that tries is not a flow that can be turned on.
    const raw = await ok<FlowView>("automation.flow.create", { definition: { document: head("raw", "Raw"), do: [{ fetch: { call: "http", with: { method: "get", endpoint: service.address } } }] } }, ada);
    assert.equal((await capability("automation.flow.turnon", { id: raw.id, revision: raw.draftRevision }, ada)).status, 412);

    // Each call is in the audit log with the flow, whom it ran as, the connection and how it ended; never what was sent.
    const waits = await audit("automation.connection.wait");
    assert.ok(waits.some((entry) => entry.outcome === "done" && entry.actor.id === "ada" && entry.operation?.connection === erp.id && entry.operation.resource?.id === flow.id && entry.operation.onBehalfOf === "ada" && entry.operation.service === "orders.create"));
    assert.ok(waits.some((entry) => entry.outcome === "not_enabled" && entry.operation?.connection === erp.id));
    assert.ok((await audit("automation.connection.call")).some((entry) => entry.outcome === "not_found" && entry.operation?.resource?.id === direct.id));
    assert.equal(JSON.stringify(waits).includes("Pens"), false);
    // What was refused is recorded, with why.
    const refusals = (await audit("automation.callback.refused")).map((entry) => entry.operation?.ending).sort();
    assert.deepEqual(refusals, ["body", "late", "signature", "signature", "signature", "signature", "used", "used"]);
    assert.deepEqual([...new Set((await events("automation.callback.refused")).map((data) => data.reason))].sort(), ["body", "late", "signature", "used"]);
    assert.equal((await events("automation.callback.received")).length, 1);
    assert.equal((await events("automation.callback.expired")).length, 1);
    assert.ok((await events("automation.connection.changed")).some((data) => data.connection === billing.id && data.change === "removed"));
  });

  test(`${engine}: AGT-11 a flow's first use of a connection waits for an administrator's approval, which is audited, over HTTP and MCP`, async (context) => {
    const { ok, done, tool, capability, hedy, ada, console, assistant, run, audit, events } = await workspace(context, engine);
    const service = await outsideService(context);
    service.answer(() => ({ status: 200, body: { id: 41 } }));

    // The policy: a flow's first use of the connection needs an administrator. It is what a connection asks unless told otherwise.
    const crm = await ok<Connection & { approval: { firstUse: boolean } }>("automation.admin.connection.create", {
      name: "CRM", address: service.address, proof: { kind: "key" }, secret: "crm-key-for-tests",
      operations: [{ name: "leads.create", method: "POST", path: "/leads" }], users: { everyone: true }, data: { kinds: ["input"] },
    }, hedy);
    assert.equal(crm.approval.firstUse, true);

    const definition: FlowDocument = {
      document: head("leads", "Add a lead"), input: itemInput,
      do: [{ lead: { call: "automation.connection.call:1@default", export: exported("lead"), with: { connection: crm.id, operation: "leads.create", body: { name: "${ $workflow.input.item }" } } } }],
    };
    const flow = await ok<FlowView>("automation.flow.create", { definition }, ada);
    // The checks say beforehand that the first run will wait.
    const checked = await done<{ findings: { severity: string; code: string; message: string }[] }>("automation_flow_verify", { id: flow.id, revision: flow.draftRevision }, assistant.headers);
    assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error"), []);
    assert.ok(checked.findings.some((finding) => finding.code === "approval_needed" && finding.message.includes("CRM")));
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);

    // Her assistant starts it over MCP. First Ada confirms the act her assistant's run makes, as in AGT-10.
    const first = await done<{ run: string }>("automation_flow_run", { id: flow.id, mode: "live", input: { item: "Grace" } }, assistant.headers);
    const confirming = await until(() => run(first.run), (view) => view.state !== "queued" && view.state !== "running");
    assert.deepEqual([confirming.state, confirming.steps[0].awaiting?.for], ["waiting", "request"], JSON.stringify(confirming.steps));
    await ok("workspace.request.get", { id: confirming.steps[0].awaiting!.request! }, ada);
    await ok("workspace.request.decide", { id: confirming.steps[0].awaiting!.request!, decision: "approve" }, ada);
    // Then the flow waits for the connection's approval and says so; nothing has been sent.
    const waiting = await until(() => done<FlowRunView>("automation_run_get", { id: first.run }, assistant.headers), (view) => (view.state === "waiting" && view.steps[0].waiting !== undefined) || view.state === "failed" || view.state === "done");
    assert.deepEqual([waiting.state, waiting.reason], ["waiting", "Waiting for an administrator to approve this flow's use of CRM."]);
    assert.deepEqual([waiting.steps[0].state, waiting.steps[0].waiting?.for, waiting.steps[0].waiting?.connection], ["waiting", "approval", crm.id]);
    assert.equal(service.at("/leads").length, 0);
    assert.deepEqual((await ok<{ id: string; state: string; reason?: string }[]>("automation.run.list", { format: "document", state: "waiting" }, ada)).map((entry) => [entry.id, entry.reason]), [[first.run, waiting.reason]]);
    // Its owner and the administrators are told by an event that names the flow and the connection.
    const [asked] = await events("automation.approval.requested");
    assert.deepEqual([asked.connection, asked.flow, asked.owner, asked.scope], [crm.id, flow.id, "ada", "flow"]);
    assert.ok((await events("automation.run.waiting")).some((data) => data.id === first.run && data.for === "approval"));

    // Only an administrator answers. The console lists what waits and approves it, over MCP.
    const [pending] = await done<Approval[]>("automation_admin_approval_list", { state: "pending" }, console.headers);
    assert.deepEqual([pending.id, pending.flow, pending.connection.name, pending.owner.id, pending.scope], [asked.id, { id: flow.id, name: "Add a lead" }, "CRM", "ada", "flow"]);
    assert.equal((await capability("automation.admin.approval.decide", { id: pending.id, decision: "approve" }, ada)).status, 403);
    assert.equal((await tool("automation_admin_approval_decide", { id: pending.id, decision: "approve" }, assistant.headers)).isError, true);
    assert.equal(service.at("/leads").length, 0);
    const approved = await done<Approval>("automation_admin_approval_decide", { id: pending.id, decision: "approve", note: "Reviewed with sales." }, console.headers);
    assert.deepEqual([approved.state, approved.decidedBy?.id, approved.note], ["approved", "hedy", "Reviewed with sales."]);

    // Once approved it runs: the run that waited goes on, and the next does not wait.
    const ended = await until(() => run(first.run), (view) => view.state === "done" || view.state === "failed");
    assert.equal(ended.state, "done", JSON.stringify(ended.steps));
    assert.deepEqual(ended.steps[0].outputValue, { status: 200, body: { id: 41 } });
    assert.deepEqual(service.at("/leads").map((call) => [call.headers.authorization, call.json]), [["Bearer crm-key-for-tests", { name: "Grace" }]]);
    const second = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live", input: { item: "Ada" } }, ada);
    assert.equal((await until(() => run(second.run), (view) => view.state !== "queued" && view.state !== "running")).state, "done");
    assert.equal(service.at("/leads").length, 2);

    // The approval is audited with who gave it, for which flow, whose, and which connection.
    const given = await audit("automation.approval.approved");
    assert.deepEqual(given.map((entry) => [entry.actor.id, entry.outcome, entry.operation?.connection, entry.operation?.resource, entry.operation?.onBehalfOf]),
      [["hedy", "done", crm.id, { workspace: "default", type: "automation.flow", id: flow.id }, "ada"]]);
    assert.ok((await audit("automation.admin.approval.decide")).some((entry) => entry.actor.id === "hedy" && entry.outcome === "done"));
    assert.ok((await audit("automation.admin.approval.decide")).some((entry) => entry.actor.id === "ada" && entry.outcome === "forbidden"), "what was refused is in the log as well");
    assert.deepEqual((await events("automation.approval.decided")).map((data) => [data.id, data.decision, data.by, data.owner]), [[pending.id, "approved", "hedy", "ada"]]);

    // Another flow, declined over HTTP with the reason: its run fails and says why. Approval is each flow's.
    const other = await ok<FlowView>("automation.flow.create", { definition: { ...definition, document: head("leads-2", "Add a lead again") } }, ada);
    await ok("automation.flow.turnon", { id: other.id, revision: other.draftRevision }, ada);
    const third = await ok<{ run: string }>("automation.flow.run", { id: other.id, mode: "live", input: { item: "Hopper" } }, ada);
    await until(() => run(third.run), (view) => view.state === "waiting");
    const [again] = await ok<Approval[]>("automation.admin.approval.list", { state: "pending" }, hedy);
    assert.equal(again.flow.id, other.id);
    await ok("automation.admin.approval.decide", { id: again.id, decision: "decline", note: "Not for sales data." }, hedy);
    const declined = await until(() => run(third.run), (view) => view.state === "failed" || view.state === "done");
    assert.deepEqual([declined.state, declined.steps[0].error?.code, declined.steps[0].error?.message], ["failed", "forbidden", "An administrator declined this flow's use of CRM: Not for sales data."]);
    assert.equal(service.at("/leads").length, 2);

    // The policy may also name kinds of data whose sending each run needs approved (AGF-015).
    await ok("automation.admin.connection.update", { id: crm.id, expectedVersion: crm.version, approval: { firstUse: false, kinds: ["input"] } }, hedy);
    const fourth = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live", input: { item: "Lovelace" } }, ada);
    const perRun = await until(() => run(fourth.run), (view) => view.state === "waiting" || view.state === "done" || view.state === "failed");
    assert.deepEqual([perRun.state, perRun.reason], ["waiting", "Waiting for an administrator to approve sending input data to CRM in this run."]);
    const [each] = await ok<(Approval & { kinds?: string[]; run?: string })[]>("automation.admin.approval.list", { state: "pending" }, hedy);
    assert.deepEqual([each.scope, each.run, each.kinds], ["run", fourth.run, ["input"]]);
    await ok("automation.admin.approval.decide", { id: each.id, decision: "approve" }, hedy);
    assert.equal((await until(() => run(fourth.run), (view) => view.state === "done" || view.state === "failed")).state, "done");
    assert.equal(service.at("/leads").length, 3);
  });

  test(`${engine}: a run that waits for a callback survives a restart, and so does the end of its time (AGF-014, EVT-04)`, async (context) => {
    const service = await outsideService(context);
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const data = mkdtempSync(join(tmpdir(), "workspace-connections-"));
    const config = readConfig({
      WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_DATABASE: engine,
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
    // A workspace of one's own: its one person owns the organization, and so administers it.
    const start = async () => {
      const composed = await compose(config);
      const post = async (url: string, payload: object | string, headers: Headers = {}) => {
        const response = await composed.app.inject({ method: "POST", url, payload, headers });
        return { status: response.statusCode, body: response.body ? response.json() : undefined };
      };
      const ok = async <T>(id: string, input: object = {}): Promise<T> => {
        const answer = await post(`/workspace-api/capabilities/${id}`, input);
        assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
        return answer.body as T;
      };
      return { composed, post, ok };
    };
    let server = await start();
    context.after(async () => {
      await server.composed.close();
      await pg?.stop();
      removeTestDirectory(data);
    });

    const erp = await server.ok<Connection>("automation.admin.connection.create", {
      name: "ERP", address: service.address, proof: { kind: "signed" }, operations: [{ name: "orders.create", method: "POST", path: "/orders" }],
      users: { everyone: true }, data: { kinds: ["input"] }, approval: { firstUse: false },
    });
    const waitFor = (seconds: number): FlowDocument => ({
      document: head(`orders-${seconds}`, `Order within ${seconds} seconds`), input: itemInput,
      do: [{ order: { call: "automation.connection.wait:1@default", export: exported("order"), with: { connection: erp.id, operation: "orders.create", body: { item: "${ $workflow.input.item }" }, timeoutSeconds: seconds } } }],
    });
    const runs: string[] = [];
    for (const [seconds, item] of [[300, "Pens"], [2, "Ink"]] as const) {
      const flow = await server.ok<FlowView>("automation.flow.create", { definition: waitFor(seconds) });
      await server.ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
      runs.push((await server.ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live", input: { item } })).run);
    }
    const state = async (id: string) => (await server.ok<FlowRunView>("automation.run.get", { id }));
    await until(() => Promise.all(runs.map(state)), (views) => views.every((view) => view.state === "waiting") || views.some((view) => view.state === "failed"));
    assert.deepEqual((await Promise.all(runs.map(state))).map((view) => view.state), ["waiting", "waiting"]);
    const address = String(service.at("/orders").find((call) => call.json?.item === "Pens")!.headers["workspace-callback-url"]);

    // The server stops and another starts on the same data: nothing of the waits was only in memory.
    await server.composed.close();
    server = await start();
    assert.equal((await state(runs[0])).state, "waiting");
    const body = JSON.stringify({ order: 9 });
    assert.equal((await server.post(new URL(address).pathname, body, signedHeaders(erp.signingSecret!, body))).status, 202);
    const [received, timedOut] = await until(() => Promise.all(runs.map(state)), (views) => views.every((view) => view.state === "done" || view.state === "failed"));
    assert.deepEqual([received.state, received.steps[0].outputValue], ["done", { state: "received", status: 202, body: { order: 9 } }]);
    assert.deepEqual([timedOut.state, timedOut.steps[0].outputValue], ["done", { state: "timeout", status: 202 }], "the wait whose time ran out across the restart ended as well");
    assert.equal(service.at("/orders").length, 2, "the service was called once for each run, not again after the restart");
  });
}
