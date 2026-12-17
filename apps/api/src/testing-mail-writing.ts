import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { GrantItem } from "@open-workspace/core/grant";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test", shared = "writing@openworkspace.test";

/** Hold one real provider reply while a person and a delegated program wait in its single W14 slot. */
export async function qualifyWritingAuthority(t: TestContext, engine: "sqlite" | "postgres", url: string, secret: string, proofread = false) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,models,mail", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MAIL_NATIVE_MODE: "test", WORKSPACE_MAIL_NATIVE_URL: url, WORKSPACE_MAIL_NATIVE_SECRET: secret,
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await site.person("admin", "owner"), ada = await site.person("ada", "member"), grace = await site.person("grace", "member");
  await site.database.accounts.addAdministrator("admin@example.com", Date.now());
  await site.database.accounts.claimAdministrator("admin@example.com", "admin");
  const ok = async (id: string, input: object, who: Headers = admin) => {
    const response = await site.capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body;
  };
  await ok("mail.admin.binding.set", { user: "ada", address: alice, bound: true });
  await ok("mail.admin.binding.set", { user: "grace", address: bob, bound: true });
  await ok("mail.shared.create", { address: shared, name: "Writing group" });
  const membership = (sendAs: boolean) => ok("mail.shared.member.set", { mailbox: shared, user: "grace", read: true, sendAs, manage: false });
  await membership(false);
  const { startModelStub, STUB_KEY } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const heard: string[] = [];
  const held = "Describe the agreed delivery date.";
  let reached!: () => void, release!: () => void;
  const admitted = new Promise<void>(resolve => { reached = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  const model = await startModelStub({ onChat: async (prompt: string) => {
    heard.push(prompt);
    if (prompt === held) { reached(); await resumed; }
  } });
  t.after(() => model.close());
  const connection = await ok("models.connection.create", { preset: "openai-compatible", name: "Writing gate", address: model.url, key: STUB_KEY,
    limits: { concurrency: 1, timeoutMs: 30_000 } });
  await ok("models.connection.test", { id: connection.id });
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await ok("models.feature.enable", { feature: "mail.writing", expectedVersion: 0 });
  const feature = proofread ? "mail.draft.proofread" : "mail.draft.suggest";
  const input = (mailbox: string, words: string) => proofread ? { mailbox, body: words } : { mailbox, prompt: words };
  const suggest = (mailbox: string, prompt: string, who: Headers) => site.capability(feature, input(mailbox, prompt), who);
  const allow = (name: string) => site.app(name, ada, { items: [
    { ...kindGrant("mail.mailbox", "read"), resource: { kind: "mail.mailbox", id: alice } },
    { ...kindGrant("models.use", "spend"), resource: { kind: "models.use", id: "mail.compose" } },
  ] });
  const program = await allow("Personal writing client");
  const other = await allow("Second writing client");
  const granted = async (prompt: string, credential = program) => {
    const response = await suggest(alice, prompt, credential.headers);
    return await site.confirm(response.body, ada) ? suggest(alice, prompt, credential.headers) : response;
  };
  const first = await granted("Write an invitation.");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  if (proofread) assert.equal(first.body.text, "stub");
  else assert.match(first.body.text, /Write an invitation/);
  const visible = await ok("mail.mailbox.list", {}, grace);
  assert.deepEqual(visible.mailboxes.find((box: { address: string }) => box.address === shared)?.rights, { read: true, sendAs: false, manage: false });
  assert.equal((await suggest(shared, "Read-only proposal.", grace)).status, 403);
  assert.deepEqual(heard, ["Write an invitation."]);
  await membership(true);
  const pending = suggest(shared, held, grace);
  try {
    await Promise.race([admitted, pending.then(result => { throw new Error("The model was not reached: " + result.status); })]);
    const personal = suggest(shared, "A queued private instruction.", grace);
    const delegated = granted("A queued instruction from the program.");
    const mailboxOnly = granted("A second delegated instruction.", other);
    await t.waitFor(async () => {
      const tasks = await site.database.work.tasks.list({ workspace: "default", states: ["queued"], limit: 20 });
      assert.equal(tasks.filter(task => task.kind === "models." + connection.id + ".call").length, 3);
    }, { timeout: 10_000 });
    const items = await ok("identity.app.grant.list", { app: program.client }, ada) as GrantItem[];
    const spend = items.find(item => item.resource.kind === "models.use" && item.resource.id === "mail.compose");
    assert.ok(spend);
    assert.deepEqual(await ok("identity.app.grant.revoke", { id: spend.id }, ada), { revoked: true });
    const second = await ok("identity.app.grant.list", { app: other.client }, ada) as GrantItem[];
    const read = second.find(item => item.resource.kind === "mail.mailbox" && item.resource.id === alice);
    assert.ok(read);
    assert.deepEqual(await ok("identity.app.grant.revoke", { id: read.id }, ada), { revoked: true });
    await membership(false);
    release();
    for (const result of await Promise.all([pending, personal, delegated, mailboxOnly])) {
      assert.equal(result.status, 403, JSON.stringify(result.body));
      assert.equal(result.body.code, "forbidden");
      assert.equal(result.body.retryable, false);
      assert.equal(result.body.text, undefined);
    }
    assert.deepEqual(heard, ["Write an invitation.", held]);
  } finally { release(); }
  await membership(true);
  assert.ok((await ok(feature, input(shared, "Write a welcome."), grace)).text);
  assert.deepEqual(heard, ["Write an invitation.", held, "Write a welcome."]);
  const history = await (await fetch("http://127.0.0.1:" + model.port + "/stub/requests")).json() as {
    path: string; messages: { role: string; content: string }[]; tools: string[];
  }[];
  const sent = history.filter(entry => entry.path === "/v1/chat/completions");
  assert.equal(sent.length, heard.length);
  for (const [index, request] of sent.entries()) {
    assert.deepEqual(request.messages.map(item => item.role), ["system", "user"]);
    assert.equal(request.messages[1]!.content, heard[index]);
    assert.deepEqual(request.tools, []);
    for (const mailbox of [alice, bob, shared]) assert.ok(!JSON.stringify(request.messages).includes(mailbox));
  }
  if (proofread) {
    const scalar = "\u{1f4e7}";
    const before = heard.length;
    assert.equal((await suggest(shared, scalar.repeat(4000), grace)).status, 200);
    const parts = heard.slice(before);
    assert.ok(parts.length > 1);
    assert.equal(parts.join(""), scalar.repeat(4000));
    assert.ok(parts.every(part => !part.includes("\ufffd")));
    // Each fragment can preserve its own figures yet lose a separator when joined.
    const scripted = await fetch("http://127.0.0.1:" + model.port + "/stub/script", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [
        { text: JSON.stringify({ text: "There are 45 items." }) },
        { text: JSON.stringify({ changes: [] }) },
        { text: JSON.stringify({ changes: [{ original: " and ", replacement: "" }] }) },
      ] }),
    });
    assert.equal(scripted.status, 200);
    for (const draft of ["There are 42 items.", "\u4f60".repeat(3599) + " 42 and 3 items"]) {
      const result = await suggest(shared, draft, grace);
      assert.equal(result.status, 503);
      assert.equal(result.body.text, undefined);
    }
    assert.equal(heard.at(-1), " and 3 items");
    for (const body of [" ", "x".repeat(4001), scalar.repeat(4001)]) assert.equal((await suggest(shared, body, grace)).status, 400);
    assert.equal((await site.capability(feature, { mailbox: shared, body: "Hello", bcc: [alice] }, grace)).status, 400);
    const result = await site.mcp("tools/call", { name: "mail_draft_proofread", arguments: input(shared, "Check this body.") }, grace);
    assert.equal(result.body.result.isError, undefined, JSON.stringify(result.body));
    const { text, changes } = JSON.parse(result.body.result.content[0].text);
    assert.equal(text, "stub");
    assert.deepEqual(changes, [{ start: 0, end: "Check this body.".length, replacement: "stub" }]);
    await membership(false);
    const refused = await site.mcp("tools/call", { name: "mail_draft_proofread", arguments: input(shared, "Withdrawn.") }, grace);
    assert.equal(refused.body.result.isError, true);
    await membership(true);
  }
  const scripted = await fetch("http://127.0.0.1:" + model.port + "/stub/script", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ status: 400 }] }) });
  assert.ok(scripted.ok);
  const unavailable = await suggest(shared, "A permitted request while the provider fails.", grace);
  assert.equal(unavailable.body.code, "unavailable");
  assert.equal(unavailable.status, 503);
}
