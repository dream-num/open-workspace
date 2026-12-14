import { expect, test, type Page } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { firstDayInbox } from "./support/first-day-inbox.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { turnOnWithDefaults } from "./support/features";
import { startModelStub } from "./support/model-stub.mjs";
import { weeklyReportActions } from "./support/weekly-report-actions.ts";

for (const database of ["sqlite", "postgres"]) test(database + ": a spoken commitment becomes an employee-reviewed report delivered once to the approved recipient", async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const mail = await firstDayInbox();
  const site = await freshServer(CORE + ",files,drive,office,automation,mail,notifications,knowledge,models,copilot,todos,calendar,rtc,meet,recording,transcription,minutes", "embedded",
    { WORKSPACE_DATABASE: database }).catch(async error => { await mail.stop(); throw error; });
  const model = await startModelStub();
  const db = await openWorkspaceDatabase(site.databaseUrl ? "postgres" : "sqlite", { directory: site.data, url: site.databaseUrl });
  const bob = await browser.newPage();
  const session = async (who: Page) => (await (await who.request.get(site.origin + "/workspace-api/session")).json()).principal;
  async function call(who: Page, id: string, data: object = {}) {
    const res = await who.request.post(site.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: site.origin } });
    expect(res.ok(), id + ": " + await res.text()).toBe(true);
    return res.json();
  }
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await session(page))?.user?.name).toBe("Ada Lovelace");
    const { link } = await call(page, "organization.invitation.create", { email: "bob@example.test", role: "member", link: true });
    await bob.goto(link);
    await bob.getByLabel("Your name").fill("Bob");
    const password = bob.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await bob.getByLabel("Create a password").fill("bronze birch violet river");
    await bob.getByLabel("Confirm", { exact: true }).fill("bronze birch violet river");
    await bob.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await session(bob))?.workspace?.id).toBe("default");
    const user = (await session(bob)).user.id;
    const { account } = await call(page, "identity.serviceaccount.create", { name: "Operations", responsible: user, purpose: "Send approved reports" });
    const face = { shape: "sprout", color: "#1fbf68", eyes: "#202124" };
    await call(page, "identity.serviceaccount.update", { id: account.id, expectedVersion: account.version, agentProfile: { face, persona: "precise" } });
    const sender = "alice@openworkspace.test", recipient = "bob@openworkspace.test", subject = "Weekly report for review";
    for (const [key, value] of [["mode", "test"], ["url", mail.url], ["secret", mail.secret]]) {
      await call(page, "admin.setting.change", { key: "mail.native." + key, value, expectedVersion: 0 });
    }
    await call(page, "mail.admin.binding.set", { user, address: recipient, bound: true });
    await call(page, "mail.admin.binding.set", { serviceAccount: account.id, address: sender, bound: true });
    const admin = (id: string, input: object) => call(page, id, input);
    await configureMinutes(async (id, input) => ({ status: 200, body: await admin(id, input) }), model);
    const defaults = await admin("models.feature.list", {});
    const connection = defaults.defaults.find((entry: { kind: string }) => entry.kind === "chat").model.connection;
    await admin("models.default.set", { kind: "fast", model: { connection, model: "gpt-4.1-mini" } });
    await turnOnWithDefaults(admin, ["copilot.assistant", "copilot.agentWork"]);
    const secretary = await call(bob, "copilot.agent.get");
    await call(bob, "copilot.agent.update", { name: "Juniper", expectedVersion: secretary.version });
    const { templates } = await admin("automation.template.list", {});
    const followup = await admin("automation.flow.create", { definition: templates.find((template: { id: string }) => template.id === "meeting-action-tasks").definition });
    const followupVersion = { id: followup.id, revision: followup.draftRevision };
    await admin("automation.flow.verify", followupVersion);
    await admin("automation.flow.turnon", followupVersion);
    const organizer = (await session(page)).user.id;
    const { meeting } = await admin("meet.meeting.create", { title: "Weekly report", invitees: [user] });
    await page.goto(site.origin + "/" + meeting.link);
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByTestId("tile")).toBeVisible();
    const occurrence = await page.evaluate(() => {
      const endpoint = Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint."));
      if (!endpoint) throw new Error("The organizer has not joined this meeting.");
      return JSON.parse(endpoint[1]).call as string;
    });
    const { recording } = await weeklyReportActions(db, site.blobs, organizer, "default", model.port, [], { meeting: meeting.id, call: occurrence });
    const { transcript } = await admin("transcription.transcript.create", { recording });
    await expect.poll(async () => (await admin("transcription.transcript.get", { transcript })).state).toBe("ready");
    const spoken = await admin("transcription.transcript.get", { transcript });
    await admin("transcription.transcript.edit", { transcript, expectedRevision: spoken.revision, segmentId: "mic-1:0", confirmedUserId: user });
    const { summary } = await admin("minutes.summary.generate", { transcript });
    const pending = (who: Page) => call(who, "todos.item.list", { view: "pending" }).then(result => result.items);
    await expect.poll(async () => (await pending(bob)).length, { timeout: 30000 }).toBe(1);
    const [task] = await pending(bob);
    expect([task.owner.id, task.due.date]).toEqual([user, "2026-12-04"]);
    await expect.poll(async () => (await pending(page)).map((item: { title: string }) => item.title)).toEqual(["Prepare the staffing forecast"]);
    const notes = await admin("minutes.summary.get", { summary });
    const evidence = { summary, expectedRevision: notes.revision, user };
    await admin("minutes.summary.share", { ...evidence, shared: true });
    await bob.goto(site.origin + "/" + meeting.link);
    await bob.getByRole("button", { name: "Join now" }).click();
    await bob.getByRole("button", { name: "Private agent tools for Juniper" }).click();
    await bob.getByRole("button", { name: "Search privately with Juniper" }).click();
    const lookup = bob.getByRole("dialog", { name: "Search workspace content" });
    await expect(lookup.getByLabel("Search in")).toHaveValue("place");
    await lookup.getByRole("searchbox").fill("Friday");
    await lookup.getByRole("button", { name: "Search", exact: true }).click();
    await expect(lookup.getByText("Bob will deliver the weekly report by Friday.", { exact: true }).first()).toBeVisible();
    const source = { type: "transcription.transcript", query: "Friday", ranking: "keyword" };
    const citation = (await call(bob, "knowledge.search", source)).passages[0];
    const quotation = lookup.getByRole("listitem").filter({ hasText: "Bob will deliver the weekly report by Friday." });
    await expect(quotation.locator("a").first()).toHaveAttribute("href", citation.anchor.href);
    await info.attach("bob-private-meeting-sources", { body: await lookup.screenshot(), contentType: "image/png" });
    await lookup.getByLabel("Close", { exact: true }).click();
    await bob.goto(site.origin + "/#/calendar/tasks/item/" + task.id);
    const taskView = bob.getByRole("dialog", { name: "Task", exact: true });
    await taskView.getByRole("link", { name: "Open where it came from" }).click();
    await expect(bob.getByRole("listitem").filter({ hasText: "Bob will deliver the weekly report by Friday." })).toBeFocused();
    await bob.getByRole("link", { name: "Open task" }).first().click();
    await taskView.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(bob.getByRole("status").filter({ hasText: "Task confirmed" })).toBeVisible();
    await bob.goto(site.origin + "/#/calendar/tasks/item/" + task.id);
    const scripted = await bob.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1",
      responses: [{ toolCalls: [{ name: "give_answer", arguments: { text: "The checked number is 47." } }] }, { text: "Done." }]
        .map(response => ({ ...response, promptIncludes: "Prepare a private editable draft for" })) } });
    expect(scripted.ok()).toBe(true);
    await taskView.getByRole("button", { name: "Give to Juniper" }).click();
    await expect(taskView.getByText("Draft ready for your review")).toBeVisible({ timeout: 30000 });
    await taskView.getByRole("button", { name: "Accept draft" }).click();
    await expect(taskView.getByText("You accepted the draft")).toBeVisible();
    const accepted = (await call(bob, "todos.item.get", { item: task.id })).agentWork;
    const report = { id: accepted.file };
    expect(accepted.acceptedDigest).toMatch(/^[a-f0-9]{64}$/);
    await admin("minutes.summary.share", { ...evidence, shared: false });
    expect((await call(bob, "knowledge.search", source)).passages).toEqual([]);
    const revoked = await bob.request.post(site.origin + "/workspace-api/capabilities/knowledge.passage.get", { headers: { origin: site.origin }, data: { id: citation.id } });
    expect(revoked.status()).toBe(404);
    const title = "Review delivery of a meeting report";
    await page.goto(site.origin + "/#/flows");
    await page.getByRole("button", { name: "Use template " + title }).click();
    await expect(page).toHaveURL(/#\/flows\/f\//);
    const id = page.url().split("/").at(-1)!;
    const toggle = page.getByRole("switch").first();
    await expect(toggle).toBeEnabled();
    await toggle.click();
    const activation = page.getByRole("dialog");
    await activation.getByRole("combobox").first().selectOption(account.id);
    await activation.getByRole("combobox").last().fill("Bob");
    await activation.getByRole("option", { name: /Bob/ }).click();
    await activation.getByRole("button", { name: /Turn on|Enable/ }).click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await call(page, "drive.access.grant", { id, subject: { kind: "user", id: user }, role: "viewer" });

    await bob.goto(site.origin + "/#/flows/mine");
    await expect(bob.getByRole("button", { name: "Run " + title, exact: true })).toHaveCount(0);
    await bob.getByRole("button", { name: "Share a report with Operations" }).click();
    const share = bob.getByRole("dialog");
    await share.getByLabel("Report to share").selectOption(report.id);
    await expect(share.getByText("The checked number is 47.", { exact: true })).toBeVisible();
    await share.getByRole("button", { name: "Confirm this version and give viewer access" }).click();
    await expect(share.getByRole("status")).toHaveText("Operations can now read the selected report.");
    const reviewedLink = await share.getByLabel("Reviewed version link for the sender").inputValue();
    expect(new URL(reviewedLink).searchParams.get("review")).toBe(accepted.acceptedDigest);
    await bob.goto(site.origin + "/#/flows/report/" + report.id + "/" + new URL(reviewedLink).searchParams.get("review"));
    await expect(share.getByLabel("Report to share")).toBeDisabled();
    await expect(share.getByText("The checked number is 47.", { exact: true })).toBeVisible();
    await share.getByRole("button", { name: "Confirm this version and give viewer access" }).click();
    await expect(share.getByLabel("From", { exact: true })).toHaveValue(sender);
    await expect(share.getByText("Bob will review the recipient and message before sending.")).toBeVisible();
    await share.getByLabel("To", { exact: true }).fill(recipient);
    await share.getByLabel("Subject", { exact: true }).fill(subject);
    await expect(share.locator("[data-shape]")).toHaveAttribute("data-shape", face.shape);
    await info.attach("employee-requests-report-delivery", { body: await share.screenshot(), contentType: "image/png" });
    await share.getByRole("button", { name: "Request delivery" }).click();
    await expect(bob).toHaveURL(/#\/flows\/r\//);
    await page.goto(site.origin + "/#/flows/activity");
    const activity = page.getByRole("row").filter({ hasText: title });
    await expect(activity).toContainText(/waiting/i, { timeout: 15000 });
    const approval = async () => (await call(bob, "workspace.request.list", { role: "decider" })).find((entry: { capability: string; state: string }) => entry.capability === "mail.message.send" && entry.state === "waiting");
    await expect.poll(approval).toBeTruthy();
    const reviewUrl = site.origin + (await approval()).link;
    // Old app confirmations could retain the confirmed recipients without the draft. The API test uses a stored legacy row.
    const requestDetail = "**/workspace-api/capabilities/workspace.request.get";
    await bob.route(requestDetail, async route => {
      const response = await route.fetch();
      const request = await response.json();
      await route.fulfill({ response, json: { ...request, input: undefined, deciders: [{ kind: "person", id: user }] } });
    });
    await bob.goto(reviewUrl);
    await expect(bob.getByRole("alert")).toContainText("The full email is unavailable");
    await expect(bob.getByRole("button", { name: "Approve sending to " + recipient, exact: true })).toBeDisabled();
    await expect(bob.getByRole("button", { name: "Decline", exact: true })).toBeEnabled();
    await bob.unroute(requestDetail);
    await bob.reload();
    await expect(bob.getByText(recipient, { exact: true })).toBeVisible();
    await expect(bob.getByText(sender, { exact: true })).toBeVisible();
    await expect(bob.getByRole("heading", { name: subject, exact: true })).toBeVisible();
    const reviewerFace = bob.getByRole("img", { name: "Operations" });
    await expect(reviewerFace).toHaveAttribute("data-shape", face.shape);
    await expect(reviewerFace).toHaveAttribute("data-state", "waiting");
    await expect(bob.getByText("The checked number is 47.", { exact: true })).toBeVisible();
    await info.attach("report-delivery-review", { body: await bob.screenshot({ fullPage: true }), contentType: "image/png" });
    await bob.getByRole("button", { name: "Approve sending to " + recipient, exact: true }).click();
    const delivered = async () => (await call(bob, "mail.message.search", { mailbox: recipient, folder: "inbox", subject })).messages;
    await expect.poll(async () => (await delivered()).length).toBe(1);
    const thread = await call(bob, "mail.thread.get", { mailbox: recipient, message: (await delivered())[0].id });
    expect(thread.messages[0].text.trim()).toBe("The checked number is 47.");
    await expect(activity).toContainText(/completed|done/i, { timeout: 15000 });
    await call(bob, "automation.flow.run", { id, mode: "live", input: { report: reviewedLink, sender, recipient, subject } });
    await expect.poll(approval).toBeTruthy();
    await bob.goto(site.origin + (await approval()).link);
    await expect(bob.getByText(subject, { exact: true })).toBeVisible();
    await page.bringToFront();
    const current = await call(page, "automation.flow.get", { id });
    await call(page, "automation.flow.taskowner.set", { id, serviceAccount: account.id, taskOwner: (await session(page)).user.id, expectedVersion: current.service.taskOwnerVersion });
    await bob.bringToFront();
    await expect(bob.getByRole("alert")).toBeVisible({ timeout: 12000 });
    await expect(bob.getByText("The checked number is 47.", { exact: true })).toHaveCount(0);
    await expect(bob.getByRole("button", { name: "Approve sending to " + recipient, exact: true })).toHaveCount(0);

    // A request with copies keeps the approved audience readable without turning the primary button into an address list.
    const copy = "editor@openworkspace.test", blind = "archive@openworkspace.test";
    const envelope = { mailbox: sender, to: [recipient], cc: [copy], bcc: [blind], subject: "Report with copies", text: "Ready for review." };
    const copies = await call(page, "automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "report-copies", version: "1.0.0" },
      do: [{ send: { call: "mail.message.send:1@default", with: envelope } }],
    } });
    await call(page, "automation.flow.turnon", { id: copies.id, revision: copies.draftRevision, serviceAccount: account.id, taskOwner: user });
    await call(page, "automation.flow.run", { id: copies.id, mode: "live" });
    await expect.poll(approval).toBeTruthy();
    await bob.goto(site.origin + (await approval()).link);
    for (const [label, address] of [["To", recipient], ["Cc", copy], ["Bcc", blind]]) {
      await expect(bob.locator("dl > div").filter({ has: bob.getByText(label, { exact: true }) }).getByText(address, { exact: true })).toBeVisible();
    }
    await expect(bob.getByRole("button", { name: "Approve sending to 3 recipients" })).toBeEnabled();
    await bob.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(bob.getByRole("status")).toHaveText("Declined.");
    expect(await delivered()).toHaveLength(1);
  } finally { await bob.close(); await db.close(); await model.close(); await site.stop(); await mail.stop(); }
});
