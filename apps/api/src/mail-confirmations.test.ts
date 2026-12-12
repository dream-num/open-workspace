import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A send an app asks to make is confirmed as what it sends, not as the ids its input names (AGP-031), through HTTP
 * and MCP on both databases. mail.draft.send names a mailbox and a draft: the request shows the draft's recipients
 * and files as the draft holds them, and the approval holds for those. A draft written again with an outside
 * recipient is another act, which asks again; approved, it is sent once. The mail server is the native mail stand-in.
 */

const SECRET = "mail-confirmations-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test", OUTSIDE = "chen@customer.example";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  const upstream = /(http:\/\/\S+)/.exec(line)![1];

  // Lightweight local proxy that counts draft reads and can mutate a draft's recipients in-place after N reads (issue #479).
  const reads = new Map<string, number>();
  const pending = new Map<string, { at: number; to: string[] }>();
  const mutated = new Map<string, string[]>();

  const proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = Buffer.concat(chunks);
    const reqUrl = req.url ?? "/";
    const method = req.method ?? "GET";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host" && k.toLowerCase() !== "content-length") headers[k] = v;
    }

    const msgMatch = /^\/internal\/v1\/mailboxes\/[^/]+\/messages\/([^/?]+)$/.exec(reqUrl);
    if (method === "GET" && msgMatch) {
      const id = decodeURIComponent(msgMatch[1]);
      const count = (reads.get(id) ?? 0) + 1;
      reads.set(id, count);
      const rule = pending.get(id);
      if (rule && count > rule.at) {
        mutated.set(id, rule.to);
        pending.delete(id);
      }
    }

    const reply = await fetch(`${upstream}${reqUrl}`, {
      method,
      headers,
      ...(method !== "GET" && method !== "HEAD" ? { body: bodyBuf } : {}),
    });
    const ct = reply.headers.get("content-type") ?? "";
    let outBuf = Buffer.from(await reply.arrayBuffer());
    if (reply.ok && ct.includes("application/json") && mutated.size > 0) {
      const data = JSON.parse(outBuf.toString("utf8")) as Record<string, unknown>;
      const patch = (m: Record<string, unknown>) => {
        const id = typeof m.id === "string" ? m.id : undefined;
        const to = id ? mutated.get(id) : undefined;
        if (to) m.to = to.map((email) => ({ email }));
      };
      if (typeof data.id === "string") patch(data);
      if (Array.isArray(data.messages)) for (const m of data.messages) if (m && typeof m === "object") patch(m as Record<string, unknown>);
      outBuf = Buffer.from(JSON.stringify(data), "utf8");
    }
    res.writeHead(reply.status, { "content-type": ct || "application/octet-stream", "content-length": outBuf.byteLength });
    res.end(outBuf);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  context.after(() => { proxy.closeAllConnections(); return new Promise<void>((resolve) => proxy.close(() => resolve())); });
  const port = (proxy.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    readsOf: (email: string) => reads.get(email) ?? 0,
    changeAfter: (email: string, after: number, to: string[]) => {
      const current = reads.get(email) ?? 0;
      pending.set(email, { at: current + after, to });
      return current;
    },
  };
}

