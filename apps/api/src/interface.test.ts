import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

/*
 * Interface packs and personal appearance (U8/U9; AC2, AC3, AC4, AC8, AC9, AC14): an organization administrator
 * selects the installed layout pack and palette policy, members customize their own light/dark theme and unlocked
 * palette, another organization on the same installation stays independent, undeclared packs or below-organization
 * pack writes are refused, and every change produces an audit entry and an `admin.interface.changed` outbox event.
 * Runs over HTTP and MCP on both SQLite and PostgreSQL.
 */

interface InterfaceView {
  installed: { id: string; defaultPalette: string; palettes: { id: string }[] }[];
  effective: { pack: string; palette: string; paletteLocked: boolean };
  parts: Record<string, { value: unknown; source: string; own: unknown; version: number; locked?: string }>;
}

interface AppearanceView {
  pack: string;
  theme: "system" | "light" | "dark";
  palette: string;
  paletteLocked: boolean;
  palettes: { id: string }[];
  layout?: { pinnedApps?: string[]; hiddenApps?: string[] };
  layouts: Record<string, { pinnedApps?: string[]; hiddenApps?: string[] }>;
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: organization interface pack & personal appearance over HTTP and MCP (AC2, AC4, AC8, AC9, AC14)`, async (t) => {
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    if (postgres) t.after(() => postgres.stop());
    const { capability, mcp, person, organization, app, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization",
      WORKSPACE_DATABASE: engine,
      ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
    });
    await organization("harbor", "Harbor");
    const ada = await person("ada", "owner");
    const lee = await person("lee", "member");
    const noor = await person("noor", "admin", "harbor");
    const tool = async (name: string, args: object, headers: Record<string, string>) =>
      (await mcp("tools/call", { name, arguments: args }, headers)).body.result as { isError?: boolean; content: { text: string }[] };

    // Unauthenticated callers are rejected; signed-in members see the default pack and installed list.
    assert.equal((await capability("admin.interface.get", {}, {})).status, 401);
    const initial = (await capability("admin.interface.get", {}, lee)).body as InterfaceView;
    assert.equal(initial.effective.pack, "google");
    assert.ok(initial.installed.some((pack) => pack.id === "google"));
    assert.ok(initial.installed.some((pack) => pack.id === "slack"));

    // Members cannot change the organization's layout pack; workspace.interface.pack allows only deployment/organization scope (AC4).
    assert.equal((await capability("admin.interface.update", { pack: { value: "slack", expectedVersion: 0 } }, lee)).status, 403);
    const orgSettings = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; scopes: string[]; variable: string }[];
    const packDef = orgSettings.find((setting) => setting.key === "workspace.interface.pack");
    assert.ok(packDef, "workspace.interface.pack must be listed in organization settings");
    assert.deepEqual(packDef.scopes, ["installation", "organization"]);
    assert.equal((await capability("admin.setting.change", { key: "workspace.interface.pack", value: "nonexistent", expectedVersion: 0 }, ada)).status, 400);

    // Selecting an uninstalled pack is refused with a clear reason (AC3).
    const unknownPack = await capability("admin.interface.update", { pack: { value: "nonexistent", expectedVersion: 0 } }, ada);
    assert.equal(unknownPack.status, 400);
    assert.match(unknownPack.body.message, /not installed/i);

    // Organization administrator switches default org to Slack + emerald palette; Harbor org stays on Google (AC2).
    const switched = await capability("admin.interface.update", {
      expectedWorkspace: "default",
      pack: { value: "slack", expectedVersion: 0 },
      palette: { value: "emerald", expectedVersion: 0 },
    }, ada);
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    const viewA = switched.body as InterfaceView;
    assert.equal(viewA.effective.pack, "slack");
    assert.equal(viewA.effective.palette, "emerald");
    assert.equal(viewA.parts.pack.version, 1);

    const viewHarbor = (await capability("admin.interface.get", {}, noor)).body as InterfaceView;
    assert.equal(viewHarbor.effective.pack, "google");

    // Members customize personal light/dark theme and unlocked palette (AC8).
    const leeUpdated = await capability("admin.appearance.update", { theme: "dark", palette: "plum" }, lee);
    assert.equal(leeUpdated.status, 200, JSON.stringify(leeUpdated.body));
    assert.equal((leeUpdated.body as AppearanceView).theme, "dark");
    assert.equal((leeUpdated.body as AppearanceView).palette, "plum");
    assert.equal((leeUpdated.body as AppearanceView).paletteLocked, false);

    // Locking the palette enforces the org's choice while still letting members switch light/dark theme.
    const locked = await capability("admin.interface.update", {
      expectedWorkspace: "default",
      palette: { value: "slate", lock: "Corporate palette", expectedVersion: 1 },
    }, ada);
    assert.equal(locked.status, 200, JSON.stringify(locked.body));
    const leeAfterLock = (await capability("admin.appearance.get", {}, lee)).body as AppearanceView;
    assert.equal(leeAfterLock.palette, "slate");
    assert.equal(leeAfterLock.paletteLocked, true);
    assert.equal((await capability("admin.appearance.update", { palette: "blue" }, lee)).status, 403);
    const leeLight = await capability("admin.appearance.update", { theme: "light" }, lee);
    assert.equal(leeLight.status, 200);
    assert.equal((leeLight.body as AppearanceView).theme, "light");

    // Over MCP: members read interface & update personal appearance; administrators update interface once MCP administration is enabled.
    const reader = await app("Lee's assistant", lee, "read write");
    const readerInterface = JSON.parse((await tool("admin_interface_get", {}, reader.headers)).content[0].text) as InterfaceView;
    assert.equal(readerInterface.effective.pack, "slack");
    assert.equal(readerInterface.effective.palette, "slate");
    const readerAppearance = JSON.parse((await tool("admin_appearance_update", { theme: "dark" }, reader.headers)).content[0].text) as AppearanceView;
    assert.equal(readerAppearance.theme, "dark");

    // Per-pack personal layout persists in the database keyed by pack id (independent across packs, works over HTTP & MCP).
    const leeLayout = await capability("admin.appearance.update", {
      layout: { pack: "slack", pinnedApps: ["decisions", "approvals"], hiddenApps: ["contacts"] },
    }, lee);
    assert.equal(leeLayout.status, 200, JSON.stringify(leeLayout.body));
    assert.deepEqual((leeLayout.body as AppearanceView).layout, { pinnedApps: ["decisions", "approvals"], hiddenApps: ["contacts"] });
    const leeGoogleLayout = await capability("admin.appearance.update", {
      layout: { pack: "google", pinnedApps: ["sites"] },
    }, lee);
    assert.equal(leeGoogleLayout.status, 200, JSON.stringify(leeGoogleLayout.body));
    // Active pack is still Slack, so effective `layout` returns Slack's while `layouts` keeps both independently.
    assert.deepEqual((leeGoogleLayout.body as AppearanceView).layout, { pinnedApps: ["decisions", "approvals"], hiddenApps: ["contacts"] });
    assert.deepEqual((leeGoogleLayout.body as AppearanceView).layouts, {
      slack: { pinnedApps: ["decisions", "approvals"], hiddenApps: ["contacts"] },
      google: { pinnedApps: ["sites"] },
    });
    const resetOverMcp = JSON.parse((await tool("admin_appearance_update", { layout: null }, reader.headers)).content[0].text) as AppearanceView;
    assert.equal(resetOverMcp.layout, undefined);
    assert.deepEqual(resetOverMcp.layouts, { google: { pinnedApps: ["sites"] } });

    const administrator = await app("Ada's administration client", ada, "read write administer");
    assert.equal((await tool("admin_interface_update", { palette: { value: "blue", lock: null, expectedVersion: 2 } }, administrator.headers)).isError, true);
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await tool("admin_interface_update", { palette: { value: "blue", lock: null, expectedVersion: 2 } }, reader.headers)).isError, true);

    const overMcp = await tool("admin_interface_update", {
      expectedWorkspace: "default",
      palette: { value: "blue", lock: null, expectedVersion: 2 },
    }, administrator.headers);
    assert.equal(overMcp.isError ?? false, false, overMcp.content[0].text);
    assert.equal((JSON.parse(overMcp.content[0].text) as InterfaceView).effective.palette, "blue");
    assert.equal(Boolean((JSON.parse(overMcp.content[0].text) as InterfaceView).effective.paletteLocked), false);

    // Outbox events and audit trail record every organization change, isolated per organization (AC9).
    const events = (await database.work.outbox.list({ workspace: "default", type: "admin.interface.changed", limit: 20 })).reverse();
    assert.deepEqual(events.map((event) => [event.actorid, (event.data as { pack: string; palette: string }).pack, (event.data as { palette: string }).palette]), [
      ["ada", "slack", "emerald"],
      ["ada", "slack", "slate"],
      ["ada", "slack", "blue"],
    ]);
    assert.deepEqual(await database.work.outbox.list({ workspace: "harbor", type: "admin.interface.changed", limit: 20 }), []);
    const audit = await database.work.audit.list({ workspace: "default", capability: "admin.interface.update", limit: 20 });
    assert.ok(audit.some((entry) => entry.actor.id === "ada" && entry.outcome === "done"));
    assert.ok(audit.some((entry) => entry.actor.id === "lee" && entry.outcome === "forbidden"));
    assert.ok(audit.some((entry) => entry.outcome === "invalid_input"));

    // Organization settings appear in admin.setting.list under organization scope (theme is personal-only).
    const listedOrg = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; variable: string }[];
    assert.deepEqual(
      listedOrg.filter((setting) => setting.key.startsWith("workspace.interface.")).map((setting) => setting.variable).sort(),
      ["WORKSPACE_INTERFACE_PACK", "WORKSPACE_INTERFACE_PALETTE"],
    );
  });
}
