import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * AX6 Admin & My agents UI (AGH-030 to AGH-034; HAT-16 to HAT-19):
 * - Admin › Apps › Workspace Agent › Meetings & Spaces tabs: 4-level narrowing policy rules with locks, per-place
 *   budgets, flood limits, and AI feature status.
 * - Admin › Apps › AI models › Policies: meetingHost and spaceAgent meter rows and per-place budget fields.
 * - My agents › Activity: space agent action attributed to place, appointer and delegation ID, with working Undo button.
 * - Admin › Apps › Workspace Agent › Activity & Reporting › Audit and investigation: new agent kind filters and undo trail.
 */

async function resetControls(hedy: Page) {
  const list = await call<{ key: string; own?: { version: number; lock?: string } }[]>(hedy, "admin.setting.list", { scope: "organization" });
  const keys = ["copilot.agentHostRemoveParticipant", "models.budget.meetingLimit", "chat.agents.perHour"];
  for (const key of keys) {
    const entry = list.find((item) => item.key === key);
    if (!entry?.own?.version) continue;
    await call(hedy, "admin.setting.change", {
      key,
      expectedVersion: entry.own.version,
      ...(entry.own.lock ? { lock: null } : {}),
    });
  }
}

let accounts: Page[];
let stub: Awaited<ReturnType<typeof startModelStub>>;
let connectionId: string | undefined;

test.beforeAll(async ({ browser }) => {
  stub = await startModelStub();
  accounts = await prepareAccounts(browser, "Ada Lovelace");
  const hedy = accounts[0];
  await resetControls(hedy);
  const created = await call<{ id: string }>(hedy, "models.connection.create", {
    preset: "openai-compatible", name: "AX6 Stand-in", address: stub.url, key: STUB_KEY,
  });
  connectionId = created.id;
  await call(hedy, "models.connection.test", { id: connectionId });
  const features = await call<{ features: { id: string; enabled: boolean; version: number; uses: { id: string; version?: number }[] }[] }>(hedy, "models.feature.list", {});
  const usesList = await call<{ uses: { id: string; version: number }[] }>(hedy, "models.use.list", {});
  for (const id of ["knowledge.answers", "copilot.assistant"]) {
    const found = features.features.find((feature) => feature.id === id);
    if (!found) continue;
    if (!found.enabled) {
      await call(hedy, "models.feature.enable", {
        feature: id,
        expectedVersion: found.version,
        uses: found.uses.map((u) => ({ use: u.id, model: { connection: connectionId!, model: "gpt-4.1-mini" } })),
      });
    } else {
      for (const u of found.uses) {
        const useEntry = usesList.uses.find((item) => item.id === u.id);
        if (useEntry) {
          await call(hedy, "models.use.update", {
            use: u.id,
            expectedVersion: useEntry.version,
            enabled: true,
            model: { connection: connectionId!, model: "gpt-4.1-mini" },
          });
        }
      }
    }
  }
});
test.afterAll(async () => {
  if (accounts?.[0]) {
    await resetControls(accounts[0]).catch(() => undefined);
    if (connectionId) await call(accounts[0], "models.connection.remove", { id: connectionId }).catch(() => undefined);
  }
  await closeAccounts(accounts);
  await stub?.close();
});

