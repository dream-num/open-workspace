import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { turnOnWithDefaults } from "./support/features";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * The person's Workspace Agent in the page (WA1): offered in Copilot with a name, a persona and a face of its own,
 * renamed and given another face within the set, never an uploaded picture (WAT-01); its rules with who set them, the
 * ones a level above locked, and the person's own choice shown overridden (WAT-05, WAT-23); Admin › Apps › Workspace
 * Agent with every agent and its state. The server side of the same scenarios is apps/api/src/workspace-agent.test.ts.
 * The face is the placeholder of modules/copilot/client/face.tsx until Open Bot Avatar is added: the tests read the
 * state it is drawn in, not how it looks.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string;
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}
/** Gives a setting of the organization back to the levels above, lock and all. */
async function clearForOrganization(request: APIRequestContext, key: string) {
  const settings = (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number; value?: unknown; lock?: string } }[];
  const own = settings.find((setting) => setting.key === key)?.own;
  if (own && (own.value !== undefined || own.lock)) await capability(request, "admin.setting.change", { key, lock: null, expectedVersion: own.version });
}
async function setForOrganization(request: APIRequestContext, key: string, value: unknown, lock?: string) {
  const settings = (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number } }[];
  const changed = await capability(request, "admin.setting.change", { key, value, ...(lock ? { lock } : {}), expectedVersion: settings.find((setting) => setting.key === key)?.own?.version ?? 0 });
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
}
/** The person's own value of a rule, given back to the levels above. */
/** Clears the person's own choice of a rule and answers the version to save the next one against. */
async function clearOwnRule(request: APIRequestContext, key: string): Promise<number> {
  const rule = ((await capability(request, "copilot.policy.get")).body as { key: string; own?: unknown; version: number }[]).find((entry) => entry.key === key);
  if (rule?.own === undefined) return rule?.version ?? 0;
  return ((await capability(request, "copilot.policy.update", { key, value: null, expectedVersion: rule.version })).body as { version: number }).version;
}

