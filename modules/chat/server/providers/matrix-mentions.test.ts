import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderMessage } from "../provider.ts";
import { chatFor, startHomeserver } from "../testing-setup.ts";
import { RECORD } from "./matrix.ts";

test("Matrix returns the committed draft on retry and authenticates picks and app authors on recovery", async (context) => {
  const homeserver = await startHomeserver();
  context.after(() => homeserver.stop());
  const { provider } = chatFor(homeserver.url);
  context.after(() => provider.close());
  const room = await provider.createRoom("acme", { id: "budget", kind: "space", name: "Budget" }, [
    { user: "ada", name: "Ada", role: "manager" },
  ]);
  const { next } = await provider.sync("acme", undefined, 0);
  const draft: ProviderMessage = {
    id: "picked-message", text: "@Reviewer", everyone: false, files: [], picked: true,
    mentions: [{ start: 0, length: 9, ref: { kind: "connector", id: "reviewer", resource: { workspace: "acme", type: "chat.conversation", id: "budget" } } }],
  };
  const first = await provider.send("acme", room, "ada", draft, draft.id);
  assert.deepEqual(first.message, draft);
  const retry = await provider.send("acme", room, "ada", { ...draft, text: "A different request" }, draft.id);
  assert.deepEqual(retry, first);
  const state: ProviderMessage = {
    id: "task-state", text: "Queued", files: [], everyone: false, mentions: [], root: first.eventId,
    app: { connector: "reviewer", name: "Reviewer", requester: "ada", task: "review", state: "queued" },
  };
  const posted = await provider.send("acme", room, "reviewer", state, state.id);
  assert.equal(posted.sender, "reviewer");
  assert.deepEqual(posted.message.app, state.app);
  const edited = await provider.edit("acme", room, "reviewer", posted.eventId,
    { ...state, app: { ...state.app!, state: "running" } }, "app-edit-review");
  assert.equal(await provider.settleEdit("acme", room, "reviewer", posted.eventId, "app-edit-review"), edited.eventId);

  // Include a copy carrying the original proof and a person's claim to app authorship in the recovered timeline.
  const fetch = globalThis.fetch;
  const replies = [
    { eventId: "$legacy", body: "> <@ada:chat.test> Earlier message\n> Second line\n\nNew reply", expected: "New reply" },
    { eventId: "$emote", body: "> * <@ada:chat.test> smiles\r\n\r\n> 90% is our target", expected: "> 90% is our target" },
    { eventId: "$own", body: "> 90% is our target", expected: "> 90% is our target" },
    { eventId: "$paragraphs", body: "> 90% is our target\n\nLet's review.", expected: "> 90% is our target\n\nLet's review." },
    { eventId: "$attributed", body: "> <@ada:chat.test> Good point\nAgreed", expected: "> <@ada:chat.test> Good point\nAgreed" },
  ];
  context.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (!response.url.includes("/sync?")) return response;
    type Event = { event_id: string; content: Record<string, unknown> & { [RECORD]?: { id: string; app?: ProviderMessage["app"] } } };
    const sync = await response.json() as { rooms: { join: Record<string, { timeline: { events: Event[] } }> } };
    const events = sync.rooms.join[room].timeline.events;
    const source = events.find(event => event.event_id === first.eventId)!;
    const copied = structuredClone(source);
    copied.event_id = "$copy";
    assert.ok(copied.content[RECORD]);
    copied.content[RECORD].id = "copied-message";
    copied.content[RECORD].app = state.app;
    const external = replies.map(({ eventId, body }) => ({ ...source, event_id: eventId, content: {
      msgtype: "m.text", body,
      "m.relates_to": { "m.in_reply_to": { event_id: first.eventId } },
    } }));
    events.push(copied, ...external);
    return Response.json(sync);
  });
  const recovered = (await provider.sync("acme", next, 0)).events;
  assert.deepEqual(recovered.find(event => event.eventId === first.eventId), first);
  assert.deepEqual(recovered.find(event => event.eventId === posted.eventId), posted);
  const edit = recovered.find(event => event.eventId === edited.eventId);
  assert.ok(edit?.type === "edit");
  assert.equal(edit.message.app?.state, "running");
  for (const { eventId, expected } of replies) {
    const reply = recovered.find(event => event.eventId === eventId);
    assert.ok(reply?.type === "message", eventId);
    assert.deepEqual([reply.message.quote, reply.message.text], [first.eventId, expected], eventId);
  }
  const copy = recovered.find(event => event.eventId === "$copy");
  assert.ok(copy?.type === "message");
  assert.equal(copy.message.picked, undefined);
  assert.equal(copy.message.app, undefined);
});

