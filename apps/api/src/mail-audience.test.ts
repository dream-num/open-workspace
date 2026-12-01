import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { authorizationDetailType } from "@open-workspace/core/grant";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { defaultAgentPolicy } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Mail's "only inside the organization" (AGP-020, AGP-025; open since #470), through HTTP and MCP on both databases.
 * An app's item to send as a mailbox, limited to the organization, covers a send whose every recipient is an active
 * member's verified address, and does not cover one with any outsider among them, a guest, or an address no member
 * proved. Whose an address is comes from the accounts module (ACCOUNT_ADDRESSES) and whether they belong here from the
 * organization module (MEMBERSHIPS.membersByAddress). A send reaches outside, so by default it is still asked first:
 * a covered send waits for its person's confirmation, an uncovered one is refused for the missing grant with nobody
 * asked. The mail server is the JMAP stand-in.
 */

const SECRET = "mail-audience-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const ALICE = "alice@openworkspace.test", OUTSIDE = "chen@customer.example";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface Refusal { code: string; message: string; detail?: { resolution?: string; act?: string; request?: { id: string; state: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an item limited to the organization covers a mail to members only`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const url = await launch(t);
    let registry!: CapabilityRegistry;
    let exceptionRequired = false;
    const modules = installed.map(module => module.manifest.id !== "mail" ? module : { ...module, start(...args: Parameters<typeof module.start>) {
      registry = args[1].get(CAPABILITIES);
      return module.start(...args);
    } });
    const made = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,notifications,mail",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, modules).finally(() => { if (pg) t.after(() => pg.stop()); });
    registry.registerAgentPolicy({ decide: (context, definition) => exceptionRequired && definition.id === "mail.message.send"
      ? Promise.resolve({ decision: "forbidden", rule: { level: "organization", key: "mail.external" }, because: "The organization requires an exception.", exception: { administrator: "hedy" } })
      : defaultAgentPolicy.decide(context, definition) });
    const { capability, mcp, person, app, database } = made;
    const hedy = await person("hedy", "owner");
    const ada = await person("ada", "member");
    // Members whose addresses the accounts hold verified (person() signs them in with id@example.com), a guest, a
    // member who left, and an account that never proved its address.
    await person("bob", "member");
    await person("gus", "guest");
    await person("lee", "member");
    await database.organization.putMember("default", "lee", "member", "suspended", "test", Date.now());
    await person("mal", "member");
    await database.accounts.putUser({ id: "mal", name: "mal", email: "mal@example.com" }, Date.now(), false);
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: url, expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: SECRET, expectedVersion: 0 }, hedy);
    await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true }, hedy);
    const assistant = await app("Ada's internal mailer", ada, { items: [
      { type: authorizationDetailType, actions: ["send_as"], resource: { kind: "mail.mailbox", id: ALICE }, audience: "organization" },
      { type: authorizationDetailType, actions: ["read"], resource: { kind: "workspace.request" } },
    ] });

    for (const channel of ["http", "mcp"] as const) {
      const call = async (id: string, input: object): Promise<{ ok: boolean; value: any }> => {
        if (channel === "http") {
          const answer = await capability(id, input, assistant.headers);
          return { ok: answer.status === 200, value: answer.body };
        }
        const result = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, assistant.headers)).body.result;
        return result.isError ? { ok: false, value: result.structuredContent } : { ok: true, value: JSON.parse(result.content[0].text) };
      };
      const send = (to: string[], extra: object = {}) => call("mail.message.send", { mailbox: ALICE, to, subject: `Note ${channel}`, text: "See you at ten.", ...extra });

      await t.test(`${channel}: a mail to members is covered, one with an outsider is not`, async () => {
        // To members only: the item covers it, and as a send it is asked first of Ada, who approves; it goes once.
        const to = ["bob@example.com", "ADA@example.com"];
        const text = "Reviewed paragraph.\n".repeat(480) + "Final figure: 47.";
        const draft = { send: `inside-${channel}`, text, attachments: [{ name: "figures.txt", content: Buffer.from("47").toString("base64") }] };
        const covered = await send(to, draft);
        const asked = covered.value as Refusal;
        assert.deepEqual([covered.ok, asked.code, asked.detail?.resolution, asked.detail?.request?.state], [false, "forbidden", "approve_yourself", "waiting"], JSON.stringify(asked));
        const id = asked.detail!.request!.id;
        const detail = await ok<WorkspaceRequest>("workspace.request.get", { id }, ada);
        assert.deepEqual(detail.input, { mailbox: ALICE, to, subject: `Note ${channel}`, text });
        assert.equal(detail.shown?.attachments?.[0]?.name, "figures.txt");
        assert.equal((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, ada)).find(row => row.id === id)?.input, undefined);
        assert.equal((await capability("workspace.request.get", { id }, hedy)).status, 404);
        // A historical oversized send retained only its fingerprint. Even a direct human decision must wait for a readable request.
        const original = await database.work.requests.get(id);
        assert.ok(original);
        const legacy = await database.work.requests.add({ ...original, id: "legacy-" + id, key: "legacy-" + original.key, requiresReviewInput: undefined });
        assert.equal((await capability("workspace.request.decide", { id: legacy.id, decision: "approve" }, ada)).status, 412);
        assert.equal((await ok<WorkspaceRequest>("workspace.request.decide", { id: legacy.id, decision: "decline" }, ada)).state, "declined");
        const short = await database.work.requests.add({ ...legacy, id: "short-" + id, key: "short-" + original.key,
          input: { mailbox: ALICE, to, text: "Short draft", attachments: draft.attachments } });
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: short.id }, ada)).input, { mailbox: ALICE, to, text: "Short draft" });
        assert.equal((await ok<WorkspaceRequest[]>("workspace.request.list", { role: "decider" }, ada)).find(row => row.id === short.id)?.input, undefined);
        await ok("workspace.request.decide", { id: short.id, decision: "decline" }, ada);
        await ok("workspace.request.decide", { id, decision: "approve" }, ada);
        const sent = await send(to, draft);
        assert.equal(sent.ok, true, JSON.stringify(sent.value));
        assert.deepEqual((sent.value.recipients as { address: string }[]).map((entry) => entry.address.toLowerCase()).sort(), ["ada@example.com", "bob@example.com"]);

        // Any outsider, a guest, a member who is suspended, or an address no account proved: the item does not
        // cover it, so it is refused for the grant it lacks and nobody is asked to confirm it.
        for (const to of [["bob@example.com", OUTSIDE], ["gus@example.com"], ["lee@example.com"], ["mal@example.com"], ["nobody@example.com"]]) {
          const refused = await send(to);
          const refusal = refused.value as Refusal;
          assert.deepEqual([refused.ok, refusal.code, refusal.detail?.resolution, refusal.detail?.act, refusal.detail?.request], [false, "forbidden", "approve_yourself", "send_as", undefined], `${to.join(", ")}: ${JSON.stringify(refusal)}`);
        }
        // A hidden copy is a recipient too.
        const hidden = await send(["bob@example.com"], { bcc: [OUTSIDE] });
        assert.deepEqual([hidden.ok, (hidden.value as Refusal).detail?.act], [false, "send_as"], JSON.stringify(hidden.value));
      });
      await t.test(`${channel}: the policy administrator and the mailbox holder decide separately`, async () => {
        exceptionRequired = true;
        try {
          const letter = () => send(["bob@example.com"], { send: "exception-" + channel, text: "The employee reviews this exact paragraph." });
          const first = (await letter()).value as Refusal;
          const exception = first.detail!.request!.id;
          assert.equal(first.detail?.resolution, "ask_admin");
          const policy = await ok<WorkspaceRequest>("workspace.request.get", { id: exception }, hedy);
          assert.deepEqual([policy.kind, policy.input], ["exception", undefined]);
          await ok("workspace.request.decide", { id: exception, decision: "approve" }, hedy);
          const second = (await letter()).value as Refusal;
          assert.equal(second.detail?.resolution, "approve_yourself");
          const confirmation = second.detail!.request!.id;
          assert.notEqual(confirmation, exception);
          const detail = await ok<WorkspaceRequest>("workspace.request.get", { id: confirmation }, ada);
          assert.deepEqual([detail.kind, detail.input?.to, detail.input?.text], ["confirmation", ["bob@example.com"], "The employee reviews this exact paragraph."]);
          assert.equal((await capability("workspace.request.decide", { id: confirmation, decision: "approve" }, hedy)).status, 404);
          assert.equal((await database.work.requests.get(exception))?.usedAt, undefined);
          await ok("workspace.request.decide", { id: confirmation, decision: "approve" }, ada);
          assert.equal((await letter()).ok, true);
          const spent = (await database.work.requests.get(confirmation))?.usedAt;
          assert.ok(spent);
          assert.equal((await database.work.requests.get(exception))?.usedAt, spent);
        } finally { exceptionRequired = false; }
      });
    }
  });
}
