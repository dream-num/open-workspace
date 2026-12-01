import { expect, test, type Page } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { turnOnWithDefaults } from "./support/features";
import { startModelStub } from "./support/model-stub.mjs";

test("LAT-20: Bob gives his confirmed task to Juniper, opens the draft, requests changes and accepts the result", async ({ page, browser }, info) => {
  test.setTimeout(Math.max(info.timeout, 120_000));
  const server = await freshServer(CORE + ",files,drive,office,models,copilot,todos,calendar,automation,notifications", "embedded");
  const model = await startModelStub();
  const bob = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const api = (who: Page) => async (id: string, data: object) => {
    const result = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
    expect(result.ok(), id + " " + await result.text()).toBeTruthy();
    return result.json();
  };
  const admin = api(page), employee = api(bob);
  const answer = (text: string) => fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: [{ toolCalls: [{ name: "give_answer", arguments: { text } }] }, { text: "Done." }]
      .map(response => ({ ...response, promptIncludes: "Prepare a private editable draft for" })) }) });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    const connection = await admin("models.connection.create", { preset: "openai-compatible", name: "Test", address: model.url, key: model.key });
    await admin("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]])
      await admin("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(admin, ["copilot.assistant", "copilot.agentWork"]);
    const invitation = await admin("organization.invitation.create", { email: "bob@example.test", role: "member", link: true });
    await bob.goto(invitation.link);
    await bob.getByLabel("Your name").fill("Bob");
    const password = bob.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await bob.getByLabel("Create a password").fill("orchard river pebble silver");
    await bob.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
    await bob.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await (await bob.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id).toBe("default");
    const agent = await employee("copilot.agent.get", {});
    await employee("copilot.agent.update", { name: "Juniper", expectedVersion: agent.version });
    const task = await employee("todos.item.create", { title: "Prepare the weekly report", proposed: true });
    const path = server.origin + "/#/calendar/tasks/item/" + task.id;
    await bob.goto(path);
    const panel = bob.getByRole("dialog");
    await expect(panel.getByRole("button", { name: "Give to Juniper" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(bob.getByRole("status").filter({ hasText: "Task confirmed" })).toBeVisible();
    await bob.goto(path);
    await panel.getByLabel("Instructions for the draft (optional)").fill("Summarize renewals.");
    await answer("# Renewals\nThree customers renewed.");
    await panel.getByRole("button", { name: "Give to Juniper" }).click();
    await expect(panel.getByText("Draft ready for your review")).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByRole("button", { name: "Mark completed", exact: true })).toBeDisabled();
    const first = await employee("todos.item.get", { item: task.id });
    await panel.getByRole("link", { name: "Open editable draft" }).click();
    await expect(bob).toHaveURL(new RegExp("#/file/" + first.agentWork.file + "$"));
    expect(await employee("office.doc.read", { id: first.agentWork.file })).toContain("Three customers renewed");
    await bob.goto(path);
    await panel.getByLabel("What should change?").fill("Add the month.");
    await answer("# Renewals\nThree customers renewed in November.");
    await panel.getByRole("button", { name: "Request changes" }).click();
    await expect(panel.getByRole("link", { name: "Open editable draft" })).not.toHaveAttribute("href", "#/file/" + first.agentWork.file, { timeout: 30_000 });
    await expect(panel.getByText("Draft ready for your review")).toBeVisible();
    await info.attach("bob-reviews-junipers-revised-draft", { body: await panel.screenshot(), contentType: "image/png" });
    await panel.getByRole("button", { name: "Accept draft" }).click();
    await expect(panel.getByText("You accepted the draft")).toBeVisible();
    const accepted = await employee("todos.item.get", { item: task.id });
    expect(accepted.state).toBe("open");
    expect(accepted.agentWork.acceptedDigest).toMatch(/^[a-f0-9]{64}$/);
    await expect(panel.getByRole("textbox", { name: "Link to the report you accepted" })).toHaveValue(`${server.origin}/d/${accepted.agentWork.file}?review=${accepted.agentWork.acceptedDigest}`);
    await panel.getByRole("link", { name: "Request delivery of this version" }).click();
    await expect(bob).toHaveURL(server.origin + "/#/flows/report/" + accepted.agentWork.file + "/" + accepted.agentWork.acceptedDigest);
    await expect(bob.getByText("No active report delivery workflow has been shared with you.")).toBeVisible();
    await bob.goto(path);
    await panel.getByRole("button", { name: "Mark completed", exact: true }).click();
    await expect(bob.getByRole("status").filter({ hasText: "Task completed" })).toBeVisible();
    expect((await employee("todos.item.get", { item: task.id })).state).toBe("done");
  } finally { await bob.close(); await model.close(); await server.stop(); }
});