test.beforeAll(async ({ request }) => {
  stub = await startModelStub();
  const made = await capability(request, "models.connection.create", { preset: "openai-compatible", name: "Agent stand-in", address: stub.url, key: STUB_KEY });
  expect(made.status).toBe(200);
  connection = made.body.id;
  await capability(request, "models.connection.test", { id: connection });
  expect((await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } })).status).toBe(200);
  // A default is only proposed (decision 0054): Copilot is turned on with it.
  await turnOnWithDefaults(async (id, input) => {
    const answer = await capability(request, id, input);
    expect(answer.status, `${id}: ${JSON.stringify(answer.body)}`).toBe(200);
    return answer.body;
  }, ["copilot.assistant"]);
});
test.afterAll(async ({ request }) => {
  await clearForOrganization(request, "copilot.agentAutonomy");
  await clearOwnRule(request, "copilot.agentAutonomy");
  await capability(request, "models.connection.remove", { id: connection });
  await stub.close();
});
test.beforeEach(async ({ request }) => {
  await startEmpty({ request });
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

const panel = (page: Page) => page.getByRole("complementary", { name: /^Ask / });
async function openPanel(page: Page) {
  await page.goto("/");
  await page.locator('button[data-panel="copilot"]').click();
  await expect(panel(page)).toBeVisible();
  return panel(page);
}

test("Copilot offers the person's own agent; they rename it Mochi, change its face within the set, draw at random and reset, and it answers as Mochi (WAT-01)", async ({ page, request }) => {
  const agent = (await capability(request, "copilot.agent.get")).body as { id: string; name: string; version: number; label: string; firstFace: { shape: string }; face: { color: string } };
  // Start from the name it was offered, so that the test can be run again.
  const listed = await openPanel(page);
  const chat = await page.context().newPage();
  await chat.goto("/#/chat/agent");
  await expect(chat.getByRole("region", { name: agent.name, exact: true }).getByRole("heading", { name: agent.name, exact: true })).toBeVisible();
  const face = listed.getByRole("img", { name: agent.label }).last();
  await expect(face).toBeVisible();
  // Open Bot Avatar's living face takes the still's place once the package has loaded: one canvas, no still SVG.
  await expect(face.locator("canvas")).toHaveCount(1);
  await expect(face.locator(".cp-face-still")).toHaveCount(0);
  await expect(listed.locator(".cp-agent-label").filter({ hasText: agent.label })).toBeVisible();

  await listed.getByRole("button", { name: "Personal settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Personal settings" });
  const identity = settingsDialog.getByRole("form", { name: "Your agent" });
  await identity.getByRole("textbox", { name: "Name" }).fill("Mochi");
  await identity.getByRole("combobox", { name: "Persona" }).selectOption("calm");
  await identity.getByRole("combobox", { name: "Shape" }).selectOption("ghost");
  // The swatches are Open Bot Avatar's eleven colors, each read by its name.
  await expect(identity.getByRole("radiogroup", { name: "Color" }).getByRole("radio")).toHaveCount(11);
  const customColors = identity.locator(".cp-color-dot");
  await expect(customColors).toHaveCount(2);
  for (const dot of await customColors.all()) {
    await expect(dot).toHaveCSS("width", "14px");
    await expect(dot).toHaveCSS("height", "14px");
  }
  await identity.getByLabel("Other color", { exact: true }).fill("#117744");
  await expect(customColors.first()).toHaveCSS("background-color", "rgb(17, 119, 68)");
  const preview = identity.getByRole("img").first();
  await expect(preview).toHaveAttribute("data-shape", "ghost");
  // A draw at random gives a face of the set, and a reset gives the first face back.
  await identity.getByRole("button", { name: "Draw at random" }).click();
  await identity.getByRole("button", { name: "Reset" }).click();
  await expect(preview).toHaveAttribute("data-shape", agent.firstFace.shape);
  await identity.getByRole("combobox", { name: "Shape" }).selectOption("ghost");
  // Choose a different color even if the previous test run already saved a ghost.
  const color = agent.face.color.toLowerCase() === "#f2384b" ? "Blue" : "Red";
  await identity.getByRole("radiogroup", { name: "Color" }).getByRole("radio", { name: color, exact: true }).click();
  await identity.getByRole("radio", { name: "Light eyes" }).click();
  // Nothing can be uploaded: faces come from the set.
  await expect(settingsDialog.locator('input[type="file"]')).toHaveCount(0);
  await expect(identity.getByText("Faces come from the workspace's set of shapes. Pictures cannot be uploaded.")).toBeVisible();
  const picture = page.waitForRequest(request => request.url().endsWith(`/ghost/${color === "Blue" ? "1f7cf2" : "f2384b"}/ffffff/idle.png`));
  await identity.getByRole("button", { name: "Save" }).click();
  await expect(identity.getByRole("status")).toHaveText("Saved.");
  await expect(identity.getByRole("heading", { name: /^Mochi · .+'s agent$/ })).toBeVisible();
  await settingsDialog.getByRole("button", { name: "Close" }).click();
  await expect(settingsDialog).toHaveCount(0);
  // The saved appearance is already being fetched before the account menu is opened.
  const savedPicture = (await picture).url();
  await page.getByRole("button", { name: /^Account:/ }).click();
  const menuFace = page.getByRole("dialog", { name: /^Account:/ }).locator(".cp-face img").first();
  await expect(menuFace).toHaveJSProperty("src", savedPicture);
  await expect(menuFace).toHaveJSProperty("naturalWidth", 96);
  await page.keyboard.press("Escape");
  const entry = page.getByRole("button", { name: "Ask Mochi", exact: true });
  await expect(entry.locator("img")).toBeVisible();
  await expect(entry.locator("canvas")).toHaveCount(0);
  const privateChat = chat.getByRole("region", { name: "Mochi", exact: true });
  await expect(privateChat.getByRole("heading", { name: "Mochi", exact: true })).toBeVisible();
  await expect(privateChat.locator(".cp-agent-heading .cp-face")).toHaveAttribute("data-shape", "ghost");
  await chat.emulateMedia({ reducedMotion: "reduce" });
  await expect(privateChat.locator(".cp-agent-heading .cp-face-still svg")).toBeVisible();
  await expect(privateChat.locator(".cp-agent-heading canvas")).toHaveCount(0);
  await test.info().attach("personal-agent-private-chat", { body: await privateChat.locator("header").first().screenshot(), contentType: "image/png" });
  await chat.close();

  // Back in the conversation, it answers as Mochi; its face thinks while the model is asked, and is done after.
  await expect(listed.locator(".cp-agent-label").filter({ hasText: /^Mochi · .+'s agent$/ })).toBeVisible();
  await script([{ text: "I am Mochi, and I work for you.", delayMs: 400 }]);
  await listed.getByRole("textbox", { name: "Ask Mochi", exact: true }).fill("Who are you?");
  await listed.getByRole("button", { name: "Send" }).click();
  const mark = listed.locator(".cp-mark .cp-face");
  await expect(mark).toHaveAttribute("data-state", /thinking|working/);
  await expect(listed.getByText("I am Mochi, and I work for you.")).toBeVisible();
  await expect(mark).toHaveAttribute("data-state", "done");
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; messages: { content: unknown }[] }[];
  expect(String(requests.filter((entry) => entry.path === "/v1/chat/completions").at(-1)!.messages[0].content)).toMatch(/^You are Mochi, /);

  // With less motion asked, the face is still.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#/copilot");
  await page.getByRole("button", { name: "Personal settings", exact: true }).click();
  const still = page.getByRole("form", { name: "Your agent" }).getByRole("img").first();
  await expect(still).toHaveAttribute("data-still", "true");
  // The still twin is the package's SVG, drawn in the page; nothing moves, so no canvas is mounted.
  await expect(still.locator(".cp-face-still svg")).toHaveCount(1);
  await expect(still.locator("canvas")).toHaveCount(0);
  await page.getByRole("dialog", { name: "Personal settings" }).getByRole("button", { name: "Close", exact: true }).click();
  await capability(request, "copilot.agent.update", { name: agent.name, expectedVersion: (await capability(request, "copilot.agent.get")).body.version });
  await expect(page.locator(".ph-logo")).toHaveAccessibleName(`Ask ${agent.name}`);
  await expect(page).toHaveTitle(`Ask ${agent.name} - Copilot`);
});

test("the agent's rules show who set each, a rule the organization fixed overrides the person's choice with the reason, and what a level above forbids is not offered (WAT-05, WAT-23)", async ({ page, request }) => {
  const version = await clearOwnRule(request, "copilot.agentAutonomy");
  const own = await capability(request, "copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMe", expectedVersion: version });
  expect(own.status, JSON.stringify(own.body)).toBe(200);
  await setForOrganization(request, "copilot.agentAutonomy", "suggest", "Agents propose everything during the pilot.");
  try {
    await page.goto("/#/copilot");
    await page.getByRole("button", { name: "Personal settings", exact: true }).click();
    const rules = page.getByRole("region", { name: "What your agent may do" });
    const autonomy = rules.getByRole("group", { name: "Autonomy" });
    await expect(autonomy.getByText("In effect: Suggest, set by the organization")).toBeVisible();
    await expect(autonomy.getByText("Locked: Agents propose everything during the pilot.")).toBeVisible();
    await expect(autonomy.getByText("Your choice, For me, is overridden")).toBeVisible();
    await expect(autonomy.getByRole("combobox")).toBeDisabled();
    // Destructive acts are asked by the workspace's default: allowing them is not offered, with the reason.
    const deleting = rules.getByRole("group", { name: "What cannot be undone, such as deleting" });
    await expect(deleting.getByRole("option", { name: /^Allowed: / })).toBeDisabled();
    // The person asks before anything that leaves the workspace: it applies at once.
    const leaving = rules.getByRole("group", { name: "Anything that leaves the workspace" });
    await leaving.getByRole("combobox").selectOption("forbidden");
    await expect(leaving.getByText("In effect: Forbidden, set by you")).toBeVisible();
    await leaving.getByRole("combobox").selectOption("");
    // The memory is the person's to read and clear.
    const memory = page.getByRole("region", { name: "Memory" });
    await memory.getByRole("textbox", { name: "Add a note" }).fill("My weekly report goes to Grace on Fridays");
    await memory.getByRole("button", { name: "Add a note" }).click();
    await expect(memory.getByText("My weekly report goes to Grace on Fridays")).toBeVisible();
    await memory.getByRole("button", { name: "Clear all" }).click();
    await expect(memory.getByText("Nothing kept yet.")).toBeVisible();
  } finally {
    await clearForOrganization(request, "copilot.agentAutonomy");
    await clearOwnRule(request, "copilot.agentAutonomy");
  }
});

test("Admin › Apps › Workspace Agent lists every agent with its state (WSA-041)", async ({ page, request }) => {
  const agent = (await capability(request, "copilot.agent.get")).body as { label: string };
  await page.goto("/#/admin/p/copilot.agents");
  await expect(page.getByRole("heading", { name: "Workspace Agent", level: 1 })).toBeVisible();
  const table = page.getByRole("table", { name: "Workspace Agent" });
  await expect(table.getByRole("row", { name: new RegExp(`${agent.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*Active`) })).toBeVisible();
});
