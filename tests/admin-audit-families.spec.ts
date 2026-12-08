import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "../apps/api/src/rtc-media.testing.ts";
import type { RecordingView } from "../platform/core/src/call-artifacts.ts";

/*
 * BP0 Business Plus parity qualification: Admin › Reporting › Audit and investigation across all
 * qualified event families (Administrator actions, Calendar changes, Chat activity, Drive file activity
 * & detailed Drive reports, Group administration, Meet calls, Meeting recordings stored in Drive,
 * Administrator access to data, Address book activity, and Task activity), with filtering, record
 * inspection, and CSV export in real Chrome.
 */

const recorderScript = fileURLToPath(new URL("./support/recorder.ts", import.meta.url));
const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;

test("an administrator investigates all qualified audit event families in Admin, inspects records, exports CSV, and reviews Drive activity reports", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  let previousRetention: number | undefined;
  const importedUserIds: string[] = [];
  try {
    const graceId = await idOf(grace);
    const stamp = Date.now().toString(36);

    // 1. Administrator actions (`admin.`) — change a non-MCP setting and restore prior value in `finally`.
    const settings = await call<{ key: string; effective: unknown; own?: { version: number; value?: unknown } }[]>(hedy, "admin.setting.list", { scope: "organization" });
    const retention = settings.find((entry) => entry.key === "admin.dataExportRetentionDays");
    const prior = typeof retention?.own?.value === "number" ? retention.own.value : typeof retention?.effective === "number" ? retention.effective : 30;
    const next = prior === 30 ? 29 : 30;
    await call(hedy, "admin.setting.change", { key: "admin.dataExportRetentionDays", value: next, expectedVersion: retention?.own?.version ?? 0 });
    previousRetention = prior;

    // 2. Group administration (`organization.group.`)
    const group = await call<{ id: string }>(hedy, "organization.group.save", { name: `Audit Group ${stamp}` });
    await call(hedy, "organization.group.add", { id: group.id, kind: "user", member: graceId });

    // 3. Drive file activity (`drive.`, `drive.access.`, `drive.file.download`, `drive.admin.`)
    const made = await hedy.request.post(api("files"), {
      data: { kind: "upload", name: `AuditReport-${stamp}.txt`, parentId: null, mediaType: "text/plain", size: 11 },
    });
    expect(made.status()).toBe(201);
    const file = (await made.json()) as { id: string };
    expect((await hedy.request.put(api(`files/${file.id}/bytes`), {
      data: Buffer.from("Audit-Bytes"), headers: { "content-type": "application/octet-stream" },
    })).ok()).toBe(true);
    await call(hedy, "drive.access.grant", { id: file.id, subject: { kind: "user", id: graceId }, role: "viewer" });
    expect((await grace.request.get(api(`files/${file.id}/content`))).ok()).toBe(true);
    await call(hedy, "drive.admin.file.search", { query: `AuditReport-${stamp}` });

    // 4. Calendar changes (`calendar.`)
    const cal = await call<{ id: string }>(hedy, "calendar.calendar.create", { name: `Audit Cal ${stamp}` });
    await call(hedy, "calendar.event.create", {
      calendar: cal.id,
      title: `Audit Sync ${stamp}`,
      time: { kind: "zoned", start: "2026-12-12T09:00", end: "2026-12-12T10:00", timeZone: "UTC" },
    });

    // 5. Chat activity (`chat.`) & Admin data access (`chat.admin.`, `admin.export.`)
    const space = await call<{ id: string }>(hedy, "chat.conversation.create", { kind: "space", name: `Audit Space ${stamp}`, people: [graceId] });
    await call(grace, "chat.message.send", { conversation: space.id, text: `Hello audit ${stamp}` });
    await call(hedy, "chat.admin.overview.get", {});
    await call(hedy, "admin.export.create", { apps: ["drive"] });

    // 6. Address book activity (`contacts.`)
    await call(hedy, "contacts.contact.create", {
      contact: { name: { full: `Contact ${stamp}` }, emails: [`contact-${stamp}@example.com`] },
    });

    // 7. Task activity (`todos.`)
    const list = await call<{ id: string }>(hedy, "todos.list.create", { title: `Audit List ${stamp}` });
    await call(hedy, "todos.item.create", { list: list.id, title: `Audit Task ${stamp}` });

    // 8. Meet calls (`meet.`)
    const { meeting } = await call<{ meeting: { id: string; code: string } }>(hedy, "meet.meeting.create", {
      title: `Audit Meet ${stamp}`, invitees: [graceId],
    });
    await call(hedy, "meet.session.join", { code: meeting.code, clientKind: "page" });

    // Open Admin › Reporting › Audit and investigation in Chrome and verify every family filter!
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Audit and investigation", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Audit and investigation", exact: true })).toBeVisible();

    const kindSelect = hedy.getByLabel("Kind", { exact: true });
    const searchInput = hedy.getByRole("textbox", { name: "Search", exact: true });
    const table = hedy.getByRole("table", { name: "Audit and investigation" });

    const dropdownFamilies: [string, string][] = [
      ["admin.", "admin.setting.change"],
      ["admin.export.", "admin.export.create"],
      ["calendar.", "calendar.event.create"],
      ["chat.", "chat.message.send"],
      ["drive.", "drive.access.grant"],
      ["drive.file.download", "drive.file.download"],
      ["drive.admin.", "drive.admin.file.search"],
      ["organization.", "organization.group.add"],
      ["meet.", "meet.meeting.create"],
      ["contacts.", "contacts.contact.create"],
    ];

    for (const [kindPrefix, expectedCap] of dropdownFamilies) {
      await kindSelect.selectOption(kindPrefix);
      await expect(table.locator("code", { hasText: expectedCap }).first()).toBeVisible({ timeout: 15_000 });
    }

    // Verify Group administration (`organization.group.`) and Task activity (`todos.`) via search query filter.
    await kindSelect.selectOption("");
    await searchInput.fill("organization.group.save");
    await expect(table.locator("code", { hasText: "organization.group.save" }).first()).toBeVisible({ timeout: 15_000 });

    await searchInput.fill("todos.item.create");
    await expect(table.locator("code", { hasText: "todos.item.create" }).first()).toBeVisible({ timeout: 15_000 });
    await searchInput.fill("");

    // Inspect a Drive download record in the detail modal and export filtered CSV.
    await kindSelect.selectOption("drive.file.download");
    await hedy.getByLabel("File", { exact: true }).fill(file.id);
    await expect(table.locator("code", { hasText: "drive.file.download" }).first()).toBeVisible({ timeout: 15_000 });
    await table.getByRole("button", { name: "Inspect" }).first().click();
    const detail = hedy.getByRole("dialog", { name: "drive.file.download" });
    await expect(detail).toBeVisible();
    await expect(detail).toContainText(file.id);
    await detail.getByRole("button", { name: "Close" }).click();

    const [csv] = await Promise.all([
      hedy.waitForEvent("download"),
      hedy.getByRole("button", { name: "Export CSV" }).click(),
    ]);
    const csvContent = await readFile(await csv.path(), "utf8");
    expect(csvContent).toContain("drive.file.download");
    expect(csvContent).toContain(file.id);

    // Confirm detailed Drive activity also shows in Admin › Reporting › Reports (seed active headcount >= 10 for Part S.1).
    const members = await call<{ userId: string; state: string; role: string }[]>(hedy, "organization.member.list", {});
    const activeNonGuest = members.filter((m) => m.state === "active" && m.role !== "guest").length;
    if (activeNonGuest < 10) {
      const needed = 10 - activeNonGuest;
      const csvLines = ["email,name,role"];
      for (let i = 1; i <= needed; i++) {
        csvLines.push(`audit-cohort-${stamp}-${i}@example.com,Audit Cohort ${i},member`);
      }
      const imported = await call<{ rows: { userId?: string; action: string }[] }>(hedy, "organization.member.import.csv", {
        csv: csvLines.join("\n"),
        dryRun: false,
      });
      for (const row of imported.rows) {
        if (row.userId && row.action === "create") importedUserIds.push(row.userId);
      }
    }
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Reports", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
    await hedy.getByRole("tab", { name: "App adoption", exact: true }).click();
    await expect(hedy.getByRole("table", { name: "App adoption" }).getByRole("row").filter({ hasText: "Drive" }).first()).toBeVisible();
  } finally {
    for (const userId of importedUserIds) {
      await call(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    if (previousRetention !== undefined) {
      try {
        const current = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
        const retention = current.find((entry) => entry.key === "admin.dataExportRetentionDays");
        await call(hedy, "admin.setting.change", {
          key: "admin.dataExportRetentionDays",
          value: previousRetention,
          expectedVersion: retention?.own?.version ?? 0,
        });
      } catch {
        // Best-effort restore so account teardown still completes on unexpected failure.
      }
    }
    await closeAccounts(pages);
  }
});

