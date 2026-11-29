import { expect, test as base, type Page } from "@playwright/test";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { turnOnWithDefaults } from "../../support/features.ts";
import { freshServer, makeAdministrator, WITH_AI } from "../../support/first-run.ts";
import { createHomeserver } from "../../support/matrix-homeserver.mjs";

const test = base.extend<{ site: Awaited<ReturnType<typeof freshServer>> }>({
  site: async ({}, use) => {
    const key = randomUUID();
    const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
    const port = await matrix.listen(0);
    try {
      const site = await freshServer(WITH_AI + ",chat", "embedded", {
        WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
      });
      try { await use(site); } finally { await site.stop(); }
    } finally { await matrix.close(); }
  },
});

test("an invited member summarizes the current Chat room with private Qwen after approving its read", async ({ page, browser, site }, info) => {
  test.setTimeout(120_000);
  expect(process.env.WORKSPACE_LLM_DIRECTORY).toBeTruthy();
  const secret = randomBytes(32).toString("base64url");
  const admin = await browser.newPage();
  const model = fork(new URL("../mail/observed-model.mts", import.meta.url), [], {
    execArgv: ["--disable-warning=ExperimentalWarning"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, WORKSPACE_LLM_SECRET: secret },
  });
  const stopped = once(model, "exit");
  const trace: { cargo: boolean; update: boolean; unrelated: boolean }[] = [];
  model.on("message", (message) => {
    if (message && typeof message === "object" && "type" in message && message.type === "request") trace.push(message as unknown as typeof trace[number]);
  });
  const api = (who: Page) => async (id: string, input: object = {}) => {
    const reply = await who.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(reply.status(), id).toBe(200);
    return reply.json();
  };
  const setup = api(admin), call = api(page);
  try {
    const [ready] = await Promise.race([once(model, "message", { signal: AbortSignal.timeout(30_000) }), stopped.then(() => { throw new Error("The private model stopped during startup."); })]);
    expect(ready.type).toBe("ready");
    await admin.goto(site.link);
    await makeAdministrator(admin);
    await expect(admin.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const connection = await setup("models.connection.create", { preset: "self-hosted", name: "Private Chat model", private: true, address: `http://127.0.0.1:${ready.port}/v1`, key: secret });
    expect((await setup("models.connection.test", { id: connection.id })).ok).toBe(true);
    await setup("models.default.set", { kind: "chat", model: { connection: connection.id, model: "qwen2.5-0.5b-instruct" } });
    await turnOnWithDefaults(setup, ["copilot.assistant"]);
    const makeRoom = (name: string) => setup("chat.conversation.create", { kind: "space", name, people: [] });
    const room = await makeRoom("Delivery team"), other = await makeRoom("Other deliveries");
    const invitation = await setup("organization.invitation.create", { email: "bob@example.test", link: true, destination: { type: "chat.conversation", id: room.id } });
    await page.goto(invitation.link);
    await page.getByLabel("Your name").fill("Bob Partner");
    const password = page.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await page.getByLabel("Create a password").fill("orchard river pebble silver");
    await page.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByRole("heading", { name: "Welcome, Bob Partner" })).toBeVisible();
    const member = (await (await page.request.get(site.origin + "/workspace-api/session")).json()).principal.user.id;
    const policy = (await call("copilot.policy.get")).find((row: { key: string }) => row.key === "copilot.agentReadActions");
    await call("copilot.policy.update", { key: policy.key, value: "ask", expectedVersion: policy.version });
    await setup("chat.member.add", { conversation: room.id, people: [member] });
    await setup("chat.message.send", { conversation: room.id, text: "We planned to deliver the solar lanterns to North Dock on Monday." });
    await call("chat.message.send", { conversation: room.id, text: "Update: the solar lanterns will arrive at Cedar Dock on Friday instead." });
    await setup("chat.message.send", { conversation: other.id, text: "The spare compass shipment uses borealis-9437." });
    const messages = async () => (await call("chat.message.list", { conversation: room.id })).messages as { id: string; text: string }[];
    const before = await messages();
    expect(before.filter(message => message.text)).toHaveLength(2);
    await page.goto(site.origin + "/#/chat/c/" + room.id);
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("My unfinished note");
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const panel = page.getByRole("complementary", { name: "Ask Copilot" });
    const started = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/capabilities/copilot.run.start"));
    await panel.getByText("Summarize this Chat conversation", { exact: true }).click();
    const response = await started;
    expect(response.status(), await response.text()).toBe(200);
    const { id } = await response.json();
    const readRun = async () => (await call("copilot.run.read", { id })).run;
    await expect.poll(async () => {
      const current = await readRun();
      if (["done", "failed", "cancelled"].includes(current.state)) throw new Error(current.error ?? "The run ended before the member approved the source read.");
      return current.state;
    }, { timeout: 30_000 }).toBe("waiting");
    const consent = panel.getByRole("alertdialog");
    await expect(consent).toContainText("chat.message.list", { timeout: 30_000 });
    expect((await readRun()).ask).toMatchObject({ capability: "chat.message.list", input: { conversation: room.id } });
    expect(trace.every(turn => !turn.cargo && !turn.update && !turn.unrelated)).toBe(true);
    await consent.getByRole("button", { name: "Allow", exact: true }).click();
    await expect.poll(async () => (await readRun()).state, { timeout: 60_000 }).toBe("done");
    const completed = await readRun();
    expect(completed.steps).toMatchObject([{ capability: "chat.message.list", outcome: "done" }]);
    const answer = panel.locator(".cp-text").last();
    await expect(answer).toHaveText(completed.answer);
    expect(completed.answer).toMatch(/Cedar Dock/i);
    expect(completed.answer).toMatch(/Friday/i);
    expect(completed.answer).toMatch(/solar lanterns/i);
    expect(completed.answer).not.toMatch(/borealis-9437|spare compass|message ID|event ID|My unfinished note|mathematician|poet|unforeseen/i);
    for (const value of [room.id, other.id, ...before.map(message => message.id)]) expect(completed.answer).not.toContain(value);
    expect(trace.some(turn => turn.cargo && turn.update)).toBe(true);
    expect(trace.every(turn => !turn.unrelated)).toBe(true);
    await expect(draft).toHaveValue("My unfinished note");
    expect(await messages()).toEqual(before);
    const receipt = info.outputPath("summary.json");
    const store = site.databaseUrl ? "postgres" : "sqlite";
    await writeFile(receipt, JSON.stringify({ store, answer: completed.answer, bounds: await panel.boundingBox(), trace }), { mode: 0o600 });
    await info.attach("private-chat-summary", { path: receipt, contentType: "application/json" });
    await info.attach("private-chat-panel", { body: await panel.screenshot(), contentType: "image/png" });
  } finally {
    if (model.exitCode === null && model.signalCode === null) model.kill("SIGTERM");
    try { await stopped; } finally { try { await page.close(); } finally { await admin.close(); } }
  }
});
