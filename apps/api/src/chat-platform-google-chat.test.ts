import assert from "node:assert/strict";
import { createVerify } from "node:crypto";
import { test, type TestContext } from "node:test";
import { googleChatConnector } from "@open-workspace/connector-google-chat";
import { accountKey, bearer, chatCertificates, customerId, domainId, mention, otherKey, privateKey, projectNumber, published, serviceAccountEmail, signed, space, speaker, thread } from "@open-workspace/connector-google-chat/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as ops, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { queuePlatformRequest } from "@open-workspace/identity-server";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

const page = "https://workspace.example.test";
const api = "https://chat.googleapis.com/v1/";
const engines = ["sqlite", "postgres"] as const;
/** People of the company: who is a member of the space. */
const colleague = "users/200000000000000000002";
const stranger = "users/200000000000000000003";
/** A member of the space whom Google will not write to privately. */
const unreachable = "users/200000000000000000004";
const members = [speaker, colleague, unreachable];

/** What must stay inside the installation: the service account's key and the bearer Google issues for it. */
function noCredentials(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const keyBody = privateKey.split("\n")[1];
  assert.ok([keyBody, bearer].every(secret => !text.includes(secret)), "a credential left the installation");
}

/** The assertion the token endpoint receives: signed with the account's key, for the Chat app's scope. */
function validAssertion(body: string) {
  const form = new URLSearchParams(body);
  if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") return false;
  const [head, claims, signature] = (form.get("assertion") ?? "").split(".");
  if (!createVerify("RSA-SHA256").update(head + "." + claims).verify(accountKey.publicKey, Buffer.from(signature ?? "", "base64url"))) return false;
  const read = JSON.parse(Buffer.from(claims, "base64url").toString());
  return read.iss === serviceAccountEmail && read.scope === "https://www.googleapis.com/auth/chat.bot" && read.aud === "https://oauth2.googleapis.com/token";
}

interface Sent { method: string; url: string; body: Record<string, any> }

/**
 * Stand-ins for Google: the certificates of Google Chat's issuer around a key made for the test, Google's token
 * endpoint issuing a bearer for the service account's signed assertion, and the Chat API taking that bearer.
 */
async function fixture(t: TestContext, engine: typeof engines[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  const requests: Sent[] = [];
  const reads = { certificates: 0 };
  const lookups: string[] = [];
  let exchanges = 0;
  let tasks!: Tasks;
  const observer: ServerModule = {
    manifest: { id: "googlechatfixture", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS] },
    start(_context, services) { tasks = services.get(TASKS); return {}; },
  };
  const [certificates] = published();
  const outsideTransport: GuardedOutsideTransport = async request => {
    if (request.url === chatCertificates) { reads.certificates++; assert.equal(request.method, "GET"); return certificates; }
    if (request.url === "https://oauth2.googleapis.com/token") {
      exchanges++;
      assert.equal(request.method, "POST");
      assert.equal(request.headers.authorization, undefined);
      assert.ok(!request.body.includes("PRIVATE KEY"), "the key itself is never sent");
      if (!validAssertion(request.body)) return { status: 400, body: JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }) };
      return { status: 200, body: JSON.stringify({ access_token: bearer, expires_in: 3599, token_type: "Bearer" }) };
    }
    assert.ok(request.url.startsWith(api + space + "/"), "requests go to the Chat API, for the space of the mention");
    assert.ok(request.headers.authorization === `Bearer ${bearer}`, "every request to the Chat API presents the issued bearer and never the key");
    const member = request.url.match(/\/members\/([^/?]+)$/)?.[1];
    if (member !== undefined) {
      assert.equal(request.method, "GET");
      lookups.push("users/" + member);
      return members.includes("users/" + member)
        ? { status: 200, body: JSON.stringify({ name: `${space}/members/${member}`, state: "JOINED", role: "ROLE_MEMBER", member: { name: "users/" + member, type: "HUMAN" } }) }
        : { status: 404, body: JSON.stringify({ error: { code: 404, message: "Membership not found.", status: "NOT_FOUND" } }) };
    }
    const body = JSON.parse(request.body);
    requests.push({ method: request.method, url: request.url, body });
    if (body.privateMessageViewer?.name === unreachable) return { status: 403, body: JSON.stringify({ error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }) };
    if (request.method === "PATCH") return { status: 200, body: JSON.stringify({ name: decodeURIComponent(new URL(request.url).pathname.slice("/v1/".length)), text: body.text }) };
    return { status: 200, body: JSON.stringify({ name: `${space}/messages/reply-${requests.length}`, text: body.text }) };
  };
  try {
    const server = await accountsServer(t, { WORKSPACE_URL: page, ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}) },
      [...installed, observer], { log: createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } }), outsideTransport });
    return { ...server, lines, requests, reads, lookups, exchanges: () => exchanges, tasks: () => tasks };
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
}

