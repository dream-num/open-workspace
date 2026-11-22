import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, withTree, WorkspaceApiError, type CapabilityTable } from "./client.ts";

/*
 * The client without a server: the key a command keeps across its attempts, what is sent again and what is not, and
 * the refusal that says a result is unknown (AGT-09, AGT-16, AGF-019).
 */

type Sent = { url: string; headers: Record<string, string>; body: unknown };
const table: CapabilityTable = { "notes.note.add": { kind: "command", execution: "inline" }, "notes.note.list": { kind: "query", execution: "inline" } };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function server(answers: (() => Response | Promise<Response>)[]) {
  const sent: Sent[] = [];
  const waits: number[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    const next = answers.shift();
    if (!next) throw new Error("no answer planned");
    return next();
  };
  return { sent, waits, options: { server: "https://workspace.example/", fetch: fetch as typeof globalThis.fetch, token: "t0k", sleep: async (ms: number) => { waits.push(ms); } } };
}

test("a command keeps one key across its attempts, so a call that got no answer is not done twice (AGT-16)", async () => {
  const { sent, waits, options } = server([() => { throw new TypeError("fetch failed"); }, () => json(200, { id: "n1" })]);
  const client = createClient(options, table);
  assert.deepEqual(await client.call("notes.note.add", { text: "Buy milk" }), { id: "n1" });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].url, "https://workspace.example/workspace-api/capabilities/notes.note.add");
  assert.equal(sent[0].headers.Authorization, "Bearer t0k");
  assert.ok(sent[0].headers["Idempotency-Key"], "a command is sent with a key");
  assert.equal(sent[1].headers["Idempotency-Key"], sent[0].headers["Idempotency-Key"]);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 1000 && waits[0] < 2000, "the first pause is about a second");
});

test("the key the caller gives is the one sent, every time (AGT-09)", async () => {
  const { sent, options } = server([() => json(200, { id: "n1" }), () => json(200, { id: "n1" })]);
  const client = createClient(options, table);
  await client.call("notes.note.add", { text: "a" }, { idempotencyKey: "plan-42" });
  await client.call("notes.note.add", { text: "a" }, { idempotencyKey: "plan-42" });
  assert.deepEqual(sent.map((each) => each.headers["Idempotency-Key"]), ["plan-42", "plan-42"]);
});

test("a query takes no key, and a refusal not marked retryable is not sent again", async () => {
  const { sent, options } = server([() => json(404, { code: "not_found", message: "There is no such note.", retryable: false })]);
  const client = createClient(options, table);
  await assert.rejects(client.call("notes.note.list", {}), (error: WorkspaceApiError) => {
    assert.equal(error.code, "not_found");
    assert.equal(error.status, 404);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers["Idempotency-Key"], undefined);
});

test("a limit reached is waited out for as long as the server says, then sent again", async () => {
  const { sent, waits, options } = server([
    () => json(429, { code: "rate_limited", message: "Too many calls.", retryable: true, retryAfter: 3 }, { "retry-after": "3" }),
    () => json(200, [{ id: "n1" }]),
  ]);
  assert.deepEqual(await createClient(options, table).call("notes.note.list"), [{ id: "n1" }]);
  assert.equal(sent.length, 2);
  assert.deepEqual(waits, [3000]);
});

test("when no answer ever comes, the refusal says the result is unknown and names the key to send again with (AGF-019)", async () => {
  const failing = () => { throw new TypeError("fetch failed"); };
  const { sent, options } = server([failing, failing, failing]);
  await assert.rejects(createClient(options, table).call("notes.note.add", { text: "x" }, { idempotencyKey: "k-7" }), (error: WorkspaceApiError) => {
    assert.equal(error.code, "unavailable");
    assert.equal(error.status, 0);
    assert.equal(error.retryable, true);
    assert.equal(error.idempotencyKey, "k-7");
    assert.match(error.message, /whether it took effect is unknown/);
    assert.match(error.hint ?? "", /idempotency key k-7/);
    return true;
  });
  assert.equal(sent.length, 3);
});

test("each capability is a function at the path of its id, and a task is followed to its end", async () => {
  const { sent, options } = server([
    () => json(200, { id: "n1" }),
    () => json(200, { id: "t1", state: "running" }),
    () => json(200, { id: "t1", state: "done", output: { pages: 2 } }),
  ]);
  const client = withTree<{ "notes.note.add": { input: { text: string }; output: { id: string } } }, { notes: { note: { add(input: { text: string }): Promise<{ id: string }> } } }>(createClient(options, table), table);
  assert.deepEqual(await client.notes.note.add({ text: "x" }), { id: "n1" });
  assert.deepEqual(await client.wait("t1"), { id: "t1", state: "done", output: { pages: 2 } });
  assert.deepEqual(sent.slice(1).map((each) => [each.url.split("/").pop(), each.body]), [["workspace.task.get", { id: "t1" }], ["workspace.task.get", { id: "t1" }]]);
});
