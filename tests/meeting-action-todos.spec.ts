import { expect, test, type Page } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";
import { weeklyReportActions } from "./support/weekly-report-actions.ts";

test("LAT-01: Bob receives the weekly report once, opens the spoken commitment and finishes the same task in Calendar", async ({ page, browser }, info) => {
  test.setTimeout(Math.max(info.timeout, 90000));
  const server = await freshServer(CORE + ",files,drive,office,rtc,meet,recording,transcription,minutes,models,todos,calendar,automation,notifications", "embedded");
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  const bob = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const session = async (who: Page) => (await (await who.request.get(server.origin + "/workspace-api/session")).json()).principal;
  const call = async (id: string, data: object) => {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
    expect(response.ok(), id + ": " + await response.text()).toBeTruthy();
    return { status: response.status(), body: await response.json() };
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30000 });
    await expect.poll(async () => (await session(page))?.user?.name).toBe("Ada Lovelace");
    const organizer = (await session(page)).user.id;
    const invite = await call("organization.invitation.create", { email: "bob@example.test", role: "member", link: true });
    await bob.goto(invite.body.link);
    await bob.getByLabel("Your name").fill("Bob");
    const password = bob.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await bob.getByLabel("Create a password").fill("orchard river pebble silver");
    await bob.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
    await bob.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await session(bob))?.workspace?.id).toBe("default");
    const employee = (await session(bob)).user.id;
    await configureMinutes(call, stub);
    const { templates } = (await call("automation.template.list", {})).body;
    const { definition } = templates.find((entry: { id: string }) => entry.id === "meeting-action-tasks");
    const flow = (await call("automation.flow.create", { definition })).body;
    const revision = { id: flow.id, revision: flow.draftRevision };
    await call("automation.flow.verify", revision);
    await call("automation.flow.turnon", revision);
    const { recording } = await weeklyReportActions(db, server.blobs, organizer, "default", stub.port);
    const { transcript } = (await call("transcription.transcript.create", { recording })).body;
    await expect.poll(async () => (await call("transcription.transcript.get", { transcript })).body.state).toBe("ready");
    await bob.goto(server.origin + "/#/calendar/tasks");
    const { summary } = (await call("minutes.summary.generate", { transcript })).body;
    const pending = bob.getByRole("region", { name: "1 task to confirm" });
    await expect(pending.getByRole("button", { name: "Deliver the weekly report" })).toBeVisible({ timeout: 30000 });
    await info.attach("bob-pending-report", { body: await pending.screenshot(), contentType: "image/png" });
    await call("minutes.summary.generate", { transcript });
    for (const [type, resource] of [["drive.file", recording], ["transcription.transcript", transcript], ["minutes.summary", summary]]) {
      await db.access.putGrant("default", { type, resource, subject: { kind: "user", id: employee }, role: "viewer", grantedBy: organizer, grantedAt: Date.now() });
    }
    await pending.getByRole("button", { name: "Deliver the weekly report" }).click();
    const panel = bob.getByRole("dialog", { name: "Task", exact: true });
    await panel.getByRole("link", { name: "Open where it came from" }).click();
    const minutes = bob.getByRole("region", { name: "Meeting minutes" });
    const original = minutes.getByRole("listitem").filter({ hasText: "Bob will deliver the weekly report by Friday." });
    await expect(original).toBeFocused();
    await original.getByRole("button", { name: "0:01", exact: true }).click();
    await expect(bob.getByLabel("Play the recording")).toHaveAttribute("src", /microphone\.ogg$/);
    await info.attach("cited-meeting-action", { body: await original.screenshot(), contentType: "image/png" });
    await original.getByRole("link", { name: "Open task" }).click();
    await panel.getByRole("textbox", { name: "Tasks", exact: true }).fill("Prepare weekly report");
    await panel.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(bob.getByRole("status").filter({ hasText: "Task confirmed" })).toBeVisible();
    await bob.goto(server.origin + "/#/calendar/week/2026-12-03");
    const due = bob.getByRole("button", { name: /^Due: Prepare weekly report,/ });
    await expect(due).toBeVisible();
    await due.click();
    await panel.getByLabel("Planned date").fill("2026-12-03");
    await panel.getByLabel("Planned start").fill("14:00");
    await panel.getByLabel("Planned end").fill("15:00");
    await panel.getByRole("button", { name: "Save", exact: true }).click();
    await expect(due).toBeVisible();
    await expect(bob.getByRole("button", { name: /^Prepare weekly report, planned / })).toBeVisible();
    await bob.getByRole("button", { name: "Mark completed: Prepare weekly report", exact: true }).click();
    await expect(bob.getByRole("status").filter({ hasText: "Task completed" })).toBeVisible();
    await bob.getByRole("group", { name: "Calendar or Tasks" }).getByRole("link", { name: "Tasks" }).click();
    await bob.getByRole("complementary", { name: "Tasks" }).getByRole("button", { name: "Completed", exact: true }).click();
    await expect(bob.getByRole("region", { name: "Completed" }).getByRole("button", { name: "Prepare weekly report", exact: true })).toBeVisible();
  } catch (error) {
    await bob.locator("body").ariaSnapshot({ timeout: 2000 }).then(body => info.attach("employee-page", { body, contentType: "text/plain" })).catch(() => {});
    throw error;
  } finally { await bob.close(); await db.close(); await stub.close(); await server.stop(); }
});
