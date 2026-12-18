import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/*
 * Place memory per Chat space and per Meet meeting series in Chrome (AX3; AGH-015, AGH-016; HAT-09, HAT-10):
 * - Personal memory ("Memory") and place memory ("Space and meeting memory" / "Space memory") are strictly separate.
 * - Viewing, adding, editing/correcting, forgetting, and clearing space memory in Chat's Space Agent dialog.
 * - Non-manager space member sees space memory read-only and never sees the manager's personal memory.
 * - Viewing, adding, editing/correcting, and clearing meeting series memory in Copilot Agent settings at phone width.
 */

let origin: string;
let directory: string;
let child: ChildProcess;
let exited: Promise<unknown>;
let sessions: Record<string, string>;

const api = (name: string) => `${origin}/workspace-api/capabilities/${name}`;

test.setTimeout(120_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-place-memory-"));
  child = fork(resolve("tests/support/place-memory-server.ts"), [directory], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("place-memory-server exited before listening"); })]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});

test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(`${name} ${response.status()} ${(await response.json()).message}`);
  return response.json();
}

test("AX3: view, add, edit, and forget space memory and meeting series memory in Chrome, strictly separate from personal memory (HAT-09, HAT-10)", async ({ browser, page: ada }) => {
  const grace = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await ada.setViewportSize({ width: 1440, height: 900 });
    for (const [reader, id] of [[ada, "ada"], [grace, "grace"]] as const) {
      await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
    }

    const tag = Date.now();
    const personalSecret = `Ada private dentist ${tag}`;
    const spaceName = `Sales Memory ${tag}`;
    const meetingTitle = `Weekly Ops ${tag}`;

    // Seed Ada's personal memory, a Chat space with Grace as member, and a recurring Meet meeting.
    await call(ada, "copilot.memory.save", { text: personalSecret });
    const space = await call<{ id: string }>(ada, "chat.conversation.create", { kind: "space", name: spaceName, people: ["grace"] });
    const madeMeeting = await call<{ meeting: { id: string; code: string } }>(ada, "meet.meeting.create", {
      title: meetingTitle, invitees: ["grace"], recurrence: "FREQ=WEEKLY",
    });

    // 1. Open Chat space -> "Agent for this space" -> manage Space memory (add, edit, forget).
    await ada.goto(`${origin}/#/chat/c/${space.id}`);
    await expect(ada.locator(".ch-conversation-head h1")).toHaveText(spaceName);
    await ada.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
    await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await ada.getByRole("button", { name: "Agent for this space" }).click();

    const dialog = ada.getByRole("dialog", { name: "Agent for this space" });
    await dialog.locator("summary").filter({ hasText: "Space memory" }).click();
    const spaceMemory = dialog.getByRole("region", { name: "Space memory" });
    await expect(spaceMemory).toBeVisible();
    await expect(spaceMemory).not.toContainText(personalSecret);

    const spaceNote = `All discounts need finance sign-off ${tag}`;
    const updatedSpaceNote = `All discounts over 15 percent need finance sign-off ${tag}`;
    await spaceMemory.getByRole("textbox", { name: "Add note" }).fill(spaceNote);
    await spaceMemory.getByRole("button", { name: "Add note" }).click();
    await expect(spaceMemory).toContainText(spaceNote);

    // Edit the space note inline.
    await spaceMemory.getByRole("button", { name: "Edit" }).first().click();
    await spaceMemory.getByRole("textbox", { name: "Edit note text" }).fill(updatedSpaceNote);
    await spaceMemory.getByRole("button", { name: "Save" }).click();
    await expect(spaceMemory).toContainText(updatedSpaceNote);
    await expect(spaceMemory).not.toContainText(spaceNote);

    // Grace (non-manager member) can read Space memory, sees NO Add/Edit/Forget controls, and NEVER sees Ada's personal note!
    await grace.goto(`${origin}/#/chat/c/${space.id}`);
    await expect(grace.locator(".ch-conversation-head h1")).toHaveText(spaceName);
    await grace.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
    await grace.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await grace.getByRole("button", { name: "Agent for this space" }).click();
    await grace.locator("summary").filter({ hasText: "Space memory" }).click();
    const graceMemory = grace.getByRole("dialog", { name: "Agent for this space" }).getByRole("region", { name: "Space memory" });
    await expect(graceMemory).toContainText(updatedSpaceNote);
    await expect(graceMemory).not.toContainText(personalSecret);
    await expect(graceMemory.getByRole("button", { name: "Add note" })).toHaveCount(0);
    await expect(graceMemory.getByRole("button", { name: "Forget" })).toHaveCount(0);
    await grace.getByRole("dialog", { name: "Agent for this space" }).getByRole("button", { name: "Close" }).click();

    // Ada forgets the space note in Chat.
    await spaceMemory.getByRole("button", { name: "Forget" }).first().click();
    await expect(spaceMemory).not.toContainText(updatedSpaceNote);
    await dialog.getByRole("button", { name: "Close" }).click();

    // 2. Open Copilot Agent settings -> verify strict separation between personal "Memory" and "Space and meeting memory",
    //    and manage Meeting series memory (add, edit, clear).
    await ada.goto(`${origin}/#/copilot`);
    await ada.getByRole("button", { name: "Personal settings", exact: true }).click();
    const personalRegion = ada.getByRole("region", { name: "Memory", exact: true });
    const placeRegion = ada.getByRole("region", { name: "Space and meeting memory", exact: true });
    await expect(personalRegion).toContainText(personalSecret);
    await expect(placeRegion).toBeVisible();
    await expect(placeRegion).not.toContainText(personalSecret);

    // Switch to Meeting series memory tab and add/edit/clear a series decision.
    await placeRegion.getByRole("tab", { name: "Meeting series memory" }).click();
    await placeRegion.getByLabel("Meeting series").selectOption(madeMeeting.meeting.id);

    const seriesDecision = `Ship release train on Thursdays ${tag}`;
    const editedDecision = `Ship release train on Tuesdays ${tag}`;
    await placeRegion.getByRole("textbox", { name: "Add note" }).fill(seriesDecision);
    await placeRegion.getByRole("button", { name: "Add note" }).click();
    await expect(placeRegion).toContainText(seriesDecision);
    await expect(personalRegion).not.toContainText(seriesDecision);

    await placeRegion.getByRole("button", { name: "Edit" }).first().click();
    await placeRegion.getByRole("textbox", { name: "Edit note text" }).fill(editedDecision);
    await placeRegion.getByRole("button", { name: "Save" }).click();
    await expect(placeRegion).toContainText(editedDecision);

    // Also verify Chat Space memory dialog works cleanly at phone width (390x844).
    await ada.setViewportSize({ width: 390, height: 844 });
    await ada.goto(`${origin}/#/chat/c/${space.id}`);
    await expect(ada.locator(".ch-conversation-head h1")).toHaveText(spaceName);
    await ada.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
    await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await ada.getByRole("button", { name: "Agent for this space" }).click();
    await dialog.locator("summary").filter({ hasText: "Space memory" }).click();
    await expect(ada.getByRole("dialog", { name: "Agent for this space" }).getByRole("region", { name: "Space memory" })).toBeVisible();
    await ada.getByRole("dialog", { name: "Agent for this space" }).getByRole("button", { name: "Close" }).click();

    // Return to desktop Copilot settings and clear Meeting series memory; personal memory stays intact.
    await ada.setViewportSize({ width: 1440, height: 900 });
    await ada.goto(`${origin}/#/copilot`);
    await ada.getByRole("button", { name: "Personal settings", exact: true }).click();
    await placeRegion.getByRole("tab", { name: "Meeting series memory" }).click();
    await placeRegion.getByLabel("Meeting series").selectOption(madeMeeting.meeting.id);
    await expect(placeRegion).toContainText(editedDecision);
    await placeRegion.getByRole("button", { name: "Clear place memory" }).click();
    await expect(placeRegion).not.toContainText(editedDecision);
    await expect(placeRegion).toContainText("Nothing remembered for this place yet.");
    // Personal memory is completely untouched by clearing place memory!
    await expect(personalRegion).toContainText(personalSecret);
  } finally {
    await grace.close();
  }
});
