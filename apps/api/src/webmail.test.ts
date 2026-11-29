import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { qualifyWritingAuthority } from "./testing-mail-writing.ts";
import { qualifySharedMailbox } from "./testing-mail-shared.ts";

/*
 * Web Mail through the server's ways in (E2; MAIL-020, MAIL-021, MAIL-022, MAIL-024, MAIL-027; MAT-02), on both
 * databases, over HTTP and MCP: an administrator gives Ada alice@ and Grace bob@, makes support@ and lets Ada read and
 * send and Grace only read. Both find it among their mailboxes; Ada replies as support@, Grace sees the reply in its
 * sent mail and the audit names Ada; Grace's send as support@ is refused; once she is taken off, support@ is gone from
 * her list and refused. A send given the same id twice goes once. The native Stalwart qualification invokes the same scenario.
 * The browser exercises the mailbox switcher in tests/mail.spec.ts.
 */

const SECRET = "webmail-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: writing checks the shared mailbox and program grant before disclosing a prompt or a proposal`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
    await qualifyWritingAuthority(t, engine, await launch(t), SECRET);
  });
  test(`${engine}: proofreading rechecks the sender and delegated mailbox and model grants over HTTP and MCP`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
    await qualifyWritingAuthority(t, engine, await launch(t), SECRET, true);
  });
  test(`${engine}: members open a shared mailbox, reply as it by their rights, and lose it when taken off (MAT-02)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    await qualifySharedMailbox(t, engine, await launch(t), SECRET);
  });
}