function checkOutput(t: TestContext) {
  const chunks: Buffer[] = [];
  const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
    chunks.push(Buffer.from(chunk)); return true;
  }));
  t.after(() => {
    for (const writer of writers) writer.mock.restore();
    noCredentials(Buffer.concat(chunks).toString());
  });
}

type Change = { message?: Record<string, unknown>; user?: Record<string, unknown>; space?: Record<string, unknown> } & Record<string, unknown>;

for (const engine of engines) {
  test(`${engine}: AGP-AT-09 for Google Chat: an installation by its declared credentials, events checked by Google Chat's token, two linked speakers and a reply`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("google-chat-admin", "owner");
    const call = async (id: string, input: object, who: Headers = admin) => {
      const result = await ws.capability(id, input, who);
      noCredentials(result);
      return result;
    };

    // What the administrator chooses from, and what the workspace writes for the Google Cloud console (AGP-091).
    const platforms = (await call(ops.platforms.id, {})).body as { platform: string; supports: object; credentials: object[]; installationFrom?: string }[];
    const entry = platforms.find(listed => listed.platform === "googlechat");
    assert.deepEqual(entry?.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
    assert.deepEqual(entry.credentials, [{ id: "projectNumber", secret: false }, { id: "serviceAccountEmail", secret: false }, { id: "privateKey", secret: true },
      { id: "customerId", secret: false }, { id: "domainId", secret: false }]);
    assert.equal(entry.installationFrom, "projectNumber");
    // The app is named from the credentials, so no bot id is entered by hand, and the project number is no installation id given on creating.
    assert.equal((await call(ops.create.id, { platform: "googlechat", appName: "Workspace", botUserId: "users/app" })).status, 400);
    assert.equal((await call(ops.create.id, { platform: "googlechat", installation: projectNumber, appName: "Workspace" })).status, 400);
    const created = await call(ops.create.id, { platform: "googlechat", appName: "Workspace bot" });
    assert.equal(created.status, 200);
    const id = created.body.installation.id as string;
    assert.equal(created.body.requestUrl, undefined);
    assert.equal(created.body.manifest.googleCloud.chatApiConfiguration.buildAsWorkspaceAddOn, false);
    assert.deepEqual(created.body.manifest.googleCloud.chatApiConfiguration.connection, { authenticationAudience: "Project Number" });
    const named = await call(ops.update.id, { id, credentials: { projectNumber, customerId, domainId } });
    assert.equal(named.body.installation, projectNumber);
    const requestUrl = named.body.requestUrl as string, path = new URL(requestUrl).pathname;
    assert.equal(requestUrl, `${page}/workspace-api/chat-platforms/googlechat/${projectNumber}/events`);
    assert.deepEqual(named.body.manifest.googleCloud.chatApiConfiguration.connection, { httpEndpointUrl: requestUrl, authenticationAudience: "Project Number" });
    assert.deepEqual(named.body.manifest, googleChatConnector().manifest({ appName: "Workspace bot", installation: projectNumber, revision: named.body.updatedAt, requestUrl }));

    const post = async (delivery: PlatformDelivery) => {
      const response = await ws.call("POST", path, delivery.rawBody, { "content-type": "application/json", ...delivery.headers as Headers });
      noCredentials(response);
      return response;
    };
    // Each event is sent now: its own time must lie within its token's life.
    const event = (change: Change = {}) => ({ ...mention, ...change, eventTime: new Date().toISOString(),
      message: { ...mention.message, createTime: new Date().toISOString(), ...change.message }, user: { ...mention.user, ...change.user }, space: { ...mention.space, ...change.space } });
    const message = (name: string) => `${space}/messages/${name}`;
    const listed = async () => (await call(ops.list.id, {})).body.find((row: { id: string }) => row.id === id);
    const saved = (delivery: string) => ws.database.chatPlatforms.delivery(id, delivery);
    const handovers = () => ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });
    const at = () => Date.now();

    // A key that is not the service account's is refused by Google and not kept; the right one names the app and activates the installation.
    const wrong = await call(ops.update.id, { id, credentials: { serviceAccountEmail, privateKey: otherKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString() } });
    assert.equal(wrong.body.state, "off");
    assert.equal(wrong.body.reason, "revoked");
    assert.equal(ws.exchanges(), 1);
    const active = await call(ops.update.id, { id, credentials: { privateKey }, state: "on" });
    assert.equal(active.status, 200, JSON.stringify(active.body));
    assert.equal(active.body.botUserId, "users/app");
    assert.equal(active.body.state, "active");
    assert.equal(ws.exchanges(), 2);
    assert.deepEqual(active.body.credentials, [{ id: "projectNumber", secret: false, set: true, value: projectNumber },
      { id: "serviceAccountEmail", secret: false, set: true, value: serviceAccountEmail }, { id: "privateKey", secret: true, set: true },
      { id: "customerId", secret: false, set: true, value: customerId }, { id: "domainId", secret: false, set: true, value: domainId }]);

    // An event without Google Chat's valid token, for another project or customer, or older than its token, makes nothing.
    const unsigned = { headers: {}, rawBody: JSON.stringify(event()) };
    const expired = signed(event(), at() - 2 * 3600_000);
    const otherSigner = signed(event(), at(), {}, otherKey.privateKey);
    const otherProject = signed(event(), at(), { aud: "999999999999" });
    const otherIssuer = signed(event(), at(), { iss: "someone@example-project.iam.gserviceaccount.com" });
    const otherCustomer = signed(event({ space: { customer: "customers/C0other99" } }), at());
    const replayed = { headers: signed(event(), at()).headers, rawBody: JSON.stringify({ ...event(), eventTime: new Date(at() - 3 * 3600_000).toISOString() }) };
    // Someone of another company: in a space of ours, and in a direct message with the app, where no customer is named.
    const outsider = { name: "users/400000000000000000001", type: "HUMAN", domainId: "other-company" };
    const otherDomain = signed(event({ user: outsider, message: { name: message("outsider.1"), sender: outsider } }), at());
    const otherDomainDirect = signed(event({ space: { spaceType: "DIRECT_MESSAGE", singleUserBotDm: true, customer: undefined }, user: outsider,
      message: { name: message("outsider.2"), sender: outsider, annotations: [] } }), at());
    for (const refused of [unsigned, expired, otherSigner, otherProject, otherIssuer, otherCustomer, replayed, otherDomain, otherDomainDirect]) assert.equal((await post(refused)).status, 401);
    assert.equal(await saved(mention.message.name), undefined);
    assert.deepEqual(await ws.database.chatPlatforms.workspacesWithDeliveries(), []);
    assert.equal((await listed()).verifiedAt, undefined);
    // The certificates were read once: a refused delivery reads them again only when they are older than five minutes.
    assert.deepEqual(ws.reads, { certificates: 1 });
    assert.equal(ws.requests.length, 0);

    // A space that admits other companies' people is refused whole, even for our own people: nothing is kept but the reason, and nobody is asked or told.
    assert.equal((await post(signed(event({ space: { externalUserAllowed: true }, message: { name: message("external.1") } }), at()))).status, 200);
    assert.equal((await saved(message("external.1")))?.outcome, "outside_installation");
    assert.deepEqual(ws.lookups, []);
    // Someone Google Chat says is not in the space makes nothing, and is told nothing.
    const notMember = event({ user: { name: stranger }, message: { name: message("stranger.1"), sender: { name: stranger, type: "HUMAN" } } });
    assert.equal((await post(signed(notMember, at()))).status, 200);
    assert.equal((await saved(message("stranger.1")))?.outcome, "not_a_member");
    assert.deepEqual(ws.lookups, [stranger]);
    assert.equal(ws.requests.length, 0);

    // A speaker who has not linked their account is told alone how to, in a private message in the thread, and nothing is handed over (AGP-060).
    assert.equal((await post(signed(event(), at()))).status, 200);
    assert.equal(typeof (await listed()).verifiedAt, "number");
    assert.equal((await saved(mention.message.name))?.outcome, "not_linked");
    assert.deepEqual(await handovers(), []);
    assert.equal(ws.requests.length, 1);
    const [invitation] = ws.requests;
    assert.deepEqual([invitation.method, invitation.url], ["POST", `${api}${space}/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`]);
    assert.deepEqual(invitation.body.privateMessageViewer, { name: speaker });
    assert.deepEqual(invitation.body.thread, { name: thread });
    assert.equal(invitation.body.markupSyntax, "MARKUP_SYNTAX_CHAT");
    const link = async (body: Record<string, any>, who: Headers) => {
      const address = (body.text as string).match(/#\/platform-link\/([\w-]{43})$/)?.[1];
      assert.ok(address, "the private message carries the workspace's link address");
      const preview = await ws.call("POST", routes.platformLinkRequest, { token: address }, who);
      assert.equal(preview.status, 200);
      const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token: address, selected: [{ index: 0, duration: "P1D" }] },
        { ...who, "if-match": String(preview.headers.etag) });
      assert.equal(confirmed.status, 204);
      return preview.body.speaker;
    };
    const first = await link(invitation.body, admin);
    assert.deepEqual(first, { platform: "googlechat", workspace: domainId, user: speaker });

    // The linked speaker's next message arrives twice at once and again: one mention, handed to their own account.
    const second = message("second.second");
    const next = event({ message: { name: second, text: "@Workspace summarize the plan", argumentText: " summarize the plan" } });
    const results = await Promise.all([post(signed(next, at())), post(signed(next, at()))]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal((await post(signed(next, at()))).status, 200);
    const kept = await saved(second);
    assert.equal(kept?.state, "handed");
    assert.deepEqual({ ...kept.mention, sentAt: undefined }, { installation: projectNumber, speaker: first, text: "summarize the plan",
      conversation: space, thread, deliveryId: second, sentAt: undefined });

    // A second person links their own Google account; each one's mention is handed to them alone (AGP-AT-03).
    const member = await ws.person("google-chat-member", "member");
    const theirs = (name: string, change: Change = {}) => event({ ...change, user: { name: colleague, ...change.user },
      message: { name: message(name), sender: { name: colleague, type: "HUMAN" }, ...change.message } });
    assert.equal((await post(signed(theirs("colleague.1"), at()))).status, 200);
    assert.equal((await saved(message("colleague.1")))?.outcome, "not_linked");
    assert.deepEqual((await link(ws.requests.at(-1)!.body, member)), { platform: "googlechat", workspace: domainId, user: colleague });
    // In a direct message with the app no mention is needed.
    const direct = theirs("direct.1", { space: { spaceType: "DIRECT_MESSAGE", singleUserBotDm: true, customer: undefined },
      message: { annotations: [], text: "what changed this week", argumentText: "what changed this week", thread: undefined } });
    assert.equal((await post(signed(direct, at()))).status, 200);
    assert.equal((await saved(message("direct.1")))?.state, "handed");
    const events = await handovers();
    assert.deepEqual(events.map(entry => [(entry.data as { account: string }).account, (entry.data as { deliveryId: string }).deliveryId]).sort(),
      [["google-chat-admin", second], ["google-chat-member", message("direct.1")]]);
    assert.ok(!JSON.stringify(events).includes("summarize the plan"));
    // A message in a space that does not mention the app is taken once too, with its reason.
    assert.equal((await post(signed(event({ message: { name: message("plain.1"), annotations: [] } }), at()))).status, 200);
    assert.equal((await saved(message("plain.1")))?.outcome, "not_a_mention");
    // Where Google will not write to someone privately, the thread is told in Google Chat's words, without the link.
    const beforeNotice = ws.requests.length;
    assert.equal((await post(signed(event({ user: { name: unreachable }, message: { name: message("unreachable.1"), sender: { name: unreachable, type: "HUMAN", domainId } } }), at()))).status, 200);
    const [refusedPrivate, notice] = ws.requests.slice(beforeNotice);
    assert.deepEqual(refusedPrivate.body.privateMessageViewer, { name: unreachable });
    assert.equal(notice.body.privateMessageViewer, undefined);
    assert.equal(notice.body.text, "The app could not write to you privately to link your account. Write to the app in a direct message, then mention it again.");
    assert.ok(!JSON.stringify(notice.body).includes("platform-link"));
    const invitations = ws.requests.length;

    // A first state and the answer reply in the thread that asked, and the next state updates the first in place.
    const connector = googleChatConnector("users/app");
    const target = { conversation: kept.mention!.conversation, thread: kept.mention!.thread };
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "google-chat-fixture" };
    const send = async (request: ReturnType<typeof connector.answer>) => {
      const queued = await queuePlatformRequest(ws.tasks(), as, id, request);
      assert.ok("id" in queued);
      await ws.tasks().tick();
      await ws.tasks().idle();
      const done = await ws.tasks().get(queued.id);
      assert.equal(done?.state, "done");
      noCredentials(await ws.database.work.tasks.get(queued.id));
      return done.output;
    };
    const firstReply = `${space}/messages/reply-${invitations + 1}`;
    assert.deepEqual(await send(connector.state(target, { state: "queued", text: "Your Workspace Agent is queued." })), { message: firstReply });
    assert.deepEqual(await send(connector.state(target, { state: "running", text: "Your Workspace Agent is working." }, firstReply)), { message: firstReply });
    const answered = await send(connector.answer({ ...target, text: "The plan has three steps.", links: [{ text: "Plan", url: page + "/d/plan" }] }));
    assert.ok("message" in (answered as object));
    const [queued, update, answer] = ws.requests.slice(invitations);
    assert.deepEqual([queued.method, queued.body.thread, queued.body.text], ["POST", { name: thread }, "Your Workspace Agent is queued."]);
    assert.deepEqual([update.method, update.url, update.body.text], ["PATCH", `${api}${firstReply}?updateMask=text,cardsV2`, "Your Workspace Agent is working."]);
    assert.equal(answer.body.text, "The plan has three steps.");
    assert.deepEqual(answer.body.cardsV2[0].card.sections[0].widgets[0].buttonList.buttons, [{ text: "Plan", onClick: { openLink: { url: page + "/d/plan" } } }]);
    // One bearer served the private messages and the three sends.
    assert.equal(ws.exchanges(), 2);

    // Over MCP an administrator's app sees the same installation and none of its secrets.
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const tool = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, admin);
    noCredentials(tool);
    const [overMcp] = JSON.parse(tool.body.result.content[0].text).filter((row: { platform: string }) => row.platform === "googlechat");
    assert.deepEqual([overMcp.id, overMcp.platform, overMcp.state, overMcp.botUserId], [id, "googlechat", "active", "users/app"]);
    assert.deepEqual(overMcp.manifest, (await listed()).manifest);
    assert.equal(overMcp.requestUrl, requestUrl);

    // Pausing the installation: its address then answers as an unknown one.
    assert.equal((await call(ops.update.id, { id, state: "off" })).body.state, "off");
    assert.equal((await post(signed(event({ message: { name: message("off.1") } }), at()))).status, 404);

    for (const record of [await ws.database.work.outbox.list({ workspace: "default", limit: 100 }), await ws.database.work.audit.list({ workspace: "default", limit: 100 }), ws.lines]) {
      noCredentials(record);
    }
    assert.deepEqual(ws.reads, { certificates: 1 });
  });
}