test("an administrator audits meeting recordings stored in Drive in Admin › Reporting › Audit and investigation", async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const closing: (() => unknown)[] = [];
  const fakeContext = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const mediaSecret = randomBytes(32).toString("hex");
  const recorderSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(fakeContext, mediaSecret);

  const recorderChild = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript], {
    env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: recorderSecret },
    stdio: ["ignore", "pipe", "inherit"],
  });
  closing.push(() => new Promise<void>((resolve) => {
    if (recorderChild.exitCode !== null || recorderChild.signalCode !== null) return resolve();
    recorderChild.once("exit", () => resolve());
    recorderChild.kill("SIGKILL");
  }));
  const recorderUrl = await new Promise<string>((resolve, reject) => {
    recorderChild.stdout.on("data", (chunk: Buffer) => {
      const found = /listens on port (\d+)/.exec(chunk.toString());
      if (found) resolve(`http://127.0.0.1:${found[1]}`);
    });
    recorderChild.once("exit", (code) => reject(new Error(`Recorder stand-in exited with ${code}`)));
  });

  const server = await freshServer("files,drive,organization,authorization,admin,rtc,meet,recording,notifications", "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-recording-audit-e2e",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RECORDING_URL: recorderUrl,
    WORKSPACE_RECORDING_SECRET: recorderSecret,
    WORKSPACE_RECORDING_ALLOWED: "true",
    WORKSPACE_WORKER_INTERVAL: "50",
  });

  const post = async <T = any>(id: string, data: object): Promise<T> => {
    const res = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, {
      data,
      headers: { origin: server.origin },
    });
    expect(res.ok(), `${id}: ${await res.text()}`).toBe(true);
    return (await res.json()) as T;
  };

  let client: Awaited<ReturnType<typeof signalingClient>> | undefined;
  const wsCleanup: (() => unknown)[] = [];
  const wsContext = { after: (close: () => unknown) => { wsCleanup.push(close); } } as unknown as TestContext;
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).or(page.getByRole("heading", { name: "Workspace starter pack" })).first()).toBeVisible({ timeout: 60_000 });

    const cookies = await page.context().cookies(server.origin);
    const sessionCookie = cookies.find((c) => c.name === "ow_session");
    expect(sessionCookie).toBeTruthy();
    const port = Number(new URL(server.origin).port);
    const headers = { cookie: `ow_session=${sessionCookie!.value}`, origin: server.origin };

    const now = Date.now();
    const { meeting } = await post<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Audited Recording Sync",
      timeZone: "UTC",
      start: now - 60_000,
      end: now + 3_600_000,
    });
    const joined = await post<{ join: { call: { id: string; mediaEpoch: number }; endpoint: string; grant: string } }>("meet.session.join", {
      code: meeting.code,
      clientKind: "page",
    });
    const callId = joined.join.call.id;
    client = await signalingClient(wsContext, port, headers, {
      callId,
      endpointId: joined.join.endpoint,
      mediaEpoch: joined.join.call.mediaEpoch,
    });
    await client.ok("session.open", { grant: joined.join.grant });
    const transports = await client.transports(device(opus, vp8));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });

    const started = await post<{ recording: { id: string } }>("recording.recording.start", { call: callId, mode: "audio" });
    await expect.poll(async () => (await post<{ recording?: { state: string } }>("recording.call.get", { call: callId })).recording?.state, { timeout: 20_000 }).toBe("recording");
    await page.waitForTimeout(250);
    await post("recording.recording.stop", { call: callId });
    await expect.poll(async () => Boolean((await post<RecordingView>("recording.recording.get", { recording: started.recording.id })).drive?.file), { timeout: 30_000 }).toBe(true);
    await post("recording.recording.export", { recording: started.recording.id });
    await post("rtc.call.end", { call: callId });

    // Open Admin › Reporting › Audit and investigation and filter recording events + export CSV.
    await page.goto(`${server.origin}/#/admin`);
    await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Audit and investigation", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Audit and investigation", exact: true })).toBeVisible();
    const table = page.getByRole("table", { name: "Audit and investigation" });
    const searchInput = page.getByRole("textbox", { name: "Search", exact: true });
    await searchInput.fill("recording.recording.");
    await expect(table.locator("code", { hasText: "recording.recording.start" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.locator("code", { hasText: "recording.recording.stop" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.locator("code", { hasText: "recording.recording.export" }).first()).toBeVisible({ timeout: 15_000 });

    const [csv] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV" }).click(),
    ]);
    const csvContent = await readFile(await csv.path(), "utf8");
    expect(csvContent).toContain("recording.recording.start");
    expect(csvContent).toContain("recording.recording.export");
  } finally {
    // 1. Close browser context and signaling WebSocket first so freshServer shuts down immediately.
    await ctx.close();
    for (const close of wsCleanup.reverse()) await close();
    if (client) await Promise.race([client.closed, new Promise((r) => setTimeout(r, 1000))]);
    // 2. Stop freshServer so it drops outbound keep-alive connections to recorder/media stand-ins.
    await server.stop();
    // 3. Stop recorder and media stand-ins.
    for (const close of closing.reverse()) await close();
  }
});

