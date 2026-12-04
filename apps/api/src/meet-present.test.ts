import assert from "node:assert/strict";
import { test } from "node:test";
import { UnitAction } from "@univerjs/protocol";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Presenting a workspace file in a call and following via Univer operations (MA4; AGH-130 to AGH-135; HAT-38, HAT-40,
 * HAT-41; issue #1017), verified over HTTP, MCP, Univer authz, and a real collaboration WebSocket on SQLite & PostgreSQL.
 */

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: call presentation lifecycle, MCP, WebSocket liveshare.operation, and AGH-131 temporary access + eviction`, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  if (pg) t.after(() => pg.stop());

  const [ada, gus, outsider] = await Promise.all([
    app.person("ada", "member"),
    app.person("gus", "member"),
    app.person("outsider", "member"),
  ]);

  const ok = async (id: string, input: object, who: Headers) => {
    const res = await app.capability(id, input, who);
    assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  // Ada creates a private slide deck that Gus and Outsider cannot open in Drive.
  const made = await app.call("POST", "/workspace-api/files", { kind: "slide", name: "Q3 Deck", parentId: null }, ada);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const deckId = made.body.id as string;

  // Verify Gus has no Drive access or collaboration unit access beforehand.
  assert.equal((await app.call("GET", `/workspace-api/files/${deckId}`, undefined, gus)).status, 404);
  assert.equal((await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, gus)).status, 404);

  // Ada starts a meeting and Ada + Gus join.
  const { meeting } = await ok("meet.meeting.create", { access: "trusted" }, ada);
  const adaJoin = await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada);
  const callId = adaJoin.join.call.id as string;
  await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, gus);

  // Ada starts presenting the private deck over HTTP.
  const started = await ok("meet.present.start", { call: callId, file: deckId }, ada);
  assert.equal(started.presentation.file.id, deckId);
  assert.equal(started.presentation.file.kind, "slide");
  assert.equal(started.presentation.presenter.user, "ada");

  // CallView.presenting is visible on rtc.call.get for admitted participants.
  const callState = await ok("rtc.call.get", { call: callId }, gus);
  assert.equal(callState.call.presenting.file.id, deckId);

  // AGH-131: Gus STILL has no persistent Drive access to the file!
  assert.equal((await app.call("GET", `/workspace-api/files/${deckId}`, undefined, gus)).status, 404);

  // AGH-131: Gus CAN open the collaboration unit and gets strictly view-only authz while presented.
  const gusUnit = await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, gus);
  assert.equal(gusUnit.status, 200, JSON.stringify(gusUnit.body));
  const gusAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: deckId, objectID: deckId, objectType: 1, actions: [UnitAction.View, UnitAction.Edit, UnitAction.Comment, UnitAction.Copy] }],
  }, gus);
  assert.equal(gusAuthz.status, 200);
  assert.deepEqual(gusAuthz.body.objectActions[0].actions, [
    { action: UnitAction.View, allowed: true },
    { action: UnitAction.Edit, allowed: false },
    { action: UnitAction.Comment, allowed: false },
    { action: UnitAction.Copy, allowed: false },
  ]);

  // Outsider (not in the call) is STILL refused.
  assert.equal((await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, outsider)).status, 404);
  const outsiderAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: deckId, objectID: deckId, objectType: 1, actions: [UnitAction.View] }],
  }, outsider);
  assert.deepEqual(outsiderAuthz.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);

  // Single presenter & strict validation checks.
  assert.equal((await app.capability("meet.present.start", { call: callId, file: deckId, takeover: true }, gus)).status, 404, "Gus cannot present a file he cannot read in Drive");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.operation.set-active-slide", params: { unitId: deckId, subUnitId: "s2" } },
  }, gus)).status, 403, "non-presenter cannot send view operations");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.mutation.add-slide-page", params: { unitId: deckId } },
  }, ada)).status, 400, "mutation operation is refused");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.operation.set-active-slide", params: { unitId: "other-file", subUnitId: "s2" } },
  }, ada)).status, 400, "mismatched unitId is refused");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.operation.set-zoom-ratio", params: { unitId: deckId, zoomRatio: 999 } },
  }, ada)).status, 400, "out-of-range zoomRatio is refused");

  // Listen on a real local port to test real Univer WebSocket liveshare.operation delivery & eviction!
  const baseUrl = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const wsBase = baseUrl.replace(/^http/, "ws");

  // AGH-131 / B4: Gus cannot list document comment threads via temporary presentation view access (Ada can).
  const adaComments = await fetch(`${baseUrl}/universer-api/comment/unit/${encodeURIComponent(deckId)}/list`, { headers: { ...ada } });
  assert.equal(adaComments.status, 200, await adaComments.text());
  const gusComments = await fetch(`${baseUrl}/universer-api/comment/unit/${encodeURIComponent(deckId)}/list`, { headers: { ...gus } });
  assert.equal(gusComments.status, 403, await gusComments.text());
  const ticketRes = await fetch(`${baseUrl}/universer-api/user/session-ticket?unitID=${encodeURIComponent(deckId)}`, {
    method: "GET",
    headers: { ...gus },
  });
  assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
  const ticketBody = await ticketRes.json() as { ticket?: string; sessionTicket?: string; data?: { ticket?: string } };
  const sessionTicket = ticketBody.ticket ?? ticketBody.sessionTicket ?? ticketBody.data?.ticket;
  assert.ok(sessionTicket, JSON.stringify(ticketBody));

  const ws = new WebSocket(`${wsBase}/universer-api/comb/connect?unitID=${encodeURIComponent(deckId)}&sessionTicket=${encodeURIComponent(sessionTicket)}`, { headers: gus } as never);
  const received: Array<Record<string, unknown>> = [];
  let wsClosed = false;
  ws.addEventListener("message", (event) => { received.push(JSON.parse(String(event.data)) as Record<string, unknown>); });
  ws.addEventListener("close", () => { wsClosed = true; });
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("WS failed to open")); });
  t.after(() => { if (!wsClosed) ws.close(); });

  const until = async (what: string, found: () => boolean) => {
    const end = Date.now() + 5_000;
    while (!found()) {
      if (Date.now() > end) assert.fail(`${what} not received: ${JSON.stringify(received)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  ws.send(JSON.stringify({ cmd: 1, routeKey: "" }));
  await until("HELLO", () => received.some((m) => m.cmd === 1));
  ws.send(JSON.stringify({ cmd: 2, routeKey: deckId, joinReq: { rooms: [{ roomID: deckId, args: "" }] } }));
  await until("JOIN", () => received.some((m) => m.cmd === 2));
  assert.equal(received.find((m) => m.cmd === 2)?.code, 1, JSON.stringify(received));

  // Ada sends a valid view operation over MCP (`meet_present_view`).
  const mcpView = await app.mcp("tools/call", {
    name: "meet_present_view",
    arguments: {
      call: callId,
      file: deckId,
      operation: { id: "slide.operation.set-active-slide", params: { unitId: deckId, subUnitId: "slide-2" } },
    },
  }, ada);
  assert.equal(mcpView.body.result.isError, undefined, JSON.stringify(mcpView.body));
  const viewResult = JSON.parse(mcpView.body.result.content[0].text);
  assert.equal(viewResult.view.revision, 1);

  // Gus's collaboration WebSocket receives the trusted liveshare.operation event!
  await until("liveshare.operation", () => received.some((m) => (m.collaMsg as { eventID?: string } | undefined)?.eventID === "liveshare.operation"));
  const liveMsg = received.find((m) => (m.collaMsg as { eventID?: string } | undefined)?.eventID === "liveshare.operation")!;
  const liveOp = (liveMsg.collaMsg as { liveShareOperation: { unitID: string; operations: Record<string, { id: string; params: string }> } }).liveShareOperation;
  assert.equal(liveOp.unitID, deckId);
  assert.equal(liveOp.operations["slide.operation.set-active-slide"]?.id, "slide.operation.set-active-slide");
  assert.deepEqual(JSON.parse(liveOp.operations["slide.operation.set-active-slide"]!.params), { unitId: deckId, subUnitId: "slide-2" });

  // Late joiner (meet.present.get over MCP) reads the latest view state.
  const mcpGet = await app.mcp("tools/call", { name: "meet_present_get", arguments: { call: callId } }, gus);
  const getResult = JSON.parse(mcpGet.body.result.content[0].text);
  assert.equal(getResult.presentation.view.operations["slide.operation.set-active-slide"].params.subUnitId, "slide-2");

  // Ada stops presenting over MCP (`meet_present_stop`).
  const mcpStop = await app.mcp("tools/call", { name: "meet_present_stop", arguments: { call: callId } }, ada);
  assert.equal(mcpStop.body.result.isError, undefined, JSON.stringify(mcpStop.body));
  assert.equal(JSON.parse(mcpStop.body.result.content[0].text).stopped, true);

  // AGH-131: Gus's collaboration WebSocket is IMMEDIATELY evicted and future access is refused!
  await until("WebSocket eviction", () => wsClosed);
  assert.equal(wsClosed, true);
  assert.equal((await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, gus)).status, 404);
  const afterAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: deckId, objectID: deckId, objectType: 1, actions: [UnitAction.View] }],
  }, gus);
  assert.deepEqual(afterAuthz.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);

  // B3 / EN2: A protected file cannot be opened by an unapproved follower even while actively presented.
  const admin = await app.person("admin", "admin", "default", 600_000);
  const protectedDrive = (await ok(teamDriveOperations.create.id, { name: "Restricted" }, admin)) as TeamDrive;
  await ok(teamDriveOperations.addMember.id, { id: protectedDrive.id, userId: "ada", role: "contentManager" }, admin);
  const protectedDeckRes = await app.call("POST", "/workspace-api/files", { kind: "slide", name: "Board Deck", parentId: protectedDrive.id }, ada);
  assert.equal(protectedDeckRes.status, 201, JSON.stringify(protectedDeckRes.body));
  const protectedDeckId = protectedDeckRes.body.id as string;

  // Ada starts presenting the deck, then admin marks its Team Drive protected (EN2).
  await ok("meet.present.start", { call: callId, file: protectedDeckId }, ada);
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: protectedDrive.id }, reverifyHours: 1, approvers: "managers" }, admin);

  // Unapproved follower Gus is refused opening the collaboration unit (403) and denied View authz on the protected file!
  const gusProtectedUnit = await app.call("POST", `/workspace-api/files/${protectedDeckId}/unit`, {}, gus);
  assert.equal(gusProtectedUnit.status, 403, JSON.stringify(gusProtectedUnit.body));
  const gusProtectedAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: protectedDeckId, objectID: protectedDeckId, objectType: 1, actions: [UnitAction.View] }],
  }, gus);
  assert.deepEqual(gusProtectedAuthz.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);
  await ok("meet.present.stop", { call: callId }, ada);
  // Starting a presentation of an already-protected file without an approved browser is also refused (403).
  assert.equal((await app.capability("meet.present.start", { call: callId, file: protectedDeckId }, ada)).status, 403);
});
