import { expect, test } from "@playwright/test";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { firstDayInbox } from "../../support/first-day-inbox.ts";
import { freshServer, makeAdministrator, WITH_AI } from "../../support/first-run.ts";
import { turnOnWithDefaults } from "../../support/features.ts";

test("a read-only recipient explicitly summarizes the two current messages with private Qwen and Stalwart", async ({ page }, info) => {
  test.setTimeout(200_000);
  expect(process.env.WORKSPACE_TEST_STALWART).toBe("1");
  expect(process.env.WORKSPACE_LLM_DIRECTORY).toBeTruthy();
  const secret = randomBytes(32).toString("base64url");
  const site = await freshServer(WITH_AI, "embedded");
  let mail: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  const child = fork(new URL("./observed-model.mts", import.meta.url), [], { execArgv: ["--disable-warning=ExperimentalWarning"],
    stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, WORKSPACE_LLM_SECRET: secret } });
  const stopped = once(child, "exit");
  const trace: { part: boolean; reduction: boolean; initial: boolean; late: boolean; archive: boolean; cargo: boolean; update: boolean; unrelated: boolean }[] = [];
  child.on("message", message => { if (message && typeof message === "object" && "type" in message && message.type === "request") trace.push(message as unknown as typeof trace[number]); });
  const diagnostics: unknown[] = [];
  child.on("message", message => { if (message && typeof message === "object" && "type" in message && message.type === "part-diagnostic") diagnostics.push(message); });
  const signal = (value: string) => new Promise<void>(resolve => {
    const listen = (message: unknown) => { if (message === value) { child.off("message", listen); resolve(); } };
    child.on("message", listen);
  });
  try {
    const [ready] = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(30_000) }), stopped.then(() => { throw new Error("The private model stopped during startup."); })]);
    expect(ready.type).toBe("ready");
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const invoke = (name: string, data: object) => page.request.post(site.origin + "/workspace-api/capabilities/" + name, { data });
    const call = async (name: string, data = {}) => {
      const res = await invoke(name, data);
      expect(res.status(), name).toBe(200);
      return res.json();
    };
    const principal = (await (await page.request.get(site.origin + "/workspace-api/session")).json()).principal;
    mail = await firstDayInbox();
    for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", mail.url], ["mail.stalwart.secret", mail.secret]]) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const model = await call("models.connection.create", { preset: "self-hosted", name: "Private Mail model",
      private: true, address: "http://127.0.0.1:" + ready.port + "/v1", key: secret });
    expect((await call("models.connection.list")).find((entry: { id: string }) => entry.id === model.id)?.private).toBe(true);
    expect((await call("models.connection.test", { id: model.id })).ok).toBe(true);
    await call("models.default.set", { kind: "chat", model: { connection: model.id, model: "qwen2.5-0.5b-instruct" } });
    expect(await turnOnWithDefaults(call, ["copilot.assistant"])).toContain("copilot.assistant");
    const rule = (await call("copilot.policy.get")).find((entry: { key: string }) => entry.key === "copilot.agentReadActions");
    await call("copilot.policy.update", { key: rule.key, value: "ask", expectedVersion: rule.version });

    const shared = "support@openworkspace.test", bob = "bob@openworkspace.test";
    await call("mail.admin.binding.set", { user: principal.user.id, address: "alice@openworkspace.test", bound: true });
    await call("mail.shared.create", { address: shared, name: "Dispatch" });
    const member = { mailbox: shared, user: principal.user.id, sendAs: false, manage: false };
    await call("mail.shared.member.set", { ...member, read: true });
    const mailbox = (await call("mail.mailbox.list")).mailboxes.find((box: { address: string }) => box.address === shared);
    expect(mailbox).toMatchObject({ kind: "shared", rights: { read: true, sendAs: false } });
    const search = async (mailbox: string, folder: string) => (await call("mail.message.search", { mailbox, folder })).messages as { id: string; subject: string }[];
    const subject = "Dispatch plan";
    await call("mail.message.send", { mailbox: bob, to: [shared], subject, text: "The cargo is solar lanterns. Pickup was planned for Monday at North Dock." });
    const first = (await search(bob, "sent")).find(row => row.subject === subject)!;
    await call("mail.message.reply", { mailbox: bob, message: first.id, to: [shared], text: "Final update: pickup has moved to Friday at Cedar Dock." });
    await call("mail.message.send", { mailbox: bob, to: [shared], subject: "Independent project", text: "Its private reference is borealis-9437." });
    await expect.poll(async () => (await search(shared, "inbox")).length, { timeout: 20_000 }).toBe(3);
    const selected = (await search(shared, "inbox")).find(row => row.subject === subject)!;
    const args = { mailbox: shared, message: selected.id };
    const thread = await call("mail.thread.get", args);
    expect(thread.messages).toHaveLength(2);
    expect(thread.messages[0].text).toContain("solar lanterns");
    expect(thread.messages[1].text).toContain("Friday at Cedar Dock");
    const drafts = await search(shared, "drafts"), sent = await search(shared, "sent"), originalSent = await search(bob, "sent");
    await page.goto("about:blank");
    await page.goto(site.origin + "/#/mail/" + encodeURIComponent(shared) + "/inbox/" + encodeURIComponent(selected.id));
    await expect(page.getByRole("heading", { name: subject })).toBeVisible();
    const resolved = page.waitForRequest(request => request.url().endsWith("/copilot.context.resolve") && request.postDataJSON()?.context?.providerId === "mail.thread");
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const envelope = (await resolved).postDataJSON().context;
    const panel = page.getByRole("complementary", { name: "Ask Copilot" });
    const action = panel.getByText("Summarize this email conversation", { exact: true });
    await expect(action).toBeVisible();
    await expect(panel.getByText("Prepare a reply in Drafts for me to review")).toHaveCount(0);
    expect(trace).toHaveLength(0);
    await action.click();
    const consent = panel.getByRole("alertdialog");
    await expect(consent).toContainText("mail.thread.get", { timeout: 30_000 });
    expect(trace.every(turn => !turn.cargo && !turn.update && !turn.unrelated)).toBe(true);
    await consent.getByRole("button", { name: "Allow", exact: true }).click();
    const answer = panel.locator(".cp-text").last();
    await expect(answer).toContainText(/Friday/i, { timeout: 45_000 });
    await expect(answer).toContainText(/Cedar Dock/i);
    await expect(answer).toContainText(/solar lanterns/i);
    await expect(answer).not.toContainText(/borealis-9437/i);
    await expect(answer).not.toContainText(/message ID|eaaaaa[b-f]|wrote:/i);
    expect((await answer.innerText()).match(/solar lanterns/gi)).toHaveLength(1);
    expect(trace.some(turn => turn.cargo && turn.update)).toBe(true);
    expect(trace.every(turn => !turn.unrelated)).toBe(true);
    expect(await search(shared, "drafts")).toEqual(drafts);
    expect(await search(shared, "sent")).toEqual(sent);
    expect(await search(bob, "sent")).toEqual(originalSent);
    const bounds = await panel.boundingBox();
    expect(bounds?.width).toBeGreaterThan(0);
    const receipt = info.outputPath("summary.json"), capture = info.outputPath("summary.png");
    await writeFile(receipt, JSON.stringify({ bounds, answer: await answer.innerText() }), { mode: 0o600 });
    await panel.screenshot({ path: capture });
    await info.attach("private-mail-thread-result", { path: receipt, contentType: "application/json" });
    await info.attach("private-mail-thread-summary", { path: capture, contentType: "image/png" });
    const largeSubject = "Warehouse manifest";
    const padding = "The archive preserves the original packing record.\n".repeat(170);
    await call("mail.message.send", { mailbox: bob, to: [shared], subject: largeSubject,
      text: "Cargo: cobalt blankets. Initial pickup is on Tuesday.\n" + padding + "The listed cargo is cobalt blankets." });
    const sentManifest = (await search(bob, "sent")).find(row => row.subject === largeSubject)!;
    await call("mail.message.reply", { mailbox: bob, message: sentManifest.id, to: [shared],
      text: padding + "Final decision: the pickup has moved to Thursday at Juniper Wharf." });
    await expect.poll(async () => (await search(shared, "inbox")).length).toBe(5);
    const large = (await search(shared, "inbox")).find(row => row.subject === largeSubject)!;
    const largeArgs = { mailbox: shared, message: large.id };
    const largeThread = await call("mail.thread.get", largeArgs);
    expect(largeThread.messages).toHaveLength(2);
    expect(largeThread.messages[1].text).toContain("Juniper Wharf");
    const existingSent = await search(bob, "sent");
    const openLarge = async () => {
      await page.goto("about:blank");
      await page.goto(site.origin + "/#/mail/" + encodeURIComponent(shared) + "/inbox/" + encodeURIComponent(large.id));
      await expect(page.getByRole("heading", { name: largeSubject })).toBeVisible();
      if (!await panel.isVisible()) await page.getByRole("button", { name: "Ask Copilot" }).click();
      const started = page.waitForResponse(response => response.url().endsWith("/copilot.run.start") && response.request().method() === "POST");
      await action.click();
      const run = await (await started).json();
      await expect(consent).toContainText("mail.thread.get", { timeout: 30_000 });
      return run.id as string;
    };
    await call("admin.setting.change", { key: "copilot.maxTurns", value: 2, expectedVersion: 0 });
    await openLarge();
    const beforeLargeRead = trace.length;
    await consent.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(panel.getByText(/This conversation is too long to summarize in full/).first()).toBeVisible();
    expect(trace).toHaveLength(beforeLargeRead);
    expect(trace.every(turn => !turn.archive && !turn.initial && !turn.late)).toBe(true);

    await call("admin.setting.change", { key: "copilot.maxTurns", value: 10, expectedVersion: 1 });
    const longRun = await openLarge();
    const beforeParts = trace.length;
    await consent.getByRole("button", { name: "Allow", exact: true }).click();
    await expect.poll(async () => (await call("copilot.run.read", { id: longRun })).run.state, { timeout: 75_000 }).toMatch(/done|failed/);
    const completed = (await call("copilot.run.read", { id: longRun })).run;
    expect(completed.state, JSON.stringify({ error: completed.error, diagnostics, stages: trace.slice(beforeParts) })).toBe("done");
    await expect(answer, JSON.stringify(diagnostics)).toContainText(/Juniper Wharf/i);
    await expect(answer).toContainText(/Thursday/i);
    await expect(answer).toContainText(/cobalt blankets/i);
    const stages = trace.slice(beforeParts);
    expect(stages.filter(turn => turn.part)).toHaveLength(2);
    expect(stages[0]).toMatchObject({ initial: true, late: false });
    expect(stages[1]).toMatchObject({ late: true });
    expect(stages.at(-1)).toMatchObject({ reduction: true, initial: true, late: true });
    const longReceipt = info.outputPath("long-summary.json");
    await writeFile(longReceipt, JSON.stringify({ stages: stages.length, answer: await answer.innerText() }), { mode: 0o600 });
    await info.attach("complete-long-summary", { path: longReceipt, contentType: "application/json" });
    const complete = await call("copilot.run.read", { id: longRun, after: 0 });
    expect(JSON.stringify(complete.run.steps)).not.toContain("original packing record");
    expect(JSON.stringify(complete.events.filter((entry: { type: string }) => entry.type === "tool.ended"))).not.toContain("original packing record");
    expect(await search(shared, "drafts")).toEqual(drafts);
    expect(await search(shared, "sent")).toEqual(sent);
    expect(await search(bob, "sent")).toEqual(existingSent);

    const armed = signal("armed");
    child.send("hold-first-part");
    await armed;
    const held = signal("first-part-held"), interrupted = await openLarge(), beforeRevocation = trace.length;
    await consent.getByRole("button", { name: "Allow", exact: true }).click();
    await held;
    await call("mail.shared.member.set", { ...member, read: false });
    child.send("release-first-part");
    await expect.poll(async () => (await call("copilot.run.read", { id: interrupted, after: 0 })).run.state, { timeout: 45_000 }).toBe("failed");
    const refused = await call("copilot.run.read", { id: interrupted, after: 0 });
    expect(refused.run.answer).toBe("");
    expect(trace.slice(beforeRevocation)).toHaveLength(1);
    expect(trace.slice(beforeRevocation)[0]).toMatchObject({ initial: true, late: false });
    expect(trace.every(turn => !turn.unrelated)).toBe(true);
    expect([403, 404]).toContain((await invoke("mail.thread.get", args)).status());
    const turns = trace.length;
    const denied = await call("copilot.context.resolve", { context: envelope });
    expect(denied.contentRefs).toEqual([]);
    const blocked = await page.request.post(site.origin + "/workspace-api/mcp?toolsets=all", {
      headers: { accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "copilot_run_start",
        arguments: { prompt: "Summarize this email conversation", mailAction: "summarizeConversation", context: envelope } } },
    });
    expect((await blocked.json()).result.isError).toBe(true);
    expect(trace).toHaveLength(turns);
  } finally {
    if (child.connected) child.send("release-first-part");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try { await stopped; } finally { try { await site.stop(); } finally { await mail?.stop(); } }
  }
});