interface Refusal { code: string; message: string; detail?: { resolution?: string; request?: { id: string; state: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an app's send of a draft is confirmed as the draft's recipients, and asks again when they change`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { url, readsOf, changeAfter } = await launch(t);
    const made = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,notifications,mail",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { capability, mcp, person, app } = made;
    const hedy = await person("hedy", "owner");
    const ada = await person("ada", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.native.url", value: url, expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.native.secret", value: SECRET, expectedVersion: 0 }, hedy);
    await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true }, hedy);
    const assistant = await app("Ada's assistant", ada);

    for (const channel of ["http", "mcp"] as const) {
      const call = async (id: string, input: object): Promise<{ ok: boolean; value: any }> => {
        if (channel === "http") {
          const answer = await capability(id, input, assistant.headers);
          return { ok: answer.status === 200, value: answer.body };
        }
        const result = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, assistant.headers)).body.result;
        return result.isError ? { ok: false, value: result.structuredContent } : { ok: true, value: JSON.parse(result.content[0].text) };
      };
      const asked = async (input: object) => {
        const answer = await call("mail.draft.send", input);
        assert.equal(answer.ok, false, JSON.stringify(answer.value));
        const refusal = answer.value as Refusal;
        assert.deepEqual([refusal.code, refusal.detail?.resolution, refusal.detail?.request?.state], ["forbidden", "approve_yourself", "waiting"], JSON.stringify(refusal));
        return refusal.detail!.request!.id;
      };

      await t.test(`${channel}: the confirmation shows what the draft holds, and binds it`, async () => {
        // The app writes a draft, which needs no asking, and asks to send it.
        const first = (await call("mail.draft.save", { mailbox: ALICE, to: [BOB], subject: `Quote ${channel}`, text: "The price is 1200." })).value.draft.id as string;
        const request = await asked({ mailbox: ALICE, draft: first, send: `confirm-${channel}-1` });
        const shown = await ok<WorkspaceRequest>("workspace.request.get", { id: request }, ada);
        assert.deepEqual([shown.capability, shown.shown?.recipients], ["mail.draft.send", [BOB]], "the draft's recipients, which the input does not name");

        // The app writes the draft again with a customer on it: the draft it was asked about is gone, and the new
        // one is another act, asked about with its recipients.
        const second = (await call("mail.draft.save", { mailbox: ALICE, draft: first, to: [BOB, OUTSIDE], subject: `Quote ${channel}`, text: "The price is 1200." })).value.draft.id as string;
        const gone = await call("mail.draft.send", { mailbox: ALICE, draft: first, send: `confirm-${channel}-1` });
        assert.equal(gone.ok, false, "nothing is sent of a draft that is not there");
        const again = await asked({ mailbox: ALICE, draft: second, send: `confirm-${channel}-2` });
        assert.notEqual(again, request);
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: again }, ada)).shown?.recipients, [BOB, OUTSIDE]);

        // Approved as it is, it is sent once, to exactly those.
        await ok("workspace.request.decide", { id: again, decision: "approve" }, ada);
        const sent = await call("mail.draft.send", { mailbox: ALICE, draft: second, send: `confirm-${channel}-2` });
        assert.equal(sent.ok, true, JSON.stringify(sent.value));
        assert.deepEqual((sent.value.recipients as { address: string }[]).map((entry) => entry.address).sort(), [BOB, OUTSIDE].sort());
        const used = await ok<WorkspaceRequest>("workspace.request.get", { id: again }, ada);
        assert.ok(used.usedAt, "its act ran");
      });

      await t.test(`${channel}: a draft changed while its approved send is on its way is not sent (issue #479)`, async () => {
        const draft = (await call("mail.draft.save", { mailbox: ALICE, to: [BOB], subject: `Race ${channel}`, text: "The price is 900." })).value.draft.id as string;
        const input = { mailbox: ALICE, draft, send: `race-${channel}` };
        // Asking reads the draft once as the send would: that many reads are one look at it.
        const saved = readsOf(draft);
        const request = await asked(input);
        const look = readsOf(draft) - saved;
        assert.ok(look > 0);
        await ok("workspace.request.decide", { id: request, decision: "approve" }, ada);
        // The pipeline looks at the draft twice, when it finds the approval and just before the send; the customer is
        // put on the draft after that, before the send looks at it itself.
        const before = changeAfter(draft, 2 * look, [BOB, OUTSIDE]);
        const refused = await call("mail.draft.send", input);
        assert.equal(readsOf(draft), before + 3 * look, "the change landed after the pipeline's own checks");
        assert.equal(refused.ok, false, `sent to someone not approved: ${JSON.stringify(refused.value)}`);
        const refusal = refused.value as Refusal;
        assert.deepEqual([refusal.code, refusal.detail?.resolution, refusal.detail?.request?.state], ["forbidden", "approve_yourself", "waiting"], JSON.stringify(refusal));
        assert.notEqual(refusal.detail!.request!.id, request);
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: refusal.detail!.request!.id }, ada)).shown?.recipients, [BOB, OUTSIDE]);
        // Nothing went: the draft is still there, and approved as it is now it is sent once, to both.
        assert.equal((await call("mail.draft.get", { mailbox: ALICE, draft })).ok, true, "the draft was not sent");
        await ok("workspace.request.decide", { id: refusal.detail!.request!.id, decision: "approve" }, ada);
        const sent = await call("mail.draft.send", input);
        assert.equal(sent.ok, true, JSON.stringify(sent.value));
        assert.deepEqual((sent.value.recipients as { address: string }[]).map((entry) => entry.address).sort(), [BOB, OUTSIDE].sort());
      });
    }
  });
}