test("Admin configures Meetings & Spaces agent controls, budgets, Activity + Undo, and Audit filters (HAT-16 to HAT-19)", async () => {
  const [hedy, ada] = accounts;
  await hedy.setViewportSize({ width: 1440, height: 900 });

  // 1. Open Admin › Apps › Workspace Agent › Meetings
  await visit(hedy, "#/admin/p/copilot.agents/meetings");
  await expect(hedy.getByRole("heading", { name: "Workspace Agent", level: 1 })).toBeVisible();
  await expect(hedy.getByRole("tab", { name: "Meetings", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(hedy.getByRole("heading", { name: "Meeting hosting rules", level: 2 })).toBeVisible();

  // Tighten "Hosting agent: remove participant" to "never" and lock it with a reason.
  const removeRow = hedy.locator('tr[data-setting-key="copilot.agentHostRemoveParticipant"]');
  await expect(removeRow).toBeVisible();
  await removeRow.locator("select").selectOption("never");
  await expect(hedy.getByText("Saved. It applies from the next call.")).toBeVisible();
  await hedy.getByLabel("Lock reason (optional)").fill("Hosts remove participants in person.");
  await removeRow.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(removeRow.getByText(/Locked: Hosts remove participants in person\./)).toBeVisible();
  await expect(removeRow.getByRole("button", { name: "Unlock", exact: true })).toBeVisible();

  // Set per-meeting budget in Meetings tab.
  const meetingBudgetRow = hedy.locator('tr[data-setting-key="models.budget.meetingLimit"]');
  await expect(meetingBudgetRow).toBeVisible();
  await meetingBudgetRow.locator("input").fill("2.5");
  await meetingBudgetRow.getByRole("button", { name: "Save", exact: true }).click();
  await expect(hedy.getByText("Saved. It applies from the next call.")).toBeVisible();

  // 2. Switch to Spaces tab and configure space flood limit.
  await hedy.getByRole("tab", { name: "Spaces", exact: true }).click();
  await expect(hedy.getByRole("heading", { name: "Space managing rules", level: 2 })).toBeVisible();
  const perHourRow = hedy.locator('tr[data-setting-key="chat.agents.perHour"]');
  await expect(perHourRow).toBeVisible();
  await perHourRow.locator("input").fill("5");
  await perHourRow.getByRole("button", { name: "Save", exact: true }).click();
  await expect(hedy.getByText("Saved. It applies from the next call.")).toBeVisible();

  // 3. Create a Chat space, appoint its managing agent with housekeeping auto-pin, and trigger an agent pin.
  const stamp = Date.now();
  const spaceName = `AX6 Controls Space ${stamp}`;
  const adaSession = await (await ada.request.get(api("session"))).json() as { principal: { user: { id: string } } };
  const adaId = adaSession.principal.user.id;
  await call(hedy, "copilot.agent.get", {});
  const created = await call<{ id: string }>(hedy, "chat.conversation.create", {
    kind: "space",
    name: spaceName,
    people: [adaId],
  });
  const appointed = await call<{ delegation: { id: string } }>(hedy, "chat.agent.appoint", {
    conversation: created.id,
    duties: ["housekeeping"],
    actRules: [{ capability: "chat.message.pin", ruling: "free" }],
  });
  const delegationId = appointed.delegation.id;
  await call(hedy, "chat.agent.mode.set", { conversation: created.id, mode: "managed" });
  await call(ada, "chat.message.send", { conversation: created.id, text: "Decision: Ship AX6 controls on Friday." });
  await expect.poll(async () => {
    const listed = await call<{ pins: { message: string }[] }>(hedy, "chat.pin.list", { conversation: created.id });
    return listed.pins.length;
  }, { timeout: 10_000 }).toBe(1);

  // 4. Open My agents › Activity, filter to Meetings & spaces, verify attribution, and click Undo!
  await visit(hedy, "#/files");
  await hedy.getByRole("button", { name: /^Account: / }).click();
  await hedy.getByRole("link", { name: "My agents", exact: true }).click();
  await expect(hedy.getByRole("heading", { name: "My agents", level: 1 })).toBeVisible();
  await hedy.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(hedy.getByRole("tab", { name: "Activity", exact: true })).toHaveAttribute("aria-selected", "true");
  await hedy.getByRole("button", { name: "Meetings & spaces", exact: true }).click();

  const tasks = hedy.getByRole("list", { name: "Activity", exact: true });
  const spaceTask = tasks.locator(".ma-task").filter({ hasText: delegationId }).first();
  await expect(spaceTask).toBeVisible();
  await spaceTask.locator("summary").click();
  const facts = spaceTask.locator(".ma-facts");
  await expect(facts).toContainText(spaceName);
  await expect(facts).toContainText(delegationId);

  const step = spaceTask.getByRole("list", { name: "Steps", exact: true }).getByRole("listitem").first();
  await expect(step.locator(".ma-chip")).toHaveText("Done");
  await step.getByRole("button", { name: /^Undo/ }).click();
  await expect(step.locator(".ma-chip")).toHaveText("Undone");
  await expect(step.getByRole("button", { name: /^Undo/ })).toHaveCount(0);
  const pinsAfterUndo = await call<{ pins: { message: string }[] }>(hedy, "chat.pin.list", { conversation: created.id });
  expect(pinsAfterUndo.pins.length).toBe(0);

  // 5. Switch to Admin › Apps › Workspace Agent › Activity and verify the delegated action & link to Audit.
  await visit(hedy, "#/admin/p/copilot.agents/activity");
  await expect(hedy.getByRole("tab", { name: "Activity", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(hedy.getByRole("link", { name: "Open full Audit and investigation" })).toBeVisible();
  await expect(hedy.getByText(delegationId).first()).toBeVisible();

  // 6. Open Admin › Apps › AI models › Policies and verify meetingHost & spaceAgent meters + per-place budget fields.
  await visit(hedy, "#/admin/p/models.ai/policies");
  await expect(hedy.getByRole("rowheader", { name: "Meeting hosting agents" })).toBeVisible();
  await expect(hedy.getByRole("rowheader", { name: "Space managing agents" })).toBeVisible();
  await expect(hedy.getByLabel("Budget per meeting (US dollars)")).toHaveValue("2.5");
  await expect(hedy.getByLabel("Monthly budget per space (US dollars)")).toBeVisible();

  // 7. Open Reporting › Audit and investigation and verify new kind filter options + recorded undo.
  await visit(hedy, "#/admin/p/console.audit");
  await hedy.getByRole("button", { name: "More filters", exact: true }).click();
  const kindSelect = hedy.getByLabel("Kind");
  await expect(kindSelect).toBeVisible();
  await expect(kindSelect.locator("option", { hasText: "Meeting hosting agents" })).toHaveCount(1);
  await expect(kindSelect.locator("option", { hasText: "Space managing agents" })).toHaveCount(1);
  await expect(kindSelect.locator("option", { hasText: "Agent appointments" })).toHaveCount(1);
  await expect(kindSelect.locator("option", { hasText: "Agent activity undo" })).toHaveCount(1);
  await kindSelect.selectOption({ label: "Agent activity undo" });
  const auditTable = hedy.getByRole("table", { name: "Audit and investigation" });
  await expect(auditTable.getByRole("row").filter({ hasText: "identity.activity.undo" }).first()).toBeVisible();

  // Clean up the lock and settings we modified so subsequent tests start clean.
  await visit(hedy, "#/admin/p/copilot.agents/meetings");
  const removeRowClean = hedy.locator('tr[data-setting-key="copilot.agentHostRemoveParticipant"]');
  await removeRowClean.getByRole("button", { name: "Unlock", exact: true }).click();
  await removeRowClean.locator("select").selectOption("free");
  const meetingBudgetClean = hedy.locator('tr[data-setting-key="models.budget.meetingLimit"]');
  await meetingBudgetClean.locator("input").fill("");
  await meetingBudgetClean.getByRole("button", { name: "Save", exact: true }).click();
  await hedy.getByRole("tab", { name: "Spaces", exact: true }).click();
  const perHourClean = hedy.locator('tr[data-setting-key="chat.agents.perHour"]');
  await perHourClean.locator("input").fill("3");
  await perHourClean.getByRole("button", { name: "Save", exact: true }).click();
});
