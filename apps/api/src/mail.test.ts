import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { qualifyVacation } from "./testing-mail-vacation.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Mail through the server's ways in (E1; MAIL-003, MAIL-004, MAIL-010, MAIL-011; MAT-01), on both databases: with no
 * mail server the organization's administrators see Mail not configured and the members reach none of its
 * administration, over HTTP and MCP; an administrator connects the local test instance by Mail's settings in Admin,
 * sees its domain and Alice and Bob, and tests it: Alice writes to Bob, mail outside the demonstration domain is
 * refused. The instance is the JMAP stand-in of tests/support, not Stalwart; what a person sees is in tests/mail.spec.ts.
 */

const SECRET = "mail-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": personal automatic replies and sender signatures follow the mailbox grant and provider version (MAT-16, MAT-17)", {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
  }, async t => qualifyVacation(t, engine, { url: await launch(t), secret: SECRET }));

  test(`${engine}: Mail is not configured until an administrator connects the local test, which only administrators reach and test (MAT-01)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const url = await launch(t);
    const { capability, mcp, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async (name: string, input: object, actor: Headers) => (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
    const toolNames = async (actor: Headers) => {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await mcp("tools/list", cursor ? { cursor } : {}, actor)).body.result as { tools: { name: string }[]; nextCursor?: string };
        names.push(...page.tools.map((entry) => entry.name));
        cursor = page.nextCursor;
      } while (cursor);
      return names;
    };

    // Not configured: the administrator sees it with the ways on; a member sees the state and no administration.
    const off = await ok<{ mode: string; configured: boolean; testCommand: string; domains: string[] }>("mail.admin.overview.get");
    assert.equal(off.mode, "off");
    assert.equal(off.configured, false);
    assert.equal(off.testCommand, "open-workspace add mail --test");
    assert.equal((await ok<{ mode: string; reason: string }>("mail.status.get", {}, grace)).mode, "off");
    for (const id of ["mail.admin.overview.get", "mail.admin.connection.test"]) {
      const refused = await capability(id, {}, grace);
      assert.equal(refused.status, 403, `${id}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, "forbidden");
    }
    const graceTools = await toolNames(grace);
    assert.ok(graceTools.includes("mail_status_get") && graceTools.includes("mail_mailbox_list"), graceTools.join(", "));
    assert.ok(!graceTools.some((name) => name.startsWith("mail_admin_")));
    const status = await tool("mail_status_get", {}, grace);
    assert.ok(!status.isError, status.content[0]?.text);
    assert.equal(JSON.parse(status.content[0].text).mode, "off");
    assert.deepEqual((await ok<{ mailboxes: unknown[] }>("mail.mailbox.list")).mailboxes, []);

    // Connecting an instance is changing Mail's settings in Admin; a member may not.
    assert.equal((await capability("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 }, grace)).status, 403);
    // A test instance elsewhere than this machine is refused with why.
    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: "http://mail.example.com", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: SECRET, expectedVersion: 0 });
    const elsewhere = await ok<{ ready: boolean; reason: string }>("mail.status.get");
    assert.equal(elsewhere.ready, false);
    assert.match(elsewhere.reason, /this machine/);
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: url, expectedVersion: 1 });

    const ready = await ok<{ mode: string; ready: boolean; address: string; domains: string[]; accounts: number; testMailboxes: { address: string }[] }>("mail.admin.overview.get");
    assert.equal(ready.mode, "test");
    assert.equal(ready.ready, true, JSON.stringify(ready));
    assert.equal(ready.address, url);
    assert.deepEqual(ready.domains, ["openworkspace.test"]);
    assert.deepEqual(ready.testMailboxes.map((mailbox) => mailbox.address), ["alice@openworkspace.test", "bob@openworkspace.test"]);
    // The administrator's secret never comes back through any way in.
    assert.ok(!JSON.stringify(ready).includes(SECRET));
    assert.ok(!JSON.stringify(await ok("admin.setting.list", { scope: "organization" })).includes(SECRET));

    // MAT-01: Alice and Bob mail each other; mail to another domain is refused.
    const tested = await ok<{ ok: boolean; checks: { step: string; ok: boolean; detail?: string }[] }>("mail.admin.connection.test");
    assert.equal(tested.ok, true, JSON.stringify(tested));
    assert.deepEqual(tested.checks.map((check) => check.step), ["session", "domains", "send", "receive", "outside"]);

    // MAIL-011: the administrator has Alice and Bob bound, Alice first, over HTTP and MCP; a member has none.
    const mailboxes = await ok<{ mailboxes: { address: string; rights: { sendAs: boolean } }[] }>("mail.mailbox.list");
    assert.deepEqual(mailboxes.mailboxes.map((mailbox) => mailbox.address), ["alice@openworkspace.test", "bob@openworkspace.test"]);
    const overMcp = await tool("mail_mailbox_list", {}, ada);
    assert.ok(!overMcp.isError, overMcp.content[0]?.text);
    assert.deepEqual(JSON.parse(overMcp.content[0].text).mailboxes.map((mailbox: { address: string }) => mailbox.address), ["alice@openworkspace.test", "bob@openworkspace.test"]);
    assert.deepEqual(JSON.parse((await tool("mail_mailbox_list", {}, grace)).content[0].text).mailboxes, []);
    assert.equal(JSON.parse((await tool("mail_status_get", {}, grace)).content[0].text).ready, true);

    // Administration reaches MCP once the organization opens it to apps (decision 0024), still for administrators only.
    assert.ok(!(await toolNames(ada)).includes("mail_admin_connection_test"));
    const own = ((await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })) as unknown as { key: string; own?: { version: number } }[]).find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.own?.version ?? 0 });
    assert.ok((await toolNames(ada)).includes("mail_admin_connection_test"));
    const overview = await tool("mail_admin_overview_get", {}, ada);
    assert.ok(!overview.isError, overview.content[0]?.text);
    assert.deepEqual(JSON.parse(overview.content[0].text).domains, ["openworkspace.test"]);
    const testedOverMcp = await tool("mail_admin_connection_test", {}, ada);
    assert.ok(!testedOverMcp.isError, testedOverMcp.content[0]?.text);
    assert.equal(JSON.parse(testedOverMcp.content[0].text).ok, true);
    assert.ok((await tool("mail_admin_overview_get", {}, grace)).isError);
  });
}
