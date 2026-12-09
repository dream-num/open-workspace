import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { UnitAction } from "@univerjs/protocol";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * MP1: Meet following a presented file with one's own Drive rights, view-only organization/presenter controls,
 * immediate edit revocation, non-eviction of own-access followers, and meeting-annotated Office history
 * (AGH-136, AGH-137, AGH-138; acceptance scenarios 27–32; issue #1240), verified on SQLite & PostgreSQL over
 * HTTP, MCP, Univer authz/comment/history endpoints, and real collaboration WebSockets.
 */

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: MP1 scenarios 27–32: follower own Drive rights, history meeting note, revocation within 5s, selective eviction, org & presenter view-only over HTTP and MCP`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const policyEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const observer: ServerModule = {
      manifest: { id: "mp1policyobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS] },
      start(_ctx, services) {
        const events: Events = services.get(EVENTS);
        const stop = events.listen((ev) => {
          if (ev.type === "meet.policy.changed") {
            policyEvents.push({ type: ev.type, data: ev.data as Record<string, unknown> });
          }
        });
        return { close() { stop?.(); } };
      },
    };

    const app = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, observer]);
    if (pg) t.after(() => pg.stop());

    const [ada, bob, carol, dave, gus] = await Promise.all([
      app.person("ada", "owner"),
      app.person("bob", "member"),
      app.person("carol", "member"),
      app.person("dave", "member"),
      app.person("gus", "member"),
    ]);

    const ok = async <T = any>(id: string, input: object, who: Headers): Promise<T> => {
      const res = await app.capability(id, input, who);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    const mcpCall = async <T = any>(name: string, args: object, who: Headers): Promise<T> => {
      const res = await app.mcp("tools/call", { name, arguments: args }, who);
      assert.equal(res.body.result.isError, undefined, `${name}: ${JSON.stringify(res.body)}`);
      return JSON.parse(res.body.result.content[0].text) as T;
    };

    // Ada creates a spreadsheet and grants:
    // - Bob: editor
    // - Carol: commenter
    // - Dave: viewer (with copy disabled via file access settings!)
    // - Gus: NO Drive access at all (temporary presentation viewer)
    const created = await app.call("POST", "/workspace-api/files", { kind: "sheet", name: "Q3 Forecast", parentId: null }, ada);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const sheetId = created.body.id as string;

    await ok("office.sheet.write", { id: sheetId, cell: "A1", rows: [["Metric", "Q3"], ["ARR", 100]] }, ada);
    await ok("drive.access.grant", { id: sheetId, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
    await ok("drive.access.grant", { id: sheetId, subject: { kind: "user", id: "carol" }, role: "commenter" }, ada);
    await ok("drive.access.grant", { id: sheetId, subject: { kind: "user", id: "dave" }, role: "viewer" }, ada);
    await ok("drive.access.settings.update", { id: sheetId, key: "copy", value: "editor", expectedVersion: 0 }, ada);
    await ok("drive.access.settings.update", { id: sheetId, key: "take_out", value: "editor", expectedVersion: 0 }, ada);

    // Create a titled meeting and admit everyone.
    const { meeting } = await ok<{ meeting: { id: string; code: string } }>(
      "meet.meeting.create",
      { title: "Q3 Planning Review", access: "trusted" },
      ada,
    );
    const adaJoin = await ok<{ join: { call: { id: string } } }>("meet.session.join", { code: meeting.code, clientKind: "page" }, ada);
    const callId = adaJoin.join.call.id;
    for (const who of [bob, carol, dave, gus]) {
      await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, who);
    }

    // Ada starts presenting the spreadsheet with default org policy ("own").
    const started = await ok<{ presentation: { file: { id: string }; viewOnly?: boolean } }>(
      "meet.present.start",
      { call: callId, file: sheetId },
      ada,
    );
    assert.equal(started.presentation.file.id, sheetId);
    assert.equal(started.presentation.viewOnly, undefined);

    // Scenario 27 & 28: Check effectiveRights over HTTP and MCP for every participant role!
    const bobGetHttp = await ok<{ followerRightsPolicy: string; effectiveRights: Record<string, unknown> }>(
      "meet.present.get", { call: callId }, bob,
    );
    assert.equal(bobGetHttp.followerRightsPolicy, "own");
    assert.deepEqual(bobGetHttp.effectiveRights, {
      access: "own", role: "editor", canEdit: true, canComment: true,
      canCopy: true, canPrint: true, canDownload: true, canViewHistory: true,
    });

    const carolGetMcp = await mcpCall<{ followerRightsPolicy: string; effectiveRights: Record<string, unknown> }>(
      "meet_present_get", { call: callId }, carol,
    );
    assert.equal(carolGetMcp.followerRightsPolicy, "own");
    assert.deepEqual(carolGetMcp.effectiveRights, {
      access: "own", role: "commenter", canEdit: false, canComment: true,
      canCopy: false, canPrint: false, canDownload: false, canViewHistory: false,
    });

    const daveGetHttp = await ok<{ effectiveRights: Record<string, unknown> }>(
      "meet.present.get", { call: callId }, dave,
    );
    assert.deepEqual(daveGetHttp.effectiveRights, {
      access: "own", role: "viewer", canEdit: false, canComment: false,
      canCopy: false, canPrint: false, canDownload: false, canViewHistory: false,
    });

    const gusGetMcp = await mcpCall<{ effectiveRights: Record<string, unknown> }>(
      "meet_present_get", { call: callId }, gus,
    );
    assert.deepEqual(gusGetMcp.effectiveRights, {
      access: "temporary", role: "viewer", canEdit: false, canComment: false,
      canCopy: false, canPrint: false, canDownload: false, canViewHistory: false,
      viewOnlyReason: "temporary",
    });

    // Check Univer /universer-api/authz enforces exact Drive rights for Dave (copy disabled) and Gus (temporary).
    const daveAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
      requests: [{ unitID: sheetId, objectID: sheetId, objectType: 1, actions: [UnitAction.View, UnitAction.Edit, UnitAction.Comment, UnitAction.Copy, UnitAction.Print, UnitAction.Export] }],
    }, dave);
    assert.equal(daveAuthz.status, 200);
    assert.deepEqual(daveAuthz.body.objectActions[0].actions, [
      { action: UnitAction.View, allowed: true },
      { action: UnitAction.Edit, allowed: false },
      { action: UnitAction.Comment, allowed: false },
      { action: UnitAction.Copy, allowed: false },
      { action: UnitAction.Print, allowed: false },
      { action: UnitAction.Export, allowed: false },
    ]);

    const gusAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
      requests: [{ unitID: sheetId, objectID: sheetId, objectType: 1, actions: [UnitAction.View, UnitAction.Edit, UnitAction.Comment, UnitAction.Copy, UnitAction.Print, UnitAction.Export, UnitAction.ViewHistory] }],
    }, gus);
    assert.equal(gusAuthz.status, 200);
    assert.deepEqual(gusAuthz.body.objectActions[0].actions, [
      { action: UnitAction.View, allowed: true },
      { action: UnitAction.Edit, allowed: false },
      { action: UnitAction.Comment, allowed: false },
      { action: UnitAction.Copy, allowed: false },
      { action: UnitAction.Print, allowed: false },
      { action: UnitAction.Export, allowed: false },
      { action: UnitAction.ViewHistory, allowed: false },
    ]);

    // Start real HTTP/WS listener to test comments, history notes, and WebSocket eviction behavior!
    const baseUrl = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
    const wsBase = baseUrl.replace(/^http/, "ws");

    // Scenario 28: Commenter Carol CAN add a comment; temporary viewer Gus CANNOT add or list comments or view history!
    const carolCommentRes = await fetch(`${baseUrl}/universer-api/comment/unit/${encodeURIComponent(sheetId)}/add`, {
      method: "POST",
      headers: { "content-type": "application/json", ...carol },
      body: JSON.stringify({ unitId: sheetId, memberId: "carol-tab", mention: [], content: JSON.stringify({ dataStream: "Looks accurate for Q3" }) }),
    });
    assert.equal(carolCommentRes.status, 200, await carolCommentRes.text());

    const gusAddComment = await fetch(`${baseUrl}/universer-api/comment/unit/${encodeURIComponent(sheetId)}/add`, {
      method: "POST",
      headers: { "content-type": "application/json", ...gus },
      body: JSON.stringify({ unitId: sheetId, memberId: "gus-tab", mention: [], content: JSON.stringify({ dataStream: "Should be refused" }) }),
    });
    assert.equal(gusAddComment.status, 403, await gusAddComment.text());

    const gusHistory = await fetch(`${baseUrl}/universer-api/history/${encodeURIComponent(sheetId)}/list?length=20`, { headers: { ...gus } });
    assert.equal(gusHistory.status, 403, await gusHistory.text());

    // Temporary viewer Gus CANNOT mutate the sheet.
    const gusWrite = await app.capability("office.sheet.write", { id: sheetId, cell: "B2", rows: [[999]] }, gus);
    assert.ok(gusWrite.status === 403 || gusWrite.status === 404, `Gus write must be refused (got ${gusWrite.status})`);

    // Commenter Carol CANNOT mutate cell content.
    const carolWrite = await app.capability("office.sheet.write", { id: sheetId, cell: "B2", rows: [[888]] }, carol);
    assert.equal(carolWrite.status, 403, JSON.stringify(carolWrite.body));

    // Scenario 27: Editor Bob edits the presented sheet while in "Q3 Planning Review" -> Office history records "Edited during Q3 Planning Review"!
    await ok("office.sheet.write", { id: sheetId, cell: "B2", rows: [[125]] }, bob);

    let historyNotes: Array<string | undefined> = [];
    const historyDeadline = Date.now() + 8_000;
    while (Date.now() < historyDeadline) {
      const hRes = await fetch(`${baseUrl}/universer-api/history/${encodeURIComponent(sheetId)}/list?length=20`, { headers: { ...ada } });
      const hText = await hRes.text();
      assert.equal(hRes.status, 200, hText);
      const body = JSON.parse(hText) as { entities?: { datas?: Record<string, { additionalFields?: string }> } };
      historyNotes = Object.values(body.entities?.datas ?? {}).map((entry) => entry.additionalFields);
      if (historyNotes.includes("Edited during Q3 Planning Review")) break;
      await wait(50);
    }
    assert.ok(
      historyNotes.includes("Edited during Q3 Planning Review"),
      `Expected history additionalFields to include "Edited during Q3 Planning Review", got: ${JSON.stringify(historyNotes)}`,
    );

    // Open real collaboration WebSockets for BOTH Bob (own access) and Gus (temporary viewer).
    const openCollabWs = async (who: Headers) => {
      const ticketRes = await fetch(`${baseUrl}/universer-api/user/session-ticket?unitID=${encodeURIComponent(sheetId)}`, { headers: { ...who } });
      assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
      const tb = await ticketRes.json() as { ticket?: string; sessionTicket?: string; data?: { ticket?: string } };
      const ticket = tb.ticket ?? tb.sessionTicket ?? tb.data?.ticket;
      assert.ok(ticket);
      const ws = new WebSocket(`${wsBase}/universer-api/comb/connect?unitID=${encodeURIComponent(sheetId)}&sessionTicket=${encodeURIComponent(ticket)}`, { headers: who } as never);
      const msgs: Array<Record<string, unknown>> = [];
      let closed = false;
      ws.addEventListener("message", (ev) => { msgs.push(JSON.parse(String(ev.data)) as Record<string, unknown>); });
      ws.addEventListener("close", () => { closed = true; });
      await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("WS open failed")); });
      t.after(() => { if (!closed) ws.close(); });
      const waitFor = async (what: string, pred: () => boolean) => {
        const end = Date.now() + 5_000;
        while (!pred()) {
          if (Date.now() > end) assert.fail(`${what} timed out: ${JSON.stringify(msgs)}`);
          await wait(25);
        }
      };
      ws.send(JSON.stringify({ cmd: 1, routeKey: "" }));
      await waitFor("HELLO", () => msgs.some((m) => m.cmd === 1));
      ws.send(JSON.stringify({ cmd: 2, routeKey: sheetId, joinReq: { rooms: [{ roomID: sheetId, args: "" }] } }));
      await waitFor("JOIN", () => msgs.some((m) => m.cmd === 2));
      assert.equal(msgs.find((m) => m.cmd === 2)?.code, 1, JSON.stringify(msgs));
      return { ws, msgs, isClosed: () => closed, waitFor };
    };

    const bobWs = await openCollabWs(bob);
    const gusWs = await openCollabWs(gus);

    // Scenario 29: Revoking Bob's edit access (downgrade editor -> viewer) refuses Bob's next mutation immediately (<5s)
    // while allowing Bob to keep following as viewer!
    const revokeStart = Date.now();
    await ok("drive.access.grant", { id: sheetId, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    const bobRefusedWrite = await app.capability("office.sheet.write", { id: sheetId, cell: "B2", rows: [[150]] }, bob);
    const revokeElapsedMs = Date.now() - revokeStart;
    assert.equal(bobRefusedWrite.status, 403, JSON.stringify(bobRefusedWrite.body));
    assert.ok(revokeElapsedMs < 5_000, `Revocation took ${revokeElapsedMs}ms (limit 5000ms)`);
    assert.equal(bobWs.isClosed(), false, "Downgraded follower with viewer access stays connected");
    const bobNowViewer = await ok<{ effectiveRights: { access: string; role: string; canEdit: boolean } }>("meet.present.get", { call: callId }, bob);
    assert.equal(bobNowViewer.effectiveRights.access, "own");
    assert.equal(bobNowViewer.effectiveRights.role, "viewer");
    assert.equal(bobNowViewer.effectiveRights.canEdit, false);

    // Restore Bob as editor before testing stop eviction and view-only modes.
    await ok("drive.access.grant", { id: sheetId, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);

    // Scenario 27 eviction check: Stopping presentation evicts temporary viewer Gus immediately,
    // while own-access follower Bob remains connected undisturbed!
    await ok("meet.present.stop", { call: callId }, ada);
    await gusWs.waitFor("Gus evicted on stop", () => gusWs.isClosed());
    assert.equal(gusWs.isClosed(), true, "Temporary viewer Gus must be evicted immediately on stop");
    await wait(150);
    assert.equal(bobWs.isClosed(), false, "Own-access follower Bob must NOT be evicted when presentation stops");
    assert.equal((await app.call("GET", `/workspace-api/files/${sheetId}`, undefined, bob)).status, 200);
    assert.equal((await app.call("GET", `/workspace-api/files/${sheetId}`, undefined, gus)).status, 404);

    // Scenario 31: Presenter-chosen `viewOnly: true` over MCP restricts own-access followers with reason "presenter".
    const startedPresenterRo = await mcpCall<{ presentation: { viewOnly?: boolean } }>(
      "meet_present_start",
      { call: callId, file: sheetId, viewOnly: true },
      ada,
    );
    assert.equal(startedPresenterRo.presentation.viewOnly, true);
    const bobPresenterRo = await mcpCall<{ effectiveRights: Record<string, unknown>; followerRightsPolicy: string }>(
      "meet_present_get", { call: callId }, bob,
    );
    assert.equal(bobPresenterRo.followerRightsPolicy, "own");
    assert.equal(bobPresenterRo.effectiveRights.access, "own");
    assert.equal(bobPresenterRo.effectiveRights.role, "editor");
    assert.equal(bobPresenterRo.effectiveRights.canEdit, false);
    assert.equal(bobPresenterRo.effectiveRights.canComment, false);
    assert.equal(bobPresenterRo.effectiveRights.canCopy, true);
    assert.equal(bobPresenterRo.effectiveRights.viewOnlyReason, "presenter");
    // Presenter retains own edit rights.
    const adaPresenterSelf = await ok<{ effectiveRights: Record<string, unknown> }>("meet.present.get", { call: callId }, ada);
    assert.equal(adaPresenterSelf.effectiveRights.canEdit, true);
    assert.equal(adaPresenterSelf.effectiveRights.viewOnlyReason, undefined);

    // Scenario 30: Organization policy `meet.present.followerRights = "view_only"` emits `meet.policy.changed`,
    // is audited, and restricts followers with reason "organization".
    const policyChange = await ok(
      "admin.setting.change",
      { key: "meet.present.followerRights", value: "view_only", expectedVersion: 0 },
      ada,
    );
    assert.ok(policyChange);
    const policyDeadline = Date.now() + 5_000;
    while (policyEvents.length === 0 && Date.now() < policyDeadline) await wait(25);
    assert.ok(
      policyEvents.some((ev) => ev.data.scope === "organization" && Array.isArray(ev.data.settings) && ev.data.settings.includes("meet.present.followerRights")),
      `Expected meet.policy.changed event, got: ${JSON.stringify(policyEvents)}`,
    );
    const listedPolicyEvents = await ok<Array<{ type: string; data: { scope?: string; settings?: string[] } }>>(
      "admin.event.list",
      { type: "meet.policy.changed", limit: 10 },
      ada,
    );
    assert.ok(
      listedPolicyEvents.some((ev) => ev.data.scope === "organization" && ev.data.settings?.includes("meet.present.followerRights")),
      `Expected meet.policy.changed in admin.event.list, got: ${JSON.stringify(listedPolicyEvents)}`,
    );

    // Confirm audit_log recorded the admin.setting.change call!
    const auditEntries = await ok<Array<{ capability: string; outcome: string }>>(
      "admin.audit.list",
      { capability: "admin.setting.change" },
      ada,
    );
    assert.ok(auditEntries.length >= 1, "Policy change must be recorded in audit_log");

    // Start a presentation WITHOUT passing viewOnly: true -> org policy still forces viewOnly + reason "organization"!
    await ok("meet.present.stop", { call: callId }, ada);
    const startedUnderOrgRo = await ok<{ presentation: { viewOnly?: boolean } }>("meet.present.start", { call: callId, file: sheetId }, ada);
    assert.equal(startedUnderOrgRo.presentation.viewOnly, true);

    const bobOrgRoHttp = await ok<{ followerRightsPolicy: string; effectiveRights: Record<string, unknown> }>(
      "meet.present.get", { call: callId }, bob,
    );
    assert.equal(bobOrgRoHttp.followerRightsPolicy, "view_only");
    assert.equal(bobOrgRoHttp.effectiveRights.access, "own");
    assert.equal(bobOrgRoHttp.effectiveRights.canEdit, false);
    assert.equal(bobOrgRoHttp.effectiveRights.canComment, false);
    assert.equal(bobOrgRoHttp.effectiveRights.viewOnlyReason, "organization");

    const bobOrgRoMcp = await mcpCall<{ followerRightsPolicy: string; effectiveRights: Record<string, unknown> }>(
      "meet_present_get", { call: callId }, bob,
    );
    assert.equal(bobOrgRoMcp.followerRightsPolicy, "view_only");
    assert.equal(bobOrgRoMcp.effectiveRights.viewOnlyReason, "organization");

    await ok("meet.present.stop", { call: callId }, ada);
    bobWs.ws.close();
  });
}
