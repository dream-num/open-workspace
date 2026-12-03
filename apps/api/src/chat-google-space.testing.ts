import assert from "node:assert/strict";
import { createVerify } from "node:crypto";
import { accountKey, customerId, domainId, serviceAccountEmail, space, speaker, thread } from "@open-workspace/connector-google-chat/testing";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";

const endpoint = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/";
export const sourceScopes = [scope + "chat.app.messages.readonly", scope + "chat.app.spaces"];
const iso = (at: number) => new Date(at).toISOString();
const response = (status: number, body: object) => ({ status, body: JSON.stringify(body) });

export function googleSpaceStand() {
  const current = new Map<string, Record<string, unknown>>(), copies = new Map<string, Record<string, unknown>>();
  const changes: { at: number; entry: object }[] = [];
  const reads: string[] = [], pages: { filter: string; page: string | null }[] = [], writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  let approved = true, joined = true, external = false, lost = false, failRoot = false;
  let owner = customerId, visibility = "PRIVATE";
  function add(key: string, text: string, at: number, options: Record<string, unknown> = {}, kind: "created" | "updated" | "deleted" = "created") {
    const name = space + "/messages/" + key;
    const message = { ...current.get(name), name, space: { name: space }, thread: { name: key === "root" || options.threadReply ? thread : space + "/threads/" + key },
      sender: { name: speaker, type: "HUMAN", domainId }, text, createTime: current.get(name)?.createTime ?? iso(at),
      ...(kind === "updated" && { lastUpdateTime: iso(at) }), ...(kind === "deleted" && { deleteTime: iso(at) }), ...options };
    current.set(name, message);
    const type = kind[0]!.toUpperCase() + kind.slice(1);
    changes.push({ at, entry: { name: space + "/spaceEvents/e" + changes.length, eventTime: iso(at),
      eventType: "google.workspace.chat.message.v1." + kind, ["message" + type + "EventData"]: { message: { ...message } } } });
    return name;
  }
  const transport: GuardedOutsideTransport = async req => {
    const url = new URL(req.url);
    if (req.url === endpoint) {
      const [head, body, signature] = (new URLSearchParams(req.body).get("assertion") ?? "").split(".");
      assert.ok(createVerify("RSA-SHA256").update(head + "." + body).verify(accountKey.publicKey, Buffer.from(signature!, "base64url")));
      const claim = JSON.parse(Buffer.from(body!, "base64url").toString());
      assert.equal(claim.iss, serviceAccountEmail); assert.equal(claim.aud, endpoint);
      const event = claim.scope !== scope + "chat.bot";
      if (event) {
        assert.deepEqual(claim.scope.split(" ").sort(), [...sourceScopes].sort());
        if (!approved) return response(400, { error: "invalid_scope" });
      }
      return response(200, { access_token: event ? "fixture-event-reader" : "fixture-normal-bot", expires_in: 3500 });
    }
    assert.equal(url.origin, "https://chat.googleapis.com");
    const path = url.pathname.slice(4), source = req.headers.authorization === "Bearer fixture-event-reader";
    if (!source) assert.equal(req.headers.authorization, "Bearer fixture-normal-bot");
    if (source) assert.equal(req.method, "GET", "the event reader cannot write even with Google's space grant");
    assert.ok(path === space || path.startsWith(space + "/"), "no directory or other space");
    if (source && !approved) return response(403, {});
    if (path === space) return response(200, { name: space, displayName: "Google design group", spaceType: "SPACE", customer: "customers/" + owner,
      ...(external && { externalUserAllowed: true }), ...(source && { accessSettings: { accessState: visibility } }) });
    if (path === space + "/members") {
      assert.ok(!source, "the existing bot grant reads ordinary space members");
      return response(200, { memberships: joined ? [{ state: "JOINED", member: { type: "HUMAN", name: speaker, displayName: "Grace Lin", domainId } }] : [] });
    }
    if (path === space + "/spaceEvents") {
      assert.ok(source); const filter = url.searchParams.get("filter")!, page = url.searchParams.get("pageToken");
      const start = Date.parse(/startTime="([^"]+)"/.exec(filter)![1]!), end = Date.parse(/endTime="([^"]+)"/.exec(filter)![1]!);
      assert.ok(start < end && start >= Date.now() - 28 * 86_400_000, "the public event API has 28-day retention"); assert.match(filter, /eventTypes:"google\.workspace\.chat\.message\.v1\.deleted"/);
      pages.push({ filter, page });
      const matches = changes.filter(row => row.at > start && row.at <= end).sort((a, b) => a.at - b.at);
      const offset = page ? Number(page) : 0;
      return response(200, { spaceEvents: matches.slice(offset, offset + 2).map(row => row.entry), ...(matches.length > offset + 2 && { nextPageToken: String(offset + 2) }) });
    }
    if (req.method === "GET" && path === space + "/messages") {
      if (failRoot) { failRoot = false; return response(503, {}); }
      assert.ok(source); assert.equal(url.searchParams.get("filter"), "thread.name = " + thread); assert.equal(url.searchParams.get("orderBy"), "createTime ASC");
      const root = [...current.values()].find(m => (m.thread as { name?: string })?.name === thread && m.threadReply !== true && !m.privateMessageViewer);
      return response(200, { messages: root ? [root] : [] });
    }
    if (req.method === "GET") {
      if (path.includes("/messages/client-")) return copies.has(path) ? response(200, copies.get(path)!) : response(404, {});
      assert.ok(source, "reading a person's original needs Google's approved scope");
      reads.push(path);
      return current.has(path) ? response(200, current.get(path)!) : response(404, {});
    }
    const body = req.body ? JSON.parse(req.body) : {};
    writes.push({ method: req.method, path, body });
    if (req.method === "POST") {
      const marker = url.searchParams.get("messageId")!;
      assert.match(marker, /^client-[0-9a-f-]{36}$/); assert.equal(marker, "client-" + url.searchParams.get("requestId"));
      if (body.thread) { assert.deepEqual(body.thread, { name: thread }); assert.equal(url.searchParams.get("messageReplyOption"), "REPLY_MESSAGE_OR_FAIL"); }
      const name = space + "/messages/remoteone";
      const saved = { name, clientAssignedMessageId: marker, sender: { name: "users/app", type: "BOT" }, text: body.text };
      copies.set(space + "/messages/" + marker, saved);
      if (lost) { lost = false; throw new Error("Reply was lost after Google accepted the ID"); }
      return response(200, saved);
    }
    return response(200, req.method === "DELETE" ? {} : { name: path, text: body.text });
  };
  return { transport, add, current, reads, writes, pages, copies, approve(value: boolean) { approved = value; },
    member(value: boolean) { joined = value; }, setExternal(value: boolean) { external = value; }, setCustomer(value: string) { owner = value; },
    setVisibility(value: string) { visibility = value; }, loseReply() { lost = true; }, interruptRoot() { failRoot = true; } };
}
