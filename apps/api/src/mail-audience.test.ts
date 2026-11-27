import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { authorizationDetailType } from "@open-workspace/core/grant";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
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
    const made = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,notifications,mail",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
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
        const covered = await send(["bob@example.com", "ADA@example.com"], { send: `inside-${channel}` });
        const asked = covered.value as Refusal;
        assert.deepEqual([covered.ok, asked.code, asked.detail?.resolution, asked.detail?.request?.state], [false, "forbidden", "approve_yourself", "waiting"], JSON.stringify(asked));
        await ok("workspace.request.decide", { id: asked.detail!.request!.id, decision: "approve" }, ada);
        const sent = await send(["bob@example.com", "ADA@example.com"], { send: `inside-${channel}` });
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
    }
  });
}
