import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { WorkspaceError } from "@open-workspace/core/errors";
import { stalwartOutbound } from "./outbound.ts";

/*
 * The organization's Stalwart as the way the workspace's own mail leaves (E1 through K3's OUTBOUND_MAIL), against the
 * JMAP stand-in of tests/support, not a running Stalwart: not ready with why until it is configured and answering; a
 * message submitted from the sender's address, whose account is made where the instance holds the domain, with an
 * envelope id, Auto-Submitted, its language and an invitation's iCalendar part, and kept by nobody once sent; refusals
 * that will not change told apart from an instance that does not answer; the DKIM key the instance signs with.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const SECRET = "outbound-stand-in-secret";
const SENDER = "no-reply@openworkspace.test", BOB = "bob@openworkspace.test";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

/** JMAP straight to the stand-in, as the administrator or as an account through the master login. */
function jmap(url: string) {
  const call = async (login: string, methodCalls: unknown[], using = ["urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission", "urn:stalwart:jmap"]) => {
    const response = await fetch(`${url}/jmap/`, {
      method: "POST", headers: { authorization: `Basic ${Buffer.from(`${login}:${SECRET}`).toString("base64")}`, "content-type": "application/json" },
      body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", ...using], methodCalls }),
    });
    return (await response.json() as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses;
  };
  return {
    admin: (methodCalls: unknown[]) => call("admin", methodCalls),
    as: (address: string, methodCalls: unknown[]) => call(`${address}%admin`, methodCalls),
    /** An account's messages with their raw form, newest first. */
    async messages(address: string) {
      const session = await (await fetch(`${url}/.well-known/jmap`, { headers: { authorization: `Basic ${Buffer.from(`${address}%admin:${SECRET}`).toString("base64")}` } })).json() as { primaryAccounts: Record<string, string> };
      const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
      const [, got] = (await call(`${address}%admin`, [
        ["Email/query", { accountId }, "q"], ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" } }, "g"],
      ]))[1];
      const list = got.list as { id: string; blobId: string; subject: string; from: { email: string; name?: string }[]; mailboxIds: Record<string, boolean> }[];
      return Promise.all(list.map(async (email) => ({
        ...email, raw: await (await fetch(`${url}/jmap/download/${accountId}/${email.blobId}/m.eml`, { headers: { authorization: `Basic ${Buffer.from(`${address}%admin:${SECRET}`).toString("base64")}` } })).text(),
      })));
    },
  };
}

const connected = (url: string) => async () => ({ url, user: "admin", secret: SECRET });
const decoded = (raw: string, type: string) => Buffer.from(new RegExp(`Content-Type: ${type}[^]*?\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+?)\\r\\n(--|$)`).exec(raw)?.[1].replace(/\r\n/g, "") ?? "", "base64").toString("utf8");

test("without a configured Stalwart the route is not ready, with why, and nothing is submitted", async () => {
  const none = stalwartOutbound({ connection: async () => undefined });
  assert.deepEqual(await none.state("default"), { ready: false, reason: "The organization has no mail server: an administrator connects its Stalwart in Admin › Apps › Mail." });
  await assert.rejects(none.submit("default", { to: BOB, subject: "Hi", text: "Hi", from: { address: SENDER } }), (error: unknown) => error instanceof WorkspaceError && error.code === "not_configured");
  const half = stalwartOutbound({ connection: async () => ({ reason: "The mail server's address or its administrator's secret is not set." }) });
  assert.deepEqual(await half.state("default"), { ready: false, reason: "The mail server's address or its administrator's secret is not set." });
  assert.equal(none.module, "mail");
});

test("a message leaves through Stalwart from the sender's address, with an envelope id, and nobody keeps it", async (context) => {
  const url = await launch(context);
  const server = stalwartOutbound({ connection: connected(url) });
  const stand = jmap(url);
  // On this machine the instance answers, and its address names no host for an SPF record.
  assert.deepEqual(await server.state("default"), { ready: true });

  // No account holds the sender's address yet: one is made at the domain the instance holds, and sends.
  const invitation = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:planning-1\r\nSUMMARY:Planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  await server.submit("default", {
    to: BOB, subject: "Hedy invited you to Planning", text: "Planning, Friday 10:00.\nhttps://workspace.example/#/join/single-use", language: "en-US",
    calendar: { method: "REQUEST", content: invitation }, workspace: "default", from: { address: SENDER, name: "Acme" },
  });
  const accounts = (await stand.admin([["x:Account/get", { ids: null }, "a"]]))[0][1].list as { emailAddress: string; "@type": string }[];
  assert.ok(accounts.some((account) => account.emailAddress === SENDER && account["@type"] === "User"));

  const [received] = await stand.messages(BOB);
  assert.equal(received.subject, "Hedy invited you to Planning");
  assert.deepEqual(received.from, [{ email: SENDER, name: "Acme" }]);
  assert.match(received.raw, /^Auto-Submitted: auto-generated$/m);
  assert.match(received.raw, /^Content-Language: en-US$/m);
  assert.match(received.raw, /^Content-Type: text\/calendar; charset=UTF-8; method=REQUEST$/m);
  assert.equal(decoded(received.raw, "text/calendar[^\\r]*"), invitation);
  assert.match(decoded(received.raw, "text/plain[^\\r]*"), /#\/join\/single-use/);

  // The sender's account keeps no copy of it, single-use link and all; its submission carries an opaque envelope id.
  assert.deepEqual((await stand.messages(SENDER)).length, 0);
  const own = await (await fetch(`${url}/.well-known/jmap`, { headers: { authorization: `Basic ${Buffer.from(`${SENDER}%admin:${SECRET}`).toString("base64")}` } })).json() as { primaryAccounts: Record<string, string> };
  const [, got] = (await stand.as(SENDER, [["EmailSubmission/get", { accountId: own.primaryAccounts["urn:ietf:params:jmap:mail"], ids: null }, "g"]]))[0];
  const [submission] = got.list as { envelope: { mailFrom: { email: string; parameters: { ENVID: string } }; rcptTo: { email: string }[] } }[];
  assert.equal(submission.envelope.mailFrom.email, SENDER);
  assert.match(submission.envelope.mailFrom.parameters.ENVID, UUID);
  assert.deepEqual(submission.envelope.rcptTo.map((rcpt) => rcpt.email), [BOB]);

  // A second message reuses the account; plain text alone has no calendar part.
  await server.submit("default", { to: BOB, subject: "Second", text: "Only text.", from: { address: SENDER } });
  const second = (await stand.messages(BOB)).find((email) => email.subject === "Second")!;
  assert.doesNotMatch(second.raw, /text\/calendar/);
  const after = (await stand.admin([["x:Account/get", { ids: null }, "a"]]))[0][1].list as { emailAddress: string }[];
  assert.equal(after.filter((account) => account.emailAddress === SENDER).length, 1);
});

test("refusals that will not change are final, and an instance that does not answer is tried again", async (context) => {
  const url = await launch(context);
  const server = stalwartOutbound({ connection: connected(url) });
  // The local test refuses mail to other domains (MAT-01): final, with the server's answer.
  await assert.rejects(server.submit("default", { to: "someone@example.com", subject: "Hi", text: "Hi", from: { address: SENDER } }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "precondition_failed" && /550 5\.7\.1/.test(error.message));
  // A sender at a domain the instance does not hold: final, naming the domains it holds.
  await assert.rejects(server.submit("default", { to: BOB, subject: "Hi", text: "Hi", from: { address: "no-reply@acme.test" } }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "precondition_failed" && /openworkspace\.test/.test(error.message));
  // A shared mailbox's address sends nothing by itself.
  const domainId = ((await jmap(url).admin([["x:Domain/get", { ids: null }, "d"]]))[0][1].list as { id: string }[])[0].id;
  await jmap(url).admin([["x:Account/set", { create: { group: { "@type": "Group", name: "support", domainId } } }, "c"]]);
  await assert.rejects(server.submit("default", { to: BOB, subject: "Hi", text: "Hi", from: { address: "support@openworkspace.test" } }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "precondition_failed" && /shared mailbox/.test(error.message));

  // Nothing answers at the address: not ready with why, and a submission fails as one to try again (not a WorkspaceError).
  const gone = stalwartOutbound({ connection: async () => ({ url: "http://127.0.0.1:9", user: "admin", secret: SECRET }), timeoutMs: 2_000 });
  const state = await gone.state("default");
  assert.equal(state.ready, false);
  assert.match((state as { reason: string }).reason, /does not answer/);
  await assert.rejects(gone.submit("default", { to: BOB, subject: "Hi", text: "Hi", from: { address: SENDER } }), (error: unknown) => error instanceof Error && !(error instanceof WorkspaceError));
});

test("the instance's host names the SPF record and its DKIM key is given as the record to publish", async (context) => {
  const url = await launch(context);
  // The instance as a company runs it, at its own name: reached here through the stand-in.
  const server = stalwartOutbound({
    connection: async () => ({ url: "https://mail.acme.example", user: "admin", secret: SECRET }),
    fetch: (input, init) => fetch(String(input).replace("https://mail.acme.example", url), init),
  });
  assert.deepEqual(await server.state("default"), { ready: true, host: "mail.acme.example" });
  assert.deepEqual(await server.records!("default", "openworkspace.test"), []);
  const stand = jmap(url);
  const domainId = ((await stand.admin([["x:Domain/get", { ids: null }, "d"]]))[0][1].list as { id: string }[])[0].id;
  const [, made] = (await stand.admin([["x:DkimSignature/set", { create: { key: { "@type": "Dkim1Ed25519Sha256", domainId, selector: "ow202611" } } }, "k"]]))[0];
  const publicKey = (made.created as Record<string, { publicKey: string }>).key.publicKey;
  await stand.admin([["x:DkimSignature/set", { create: { old: { "@type": "Dkim1RsaSha256", domainId, selector: "retired", stage: "retired" } } }, "k"]]);
  assert.deepEqual(await server.records!("default", "openworkspace.test"), [{ purpose: "dkim", type: "TXT", name: "ow202611._domainkey.openworkspace.test", value: `v=DKIM1; k=ed25519; p=${publicKey}` }]);
  assert.deepEqual(await server.records!("default", "elsewhere.test"), []);
});
