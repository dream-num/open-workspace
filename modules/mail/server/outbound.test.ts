import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { dynamicSelfHostedOutbound, nativeOutbound } from "./outbound.ts";
import { nativeClient } from "./providers/native.ts";
import { mailSettingsOf } from "./settings.ts";

/*
 * The organization's native mail server as the way the workspace's own mail leaves (E1 through K3's OUTBOUND_MAIL),
 * against the native mail stand-in of tests/support: not ready with why until it is configured and answering; a
 * message submitted from the sender's address with an envelope id, Auto-Submitted, its language and an invitation's
 * iCalendar part, and kept by nobody once sent; refusals that will not change told apart from an instance that does
 * not answer; the DKIM key the instance signs with.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const SECRET = "outbound-stand-in-secret";
const SENDER = "no-reply@openworkspace.test", BOB = "bob@openworkspace.test";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

function nativeApi(url: string) {
  const client = nativeClient({ url, secret: SECRET }, { workspace: "default" });
  return {
    client,
    async messages(address: string) {
      const page = await client.search({ address }, { folder: "all", limit: 20 });
      return Promise.all(page.messages.map(async (summary) => {
        const thread = await client.thread({ address }, summary.id);
        const rawBytes = await client.original({ address }, summary.id);
        return {
          ...summary,
          detail: thread?.messages.find((m) => m.id === summary.id),
          raw: rawBytes ? Buffer.from(rawBytes).toString("utf8") : "",
        };
      }));
    },
    async deliveries() {
      const res = await fetch(`${url}/internal/v1/delivery?workspaceId=default`, {
        headers: { authorization: `Bearer ${SECRET}`, "x-workspace-id": "default" },
      });
      return ((await res.json()) as { items: { sendId: string; envId: string; from: string; recipients: { recipient: string; status: string }[] }[] }).items;
    },
  };
}

const connected = (url: string) => async () => ({ url, secret: SECRET });
const decoded = (raw: string, type: string) => Buffer.from(new RegExp(`Content-Type: ${type}[^]*?\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+?)\\r\\n(--|$)`).exec(raw)?.[1].replace(/\r\n/g, "") ?? "", "base64").toString("utf8");

test("without a configured native mail server the route is not ready, with why, and nothing is submitted", async () => {
  const none = nativeOutbound({ connection: async () => undefined });
  assert.deepEqual(await none.state("default"), {
    ready: false,
    reason: "The organization has no mail server: an administrator configures the native mail service in Admin › Apps › Mail.",
  });
  await assert.rejects(none.submit("default", { to: BOB, subject: "Hi", text: "Hi", from: { address: SENDER } }), (error: unknown) => error instanceof WorkspaceError && error.code === "not_configured");
  const half = nativeOutbound({ connection: async () => ({ reason: "The mail server's address is not set." }) });
  assert.deepEqual(await half.state("default"), { ready: false, reason: "The mail server's address is not set." });
  assert.equal(none.module, "mail");

  const offSettings = mailSettingsOf({ value: async () => undefined, secret: async () => undefined });
  const dynamicOff = dynamicSelfHostedOutbound({ settings: offSettings });
  assert.equal((await dynamicOff.state("default")).ready, false);
});

test("a message leaves through the native mail server from the sender's address, with an envelope id, and nobody keeps it", async (context) => {
  const url = await launch(context);
  const values: Record<string, ConfigValue> = { "mail.native.mode": "test", "mail.native.url": url };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async () => SECRET });
  const server = dynamicSelfHostedOutbound({ settings });
  const stand = nativeApi(url);
  // On this machine the instance answers, and its address names no host for an SPF record.
  assert.deepEqual(await server.state("default"), { ready: true });

  const invitation = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:planning-1\r\nSUMMARY:Planning\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  await server.submit("default", {
    to: BOB, subject: "Hedy invited you to Planning", text: "Planning, Friday 10:00.\nhttps://workspace.example/#/join/single-use", language: "en-US",
    calendar: { method: "REQUEST", content: invitation }, workspace: "default", from: { address: SENDER, name: "Acme" },
  });

  const [received] = await stand.messages(BOB);
  assert.equal(received.subject, "Hedy invited you to Planning");
  assert.equal(received.from, SENDER);
  assert.match(received.raw, /^From: Acme <no-reply@openworkspace\.test>$/m);
  assert.match(received.raw, /^Auto-Submitted: auto-generated$/m);
  assert.match(received.raw, /^Content-Language: en-US$/m);
  assert.match(received.raw, /^Content-Type: text\/calendar; charset=UTF-8; method=REQUEST$/m);
  assert.equal(decoded(received.raw, "text/calendar[^\\r]*"), invitation);
  assert.match(decoded(received.raw, "text/plain[^\\r]*"), /#\/join\/single-use/);

  // No mailbox is created for the system sender, and its delivery carries an opaque UUID envelope id.
  assert.equal(await stand.client.hasMailbox(SENDER), false);
  const deliveries = await stand.deliveries();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].from, SENDER);
  assert.match(deliveries[0].envId, UUID);
  assert.deepEqual(deliveries[0].recipients, [{ recipient: BOB, status: "delivered" }]);

  // A second message plain text alone has no calendar part.
  await server.submit("default", { to: BOB, subject: "Second", text: "Only text.", from: { address: SENDER } });
  const second = (await stand.messages(BOB)).find((email) => email.subject === "Second")!;
  assert.doesNotMatch(second.raw, /text\/calendar/);
});

test("refusals that will not change are final, and an instance that does not answer is tried again", async (context) => {
  const url = await launch(context);
  const server = nativeOutbound({ connection: connected(url) });
  // The local test refuses mail to other domains (MAT-01): final, with the server's answer.
  await assert.rejects(server.submit("default", { to: "someone@example.com", subject: "Hi", text: "Hi", from: { address: SENDER } }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "precondition_failed" && /550 5\.1\.1/.test(error.message));

  // Nothing answers at the address: not ready with why, and a submission fails as one to try again (not a WorkspaceError).
  const gone = nativeOutbound({ connection: async () => ({ url: "http://127.0.0.1:9", secret: SECRET }), timeoutMs: 2_000 });
  const state = await gone.state("default");
  assert.equal(state.ready, false);
  assert.match((state as { reason: string }).reason, /does not answer/);
  await assert.rejects(gone.submit("default", { to: BOB, subject: "Hi", text: "Hi", from: { address: SENDER } }), (error: unknown) => error instanceof Error && !(error instanceof WorkspaceError));
});

test("the instance's host names the SPF record and its DKIM key is given as the record to publish", async (context) => {
  const url = await launch(context);
  // The instance as a company runs it, at its own name: reached here through the stand-in.
  const server = nativeOutbound({
    connection: async () => ({ url: "https://mail.acme.example", secret: SECRET }),
    fetch: (input, init) => fetch(String(input).replace("https://mail.acme.example", url), init),
  });
  assert.deepEqual(await server.state("default"), { ready: true, host: "mail.acme.example" });
  const records = await server.records!("default", "openworkspace.test");
  assert.equal(records.length, 1);
  assert.equal(records[0].purpose, "dkim");
  assert.equal(records[0].type, "TXT");
  assert.equal(records[0].name, "ow2026._domainkey.openworkspace.test");
  assert.match(records[0].value ?? "", /^v=DKIM1; k=ed25519; p=[A-Za-z0-9+/=]+$/);
  assert.deepEqual(await server.records!("default", "elsewhere.test"), []);
});
