import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * HP1: Configurable workspace start page (HOME-001 to HOME-004, acceptance scenarios 33–37).
 * Dual-database (SQLite + PostgreSQL) integration test over HTTP and MCP covering:
 * - Scenario 33: Default Drive landing and Company home preservation on upgrade when `sites.home.landing` is on.
 * - Scenario 34: Organization default + ordered per-group overrides, priority reordering, admin authorization,
 *   `admin.startpage.policy.changed` event emission, and audit logging.
 * - Scenario 35: Fallback to Drive with `reason: "fallback: ..."` when the target app is turned off for the caller's group.
 * - Scenario 36: Personal start page choice and clearing back to `"Use my organization's start page"` over HTTP and MCP.
 * - Scenario 37: Disabling `workspace.startPage.personal` ignores saved personal choices and refuses personal updates over HTTP and MCP.
 */

const ORIGIN = "http://sites.localhost:4998";
const needsPostgres = (engine: "sqlite" | "postgres") =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

async function startServer(context: Parameters<typeof accountsServer>[0], engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let made: Awaited<ReturnType<typeof accountsServer>>;
  try {
    made = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites,chat,mail,calendar,todos,rtc,meet",
      WORKSPACE_SITES_ORIGIN: ORIGIN,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await made.capability(id, input, who);
    assert.equal(answer.status, 200, `${id} failed (${answer.status}): ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };

  const mcpTool = async (id: string, input: object, who: Headers) => {
    const response = await made.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who);
    const result = response.body.result as { isError?: boolean; content: { text: string }[] } | undefined;
    if (!result) return { error: true, body: response.body };
    const text = result.content?.[0]?.text ?? "";
    return {
      error: Boolean(result.isError),
      body: result.isError ? text : JSON.parse(text),
    };
  };

  return { ...made, ok, mcpTool };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: HP1 scenarios 33–37 workspace start page over HTTP and MCP`,
    { skip: needsPostgres(engine) },
    async (context) => {
      const { capability, person, app, ok, mcpTool } = await startServer(context, engine);
      const admin = await person("hedy", "admin");
      const alice = await person("alice", "member");
      const bob = await person("bob", "member");
      const cara = await person("cara", "member");
      const dave = await person("dave", "member");

      // Create Sales, Support, and NoChat groups.
      const sales = (await ok<{ id: string }>("organization.group.save", { name: "Sales" }, admin)).id;
      const support = (await ok<{ id: string }>("organization.group.save", { name: "Support" }, admin)).id;
      const noChat = (await ok<{ id: string }>("organization.group.save", { name: "NoChat" }, admin)).id;

      await ok("organization.group.add", { id: sales, kind: "user", member: "bob" }, admin);
      await ok("organization.group.add", { id: sales, kind: "user", member: "dave" }, admin);
      await ok("organization.group.add", { id: support, kind: "user", member: "dave" }, admin);
      await ok("organization.group.add", { id: noChat, kind: "user", member: "cara" }, admin);

      // Issue delegated MCP token for Bob (ordinary read+write scopes; no admin MCP required for personal/read).
      const bobApp = await app("Bob Assistant", bob, "read write");

      // ---- Scenario 33: Default Drive & Company home preservation on upgrade ----
      const initialAlice = await ok<{
        startPage: string;
        address: string;
        reason: string;
        organizationDefault: string;
        personalAllowed: boolean;
        personalChoice: string | null;
        companyHomeAvailable: boolean;
        groupOverrides?: unknown[];
      }>("workspace.startpage.get", {}, alice);
      assert.equal(initialAlice.startPage, "drive");
      assert.equal(initialAlice.address, "#/");
      assert.equal(initialAlice.reason, "organization");
      assert.equal(initialAlice.organizationDefault, "");
      assert.equal(initialAlice.personalAllowed, true);
      assert.equal(initialAlice.personalChoice, null);
      assert.equal(initialAlice.companyHomeAvailable, false);
      assert.equal(initialAlice.groupOverrides, undefined, "non-admins should not receive org groupOverrides");

      // Designate and publish a Company home with all members in its audience (`sites.home.landing` defaults to true).
      const site = (await ok<{ id: string }>("sites.project.create", {
        name: "Acme Intranet",
        files: [{ path: "index.html", content: "<h1>Acme Intranet</h1>" }],
      }, admin)).id;
      await ok("sites.home.designate", { site, name: "Acme Home" }, admin);
      await ok("sites.home.audience.set", { subjects: [{ kind: "members" }] }, admin);
      await ok("sites.home.publishers.set", { subjects: [{ kind: "user", id: "hedy" }] }, admin);
      await ok("sites.release.publish", { site }, admin);

      // With no explicit `workspace.startPage`, Company home is preserved on upgrade.
      const upgradeAlice = await ok<{ startPage: string; address: string; reason: string; companyHomeAvailable: boolean }>(
        "workspace.startpage.get",
        {},
        alice,
      );
      assert.equal(upgradeAlice.startPage, "company");
      assert.equal(upgradeAlice.address, "#/company");
      assert.equal(upgradeAlice.reason, "organization");
      assert.equal(upgradeAlice.companyHomeAvailable, true);

      // Explicit org override to "drive" overrides Company home even when `sites.home.landing` is still on.
      await ok("workspace.startpage.set", { scope: "organization", target: "drive" }, admin);
      const explicitDrive = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, alice);
      assert.equal(explicitDrive.startPage, "drive");
      assert.equal(explicitDrive.address, "#/");
      assert.equal(explicitDrive.reason, "organization");

      // ---- Scenario 34: Org default + ordered per-group overrides + admin guard + audit + events ----
      const nonAdminOrg = await capability("workspace.startpage.set", { scope: "organization", target: "chat" }, alice);
      assert.equal(nonAdminOrg.status, 403);
      const nonAdminGroup = await capability("workspace.startpage.set", { scope: "group", groupId: sales, target: "mail" }, alice);
      assert.equal(nonAdminGroup.status, 403);

      const afterOrg = await ok<{ startPage: string; address: string; reason: string; organizationDefault: string }>(
        "workspace.startpage.set",
        { scope: "organization", target: "chat" },
        admin,
      );
      assert.equal(afterOrg.organizationDefault, "chat");
      assert.equal(afterOrg.startPage, "chat");
      assert.equal(afterOrg.address, "#/chat");

      await ok("workspace.startpage.set", { scope: "group", groupId: sales, target: "mail", order: 0 }, admin);
      await ok("workspace.startpage.set", { scope: "group", groupId: support, target: "calendar", order: 1 }, admin);

      const aliceOrg = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, alice);
      assert.equal(aliceOrg.startPage, "chat");
      assert.equal(aliceOrg.address, "#/chat");
      assert.equal(aliceOrg.reason, "organization");

      const bobSales = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, bob);
      assert.equal(bobSales.startPage, "mail");
      assert.equal(bobSales.address, "#/mail");
      assert.equal(bobSales.reason, "group Sales");

      // Dave is in both Sales (order 0) and Support (order 1): Sales wins first.
      const daveFirst = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, dave);
      assert.equal(daveFirst.startPage, "mail");
      assert.equal(daveFirst.reason, "group Sales");

      // Reorder Support ahead of Sales: Support now wins for Dave.
      const reordered = await ok<{ groupOverrides: { groupId: string; target: string; order: number }[] }>(
        "workspace.startpage.set",
        { scope: "organization", groupOrder: [support, sales] },
        admin,
      );
      assert.deepEqual(
        reordered.groupOverrides.map((entry) => [entry.groupId, entry.target, entry.order]),
        [[support, "calendar", 0], [sales, "mail", 1]],
      );
      const daveReordered = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, dave);
      assert.equal(daveReordered.startPage, "calendar");
      assert.equal(daveReordered.address, "#/calendar");
      assert.equal(daveReordered.reason, "group Support");

      // Verify policy change event and audit log entry.
      const eventsList = await ok<{ events?: { type: string }[] } | { type: string }[]>("admin.event.list", { limit: 50 }, admin);
      const eventRows = Array.isArray(eventsList) ? eventsList : (eventsList.events ?? []);
      assert.ok(
        eventRows.some((entry) => entry.type === "admin.startpage.policy.changed"),
        "expected admin.startpage.policy.changed event in admin.event.list",
      );
      const auditList = await ok<{ records?: { capability: string }[] } | { capability: string }[]>(
        "admin.audit.list",
        { capability: "workspace.startpage.set", limit: 20 },
        admin,
      );
      const auditRows = Array.isArray(auditList) ? auditList : (auditList.records ?? []);
      assert.ok(auditRows.length >= 3, "expected audited workspace.startpage.set records");

      // ---- Scenario 35: Disabled app fallback with reason ----
      // Turn off Chat for Cara's NoChat group while org default is Chat.
      await ok(
        "admin.setting.change",
        { key: "workspace.servicesOff", groupId: noChat, value: ["chat"], expectedVersion: 0 },
        admin,
      );
      const caraFallback = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, cara);
      assert.equal(caraFallback.startPage, "drive");
      assert.equal(caraFallback.address, "#/");
      assert.match(caraFallback.reason, /^fallback:.*chat/i);

      // Alice (not in NoChat) still lands on Chat.
      const aliceStillChat = await ok<{ startPage: string; address: string; reason: string }>("workspace.startpage.get", {}, alice);
      assert.equal(aliceStillChat.startPage, "chat");
      assert.equal(aliceStillChat.reason, "organization");

      // ---- Scenario 36: Personal choice over HTTP & MCP ----
      const bobPersonal = await ok<{ startPage: string; address: string; reason: string; personalChoice: string | null }>(
        "workspace.startpage.set",
        { scope: "personal", target: "calendar" },
        bob,
      );
      assert.equal(bobPersonal.startPage, "calendar");
      assert.equal(bobPersonal.address, "#/calendar");
      assert.equal(bobPersonal.reason, "personal");
      assert.equal(bobPersonal.personalChoice, "calendar");

      // Read over MCP as Bob's delegated app.
      const bobMcpRead = await mcpTool("workspace.startpage.get", {}, bobApp.headers);
      assert.equal(bobMcpRead.error, false, `MCP get failed: ${JSON.stringify(bobMcpRead.body)}`);
      assert.equal(bobMcpRead.body.startPage, "calendar");
      assert.equal(bobMcpRead.body.reason, "personal");

      // Clear personal choice over MCP ("Use my organization's start page") -> reverts to group Sales (mail).
      const bobMcpClear = await mcpTool("workspace.startpage.set", { scope: "personal", target: null }, bobApp.headers);
      assert.equal(bobMcpClear.error, false, `MCP clear failed: ${JSON.stringify(bobMcpClear.body)}`);
      assert.equal(bobMcpClear.body.personalChoice, null);
      assert.equal(bobMcpClear.body.startPage, "mail");
      assert.equal(bobMcpClear.body.reason, "group Sales");

      // ---- Scenario 37: Disabling `workspace.startPage.personal` ----
      await ok("workspace.startpage.set", { scope: "personal", target: "meet" }, bob);
      const bobMeet = await ok<{ startPage: string; reason: string }>("workspace.startpage.get", {}, bob);
      assert.equal(bobMeet.startPage, "meet");
      assert.equal(bobMeet.reason, "personal");

      await ok("workspace.startpage.set", { scope: "organization", personalAllowed: false }, admin);

      const bobAfterDisallow = await ok<{
        startPage: string;
        address: string;
        reason: string;
        personalAllowed: boolean;
      }>("workspace.startpage.get", {}, bob);
      assert.equal(bobAfterDisallow.personalAllowed, false);
      assert.equal(bobAfterDisallow.startPage, "mail");
      assert.equal(bobAfterDisallow.address, "#/mail");
      assert.equal(bobAfterDisallow.reason, "group Sales");

      // Personal updates are now refused over both HTTP and MCP.
      const bobHttpRefused = await capability("workspace.startpage.set", { scope: "personal", target: "calendar" }, bob);
      assert.equal(bobHttpRefused.status, 403);
      const bobMcpRefused = await mcpTool("workspace.startpage.set", { scope: "personal", target: "calendar" }, bobApp.headers);
      assert.equal(bobMcpRefused.error, true);
    },
  );
}
