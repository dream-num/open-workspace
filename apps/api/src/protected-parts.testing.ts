import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { parseChangesetToProtocol } from "@univerjs-pro/collaboration";
import { UnitAction, UnitObject, type UniverType } from "@univerjs/protocol";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/** What the tests of protected parts share (PP1): a budget sheet that Ada owns, Bob edits, Cleo manages and Dan views. */

export type Engine = "sqlite" | "postgres";

export async function world(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}) });
  } finally {
    // After the server closes: a database stopped under a server's open pool keeps it waiting at close.
    if (pg) context.after(() => pg.stop());
  }
  const { call, capability, mcp, app } = server;
  /** Who each session is, for the editors below. */
  const users = new Map<Headers, string>();
  const person: typeof server.person = async (id, ...rest) => {
    const headers = await server.person(id, ...rest);
    users.set(headers, id);
    return headers;
  };
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const cleo = await person("cleo", "member");
  const dan = await person("dan", "member");
  const made = (await call("POST", routes.files, { kind: "sheet", name: "Budget", parentId: null }, ada)).body as FileView;
  for (const [who, role] of [["bob", "editor"], ["cleo", "manager"], ["dan", "viewer"]] as const) {
    const shared = await capability("drive.access.grant", { id: made.id, subject: { kind: "user", id: who }, role }, ada);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
  }
  assert.equal((await call("POST", routes.fileUnit(made.id), {}, ada)).status, 200);
  const tool = async (name: string, input: object, who: Headers) => {
    const result = (await mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body?.result;
    return { refused: Boolean(!result || result.isError), text: String(result?.content?.[0]?.text ?? ""), structured: result?.structuredContent };
  };
  /** What the editors' permission service is answered for an object of the sheet. */
  const allowed = async (who: Headers, objectID: string, actions: UnitAction[], objectType = UnitObject.SelectRange) => {
    const answered = await call("POST", "/universer-api/authz/-/object/-/batch_allowed", { requests: [{ unitID: made.id, objectID, objectType, actions }] }, who);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    return Object.fromEntries((answered.body.objectActions[0].actions as { action: UnitAction; allowed: boolean }[]).map(({ action, allowed: yes }) => [UnitAction[action], yes]));
  };
  /** A request to the server's own listener, where the Univer Server SDK's routes are, as the editors' client sends it. */
  let address: string | undefined;
  const sdk = async (method: "GET" | "POST", path: string, who: Headers, body?: object) => {
    address ??= await server.server.app.listen({ port: 0, host: "127.0.0.1" });
    const response = await fetch(address + path, { method, headers: { ...who, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text };
  };
  /** Someone's editor with a document open: its collaboration session, and what the service said to it. */
  const editors = new Map<string, Promise<{ member: string; received: any[]; sent: number }>>();
  const editor = (who: Headers, id: string) => {
    const user = users.get(who)!;
    const open = editors.get(`${user} ${id}`) ?? (async () => {
      const answer = (await sdk("GET", `/universer-api/user/session-ticket?unitID=${id}`, who)).body;
      const ticket = answer.ticket ?? answer.sessionTicket ?? answer.data?.ticket;
      const socket = new WebSocket(`${address!.replace("http", "ws")}/universer-api/comb/connect?unitID=${id}&sessionTicket=${encodeURIComponent(ticket)}`, { headers: who } as never);
      const received: any[] = [];
      socket.onmessage = (message) => { received.push(JSON.parse(String(message.data))); };
      await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The collaboration session did not open.")); });
      context.after(() => socket.close());
      socket.send(JSON.stringify({ cmd: 1, routeKey: "" }));
      await until(() => received.some((message) => message.cmd === 1));
      socket.send(JSON.stringify({ cmd: 2, routeKey: id, joinReq: { rooms: [{ roomID: id, args: "" }] } }));
      await until(() => received.some((message) => message.cmd === 2));
      const members = received.find((message) => message.cmd === 2).joinRsp.roomInfos[id].members as { memberID: string; userID: string }[];
      return { member: members.find((entry) => entry.userID === user)!.memberID, received, sent: 0 };
    })();
    editors.set(`${user} ${id}`, open);
    return open;
  };
  const until = async (found: () => boolean) => {
    for (const end = Date.now() + 30_000; !found();) {
      if (Date.now() > end) assert.fail("The collaboration service did not answer within 30 seconds.");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  /**
   * A change as an editor's page submits it, straight to the collaboration service: what refuses it there holds for
   * whoever leaves the page aside. Answers the refusal's words, or nothing when it was applied.
   */
  const submit = async (who: Headers, id: string, type: UniverType, mutations: { id: string; params: unknown }[]) => {
    const { revision } = (await call("POST", routes.fileUnit(id), {}, who)).body as { revision: number };
    const open = await editor(who, id);
    const reqId = ++open.sent;
    const answered = await sdk("POST", `/universer-api/comb/${type}/unit/${id}/new_changes`, who, { unitID: id, type, memberID: open.member,
      changeset: parseChangesetToProtocol({ unitID: id, type: type as never, baseRev: revision, revision: revision + 1, userID: "", memberID: open.member, sid: open.member, reqId, mutations: mutations as never }) });
    const told = () => open.received.flatMap(({ collaMsg }) => collaMsg ? [[collaMsg.csAckEvent, undefined], ...[collaMsg.permissionRejEvent, collaMsg.csRejEvent, collaMsg.csShouldRetryEvent ?? collaMsg.changesetShouldRetryEvent].map((event) => [event, event?.reason ?? "refused"])] : [])
      .find(([event]) => event?.cs?.reqId === reqId && event.cs.memberID === open.member) as [unknown, string | undefined] | undefined;
    if (answered.body.error?.code !== 1) return JSON.stringify(answered.body);
    await until(() => Boolean(told()));
    return told()![1];
  };
  const write = (who: Headers, cell = "A1") => capability("office.sheet.write", { id: made.id, cell, rows: [[7]] }, who);
  return { ...server, person, sdk, submit, call, capability, tool, app, ada, bob, cleo, dan, sheet: made, allowed, write };
}