test("Matrix takes a confirmed message's audience only as the workspace signed it (issue #479)", async (context) => {
  const homeserver = await startHomeserver();
  context.after(() => homeserver.stop());
  const { provider } = chatFor(homeserver.url);
  context.after(() => provider.close());
  const room = await provider.createRoom("acme", { id: "plans", kind: "space", name: "Plans" }, [
    { user: "ada", name: "Ada", role: "manager" }, { user: "bob", name: "Bob", role: "member" },
  ]);
  const { next } = await provider.sync("acme", undefined, 0);
  const draft: ProviderMessage = { id: "confirmed-post", text: "For the two of us", everyone: false, files: [], mentions: [], audience: ["bob", "ada"] };
  const sent = await provider.send("acme", room, "ada", draft, draft.id);
  assert.deepEqual(sent.message.audience, ["bob", "ada"]);

  // Anyone in the room can write a record: one that narrows the audience, or names one without the workspace's proof,
  // is read without an audience.
  const fetch = globalThis.fetch;
  context.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (!response.url.includes("/sync?")) return response;
    type Event = { event_id: string; content: { [RECORD]: { id: string; audience?: string[]; audienceProof?: string } } };
    const sync = await response.json() as { rooms: { join: Record<string, { timeline: { events: Event[] } }> } };
    const events = sync.rooms.join[room].timeline.events;
    const source = events.find(event => event.event_id === sent.eventId)!;
    const narrowed = structuredClone(source);
    narrowed.event_id = "$narrowed";
    narrowed.content[RECORD].audience = [];
    const unsigned = structuredClone(source);
    unsigned.event_id = "$unsigned";
    unsigned.content[RECORD].id = "unsigned-post";
    delete unsigned.content[RECORD].audienceProof;
    events.push(narrowed, unsigned);
    return Response.json(sync);
  });
  const recovered = (await provider.sync("acme", next, 0)).events;
  const message = (eventId: string) => {
    const found = recovered.find(event => event.eventId === eventId);
    assert.ok(found?.type === "message", eventId);
    return found.message;
  };
  assert.deepEqual(message(sent.eventId).audience, ["bob", "ada"]);
  assert.equal(message("$narrowed").audience, undefined);
  assert.equal(message("$unsigned").audience, undefined);
});

test("Matrix takes file sharing roles only as the workspace signed them", async (context) => {
  const homeserver = await startHomeserver();
  context.after(() => homeserver.stop());
  const { provider } = chatFor(homeserver.url);
  context.after(() => provider.close());
  const room = await provider.createRoom("acme", { id: "decisions", kind: "space", name: "Decisions" }, [
    { user: "ada", name: "Ada", role: "manager" }, { user: "bob", name: "Bob", role: "member" },
  ]);
  const { next } = await provider.sync("acme", undefined, 0);
  const draft: ProviderMessage = { id: "shared-post", text: "Decision log", everyone: false, files: ["file-1"], shared: { "file-1": "editor" }, mentions: [] };
  const sent = await provider.send("acme", room, "ada", draft, draft.id);
  assert.deepEqual(sent.message.shared, { "file-1": "editor" });

  const fetch = globalThis.fetch;
  context.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (!response.url.includes("/sync?")) return response;
    type Event = { event_id: string; content: { [RECORD]: { id: string; shared?: Record<string, string>; sharedProof?: string } } };
    const sync = await response.json() as { rooms: { join: Record<string, { timeline: { events: Event[] } }> } };
    const events = sync.rooms.join[room].timeline.events;
    const source = events.find(event => event.event_id === sent.eventId)!;
    const tampered = structuredClone(source);
    tampered.event_id = "$tampered";
    tampered.content[RECORD].shared = { "file-1": "viewer" };
    const unsigned = structuredClone(source);
    unsigned.event_id = "$unsigned-shared";
    unsigned.content[RECORD].id = "unsigned-shared-post";
    delete unsigned.content[RECORD].sharedProof;
    events.push(tampered, unsigned);
    return Response.json(sync);
  });
  const recovered = (await provider.sync("acme", next, 0)).events;
  const message = (eventId: string) => {
    const found = recovered.find(event => event.eventId === eventId);
    assert.ok(found?.type === "message", eventId);
    return found.message;
  };
  assert.deepEqual(message(sent.eventId).shared, { "file-1": "editor" });
  assert.equal(message("$tampered").shared, undefined);
  assert.equal(message("$unsigned-shared").shared, undefined);
});