test("an administrator audits interactive OAuth authorizations and workspace password sign-ins in Admin › Reporting › Audit and investigation and Trends", async ({ browser }) => {
  test.setTimeout(150_000);
  const server = await freshServer(`${CORE},files,drive`, "off", { WORKSPACE_TESTING: "1" });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const signInCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const signInPage = await signInCtx.newPage();
  try {
    // 1. Create the administrator account (ada@example.com) with a password on the isolated server.
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).or(page.getByRole("heading", { name: "Workspace starter pack" })).first()).toBeVisible({ timeout: 60_000 });

    // 2. Ordinary workspace password sign-in attempts in a fresh browser session: one failure, then one success.
    const wrongPassword = "wrong-audit-secret-password-987654";
    const realPassword = "copper lantern orchard river";
    await signInPage.goto(`${server.origin}/#/files`);
    await expect(signInPage.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 30_000 });
    await signInPage.getByLabel("Email", { exact: true }).fill("ada@example.com");
    await signInPage.getByRole("button", { name: "Next", exact: true }).click();
    const passwordInput = signInPage.getByLabel("Enter your password", { exact: true });
    const usePasswordButton = signInPage.getByRole("button", { name: "Enter your password", exact: true });
    await expect(passwordInput.or(usePasswordButton).first()).toBeVisible({ timeout: 15_000 });
    if (await usePasswordButton.isVisible()) await usePasswordButton.click();
    await expect(passwordInput).toBeVisible();

    await passwordInput.fill(wrongPassword);
    await signInPage.getByRole("button", { name: "Next", exact: true }).click();
    await expect(signInPage.getByRole("alert")).toBeVisible({ timeout: 15_000 });

    await passwordInput.fill(realPassword);
    await signInPage.getByRole("button", { name: "Next", exact: true }).click();
    await expect(signInPage.getByRole("button", { name: /^Account: Ada Lovelace/ })).toBeVisible({ timeout: 30_000 });

    // 3. Interactive OAuth authorization (/oauth/consent) and PKCE token exchange (/oauth/token).
    const callback = "http://127.0.0.1:53997/callback";
    const regRes = await page.request.post(`${server.origin}/workspace-api/oauth/register`, {
      data: { client_name: "Audit OAuth Client", redirect_uris: [callback] },
    });
    expect(regRes.status()).toBe(201);
    const registered = (await regRes.json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: callback,
      scope: "read write",
      state: "audit-oauth-state",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    await page.route(`${callback}**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "Connected." }));
    await page.goto(`${server.origin}/workspace-api/oauth/authorize?${query}`);
    await page.getByRole("button", { name: /^Allow everything these permissions cover / }).click();
    await page.waitForURL(`${callback}**`);
    const authCode = new URL(page.url()).searchParams.get("code")!;
    expect(authCode).toBeTruthy();

    const tokenRes = await page.request.post(`${server.origin}/workspace-api/oauth/token`, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registered.client_id,
        code: authCode,
        redirect_uri: callback,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status()).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token?: string };
    expect(tokens.access_token).toBeTruthy();

    const secrets = [
      wrongPassword,
      realPassword,
      verifier,
      authCode,
      tokens.access_token,
      ...(tokens.refresh_token ? [tokens.refresh_token] : []),
    ];

    // 4. Open Admin › Reporting › Audit and investigation in Chrome and verify OAuth & password sign-in records.
    await page.goto(`${server.origin}/#/admin`);
    await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Audit and investigation", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Audit and investigation", exact: true })).toBeVisible();

    const kindSelect = page.getByLabel("Kind", { exact: true });
    const searchInput = page.getByRole("textbox", { name: "Search", exact: true });
    const table = page.getByRole("table", { name: "Audit and investigation" });

    await kindSelect.selectOption("identity.");
    await expect(table.locator("code", { hasText: "identity.oauth.consent" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.locator("code", { hasText: "identity.oauth.token" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.locator("code", { hasText: "identity.signin.password" }).first()).toBeVisible({ timeout: 15_000 });

    // Filter to OAuth authorizations, inspect consent record, and export CSV with zero secrets exposed.
    await searchInput.fill("identity.oauth.");
    await expect(table.locator("code", { hasText: "identity.oauth.consent" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.locator("code", { hasText: "identity.oauth.token" }).first()).toBeVisible({ timeout: 15_000 });
    await table.getByRole("row").filter({ hasText: "identity.oauth.consent" }).first().getByRole("button", { name: "Inspect" }).click();
    const consentDetail = page.getByRole("dialog", { name: "identity.oauth.consent" });
    await expect(consentDetail).toBeVisible();
    await expect(consentDetail).toContainText("Done");
    const consentText = await consentDetail.textContent();
    for (const secret of secrets) expect(consentText).not.toContain(secret);
    await consentDetail.getByRole("button", { name: "Close" }).click();

    const [oauthCsv] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV" }).click(),
    ]);
    const oauthCsvContent = await readFile(await oauthCsv.path(), "utf8");
    expect(oauthCsvContent).toContain("identity.oauth.consent");
    expect(oauthCsvContent).toContain("identity.oauth.token");
    for (const secret of secrets) expect(oauthCsvContent).not.toContain(secret);

    // Filter to password sign-in attempts: verify both failure ("Not signed in") and success ("Done") + CSV export.
    await searchInput.fill("identity.signin.password");
    await expect(table.getByRole("row").filter({ hasText: "identity.signin.password" }).filter({ hasText: "Not signed in" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.getByRole("row").filter({ hasText: "identity.signin.password" }).filter({ hasText: "Done" }).first()).toBeVisible({ timeout: 15_000 });

    const [signInCsv] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV" }).click(),
    ]);
    const signInCsvContent = await readFile(await signInCsv.path(), "utf8");
    expect(signInCsvContent).toContain("identity.signin.password");
    expect(signInCsvContent).toContain("unauthenticated");
    expect(signInCsvContent).toContain("done");
    for (const secret of secrets) expect(signInCsvContent).not.toContain(secret);

    // 5. Verify Admin › Reporting › Reports › Trends reflects workspace sign-ins and failed sign-ins.
    // Populate organization to 10 active non-guest members so Part S.1 minimum group size (default 10) displays aggregate trends.
    const cohortCsv = ["email,name,role", ...Array.from({ length: 9 }, (_, i) => `trends-cohort-${i + 1}@example.com,Trends Member ${i + 1},member`)].join("\n");
    const cohortRes = await page.request.post(`${server.origin}/workspace-api/capabilities/organization.member.import.csv`, {
      headers: { origin: server.origin },
      data: { csv: cohortCsv, dryRun: false },
    });
    expect(cohortRes.ok(), await cohortRes.text()).toBe(true);
    await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Reports", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
    const metrics = page.locator(".rp-metric");
    const signInsText = await metrics.filter({ hasText: /^Sign-ins/ }).locator(".rp-metric-value").textContent();
    const failedSignInsText = await metrics.filter({ hasText: /^Failed sign-ins/ }).locator(".rp-metric-value").textContent();
    expect(Number(signInsText)).toBeGreaterThanOrEqual(1);
    expect(Number(failedSignInsText)).toBeGreaterThanOrEqual(1);
  } finally {
    await signInCtx.close();
    await ctx.close();
    await server.stop();
  }
});
