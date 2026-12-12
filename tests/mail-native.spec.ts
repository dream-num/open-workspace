import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { discoverMailBinary, waitForNativeMailTest } from "../apps/server/bin/mail.mjs";

const ALICE = "alice@openworkspace.test";
const BOB = "bob@openworkspace.test";
const SUPPORT = "support@openworkspace.test";
const DOMAIN = "openworkspace.test";

async function freePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  srv.close();
  await once(srv, "close");
  return port;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child) return;
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit").catch(() => {});
  child.kill("SIGTERM");
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function waitForHttpReady(url: string, child: ChildProcess, label: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "not ready";
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} exited prematurely (${child.signalCode ?? child.exitCode})`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await delay(150);
  }
  throw new Error(`${label} did not become ready at ${url}: ${lastError}`);
}

async function nativeReq<T>(endpoint: string, secret: string, path: string, method = "GET", json?: unknown): Promise<T> {
  const res = await fetch(`${endpoint}${path}`, {
    method,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${secret}`,
      "x-workspace-id": "default",
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Native HTTP ${res.status} ${path}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

interface IsolatedStack {
  webOrigin: string;
  apiOrigin: string;
  nativeEndpoint: string;
  nativeSecret: string;
  stop: () => Promise<void>;
}

async function startIsolatedStack(): Promise<IsolatedStack> {
  const bin = await discoverMailBinary();
  if (!bin) {
    throw new Error("open-workspace-mail binary not found. Build it with `cd services/mail && cargo build --bin open-workspace-mail`.");
  }

  const dataDir = mkdtempSync(join(tmpdir(), "ow-pw-mail-native-"));
  const oidcPort = await freePort();
  const apiPort = await freePort();
  const webPort = await freePort();
  const nativePort = await freePort();
  const smtpPort = await freePort();
  const subPort = await freePort();
  const imapPort = await freePort();
  const popPort = await freePort();

  const oidcOrigin = `http://127.0.0.1:${oidcPort}`;
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const webOrigin = `http://127.0.0.1:${webPort}`;
  const nativeEndpoint = `http://127.0.0.1:${nativePort}`;
  const nativeSecret = `pw-native-secret-${randomBytes(8).toString("hex")}`;

  const envNoProxy = {
    ...process.env,
    NO_PROXY: [process.env.NO_PROXY, "127.0.0.1", "localhost", "::1"].filter(Boolean).join(","),
    no_proxy: [process.env.no_proxy, "127.0.0.1", "localhost", "::1"].filter(Boolean).join(","),
  };

  let oidc: ChildProcess | undefined;
  let apiProc: ChildProcess | undefined;
  let webProc: ChildProcess | undefined;
  let nativeProc: ChildProcess | undefined;

  const stop = async () => {
    await Promise.all([
      stopChild(nativeProc),
      stopChild(webProc),
      stopChild(apiProc),
      stopChild(oidc),
    ]);
    rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    oidc = spawn(process.execPath, ["tests/support/oidc-provider.mjs"], {
      env: { ...envNoProxy, PORT: String(oidcPort), CLIENT_ID: "workspace", CLIENT_SECRET: "only-for-tests" },
      stdio: "ignore",
    });
    await waitForHttpReady(`${oidcOrigin}/.well-known/openid-configuration`, oidc, "oidc-provider");

    const apiEnv = {
      ...envNoProxy,
      PORT: String(apiPort),
      WORKSPACE_DATA: dataDir,
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER_INTERVAL: "200",
      WORKSPACE_AUTH: "accounts",
      WORKSPACE_URL: webOrigin,
      WORKSPACE_SITES_ORIGIN: `http://localhost:${apiPort}`,
      WORKSPACE_OIDC_ISSUER: oidcOrigin,
      WORKSPACE_OIDC_CLIENT_ID: "workspace",
      WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests",
      WORKSPACE_OIDC_NAME: "Test directory",
      WORKSPACE_OIDC_DOMAINS: "example.com",
      WORKSPACE_MAIL_ENGINE: "native",
      WORKSPACE_MAIL_INTERNAL_SECRET: nativeSecret,
    };

    execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "apps/api/src/first-administrator.ts", "hedy@example.com"],
      { env: apiEnv, stdio: "ignore" },
    );

    apiProc = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "apps/api/src/main.ts"],
      { env: apiEnv, stdio: "ignore" },
    );
    await waitForHttpReady(`${apiOrigin}/workspace-api/server`, apiProc, "apps/api");

    webProc = spawn(
      process.execPath,
      ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"],
      { env: { ...envNoProxy, WORKSPACE_SERVER: apiOrigin }, stdio: "ignore" },
    );
    await waitForHttpReady(webOrigin, webProc, "vite preview");

    nativeProc = spawn(bin, ["--mode", "standalone", "--test"], {
      env: {
        ...envNoProxy,
        WORKSPACE_DATA: dataDir,
        WORKSPACE_DATABASE: "sqlite",
        WORKSPACE_DATABASE_URL: join(dataDir, "workspace.sqlite"),
        WORKSPACE_STORAGE: "local",
        WORKSPACE_MAIL_ENDPOINT: nativeEndpoint,
        WORKSPACE_MAIL_INTERNAL_SECRET: nativeSecret,
        WORKSPACE_MAIL_GATEWAY_URL: apiOrigin,
        WORKSPACE_MAIL_SMTP_BIND: `127.0.0.1:${smtpPort}`,
        WORKSPACE_MAIL_SUBMISSION_BIND: `127.0.0.1:${subPort}`,
        WORKSPACE_MAIL_IMAP_BIND: `127.0.0.1:${imapPort}`,
        WORKSPACE_MAIL_POP_BIND: `127.0.0.1:${popPort}`,
        WORKSPACE_TESTING: "1",
      },
      stdio: "ignore",
    });
    await waitForNativeMailTest(nativeProc, { endpoint: nativeEndpoint, port: nativePort, secret: nativeSecret });

    await nativeReq(nativeEndpoint, nativeSecret, "/internal/v1/domains", "POST", { workspaceId: "default", domain: DOMAIN });
    await nativeReq(nativeEndpoint, nativeSecret, "/internal/v1/mailboxes", "POST", {
      workspaceId: "default",
      address: ALICE,
      kind: "personal",
      displayName: "Alice",
    });
    await nativeReq(nativeEndpoint, nativeSecret, "/internal/v1/mailboxes", "POST", {
      workspaceId: "default",
      address: BOB,
      kind: "personal",
      displayName: "Bob",
    });

    return { webOrigin, apiOrigin, nativeEndpoint, nativeSecret, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

function makeHelpers(webOrigin: string) {
  const api = (path: string) => `${webOrigin}/workspace-api/${path}`;
  const visit = async (page: Page, route: string) => {
    await page.goto("about:blank");
    await page.goto(`${webOrigin}/${route}`);
  };
  const call = async <T>(page: Page, id: string, input: object = {}): Promise<T> => {
    const response = await page.request.post(api(`capabilities/${id}`), { data: input });
    expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
    return response.json() as Promise<T>;
  };
  const signInAs = async (page: Page, person: string) => {
    await page.request.post(api("sign-out"));
    await visit(page, "#/files");
    await page.getByRole("link", { name: "Continue with Test directory" }).click();
    await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
    await page.getByRole("link", { name: person, exact: true }).click();
    await expect(page.getByRole("button", { name: new RegExp(`^Account: ${person}`) })).toBeVisible();
  };
  const sessionUserId = async (page: Page): Promise<string> => {
    const response = await page.request.get(api("session"));
    expect(response.ok()).toBe(true);
    const session = (await response.json()) as { principal: { user: { id: string } } };
    return session.principal.user.id;
  };
  const prepare = async (browser: Browser, ...people: string[]): Promise<[Page, ...Page[]]> => {
    const adaName = "Ada Lovelace";
    const ada = await browser.newPage();
    const hedy = await browser.newPage();
    const pages: [Page, ...Page[]] = [hedy];
    try {
      await signInAs(ada, adaName);
      await signInAs(hedy, "Hedy Lamarr");
      expect((await hedy.request.put(api("session/workspace"), { data: { workspace: "default" } })).ok()).toBe(true);
      await call(hedy, "organization.organization.update", { joinPolicy: "anyone" });
      for (const person of people) {
        const page = person === adaName ? ada : await browser.newPage();
        pages.push(page);
        if (page !== ada) await signInAs(page, person);
        expect((await page.request.put(api("session/workspace"), { data: { workspace: "default" } })).ok()).toBe(true);
      }
      return pages;
    } catch (err) {
      await Promise.all(pages.map((p) => p.close()));
      throw err;
    } finally {
      if (!pages.includes(ada)) await ada.close();
    }
  };
  return { api, visit, call, sessionUserId, prepare };
}

async function setOrgSetting(callFn: <T>(page: Page, id: string, input?: object) => Promise<T>, page: Page, key: string, value: unknown) {
  const settings = await callFn<{ key: string; own?: { version: number } }[]>(page, "admin.setting.list", { scope: "organization" });
  await callFn(page, "admin.setting.change", {
    key,
    value,
    expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0,
  });
}

async function switchMailbox(page: Page, from: string, to: string) {
  await page.getByRole("button", { name: `Mailbox: ${from}` }).click();
  const menu = page.getByRole("menu", { name: "Mailboxes" });
  await expect(menu.getByRole("menuitemradio", { name: new RegExp(from.replace(/[.@]/g, "\\$&")) })).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("menuitemradio", { name: new RegExp(to.replace(/[.@]/g, "\\$&")) }).click();
  await expect(page.getByRole("button", { name: `Mailbox: ${to}` })).toBeVisible();
}

test("Native open-workspace-mail: Admin test, Web Mail compose/shared, and App Password create/revoke in Chrome", async ({ browser }) => {
  const bin = await discoverMailBinary();
  test.skip(!bin && !process.env.WORKSPACE_TEST_REQUIRE_MAIL, "Build services/mail (pnpm build:engines) to exercise native mail browser E2E.");
  test.setTimeout(120_000);
  const stack = await startIsolatedStack();
  const { api, visit, call, sessionUserId, prepare } = makeHelpers(stack.webOrigin);
  const accounts = await prepare(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, ada, grace] = accounts;
  const adaId = await sessionUserId(ada);
  const graceId = await sessionUserId(grace);

  try {
    // 1. Point the isolated accounts API server at the spawned native open-workspace-mail test daemon.
    await setOrgSetting(call, admin, "mail.native.mode", "test");
    await setOrgSetting(call, admin, "mail.native.url", stack.nativeEndpoint);
    await setOrgSetting(call, admin, "mail.native.secret", stack.nativeSecret);

    // 2. Verify Admin > Apps > Mail shows Local test running and passes all 5 live connection checks.
    await visit(admin, "#/admin/p/mail.settings");
    const status = admin.getByRole("region", { name: "Status" });
    await expect(status).toContainText("Local test running");
    await status.getByRole("button", { name: "Test the connection" }).click();
    const results = status.getByRole("list", { name: "Results of the connection test" });
    await expect(results).toBeVisible({ timeout: 15_000 });
    await expect(results).not.toContainText("Failed");
    await expect(results.getByText("Passed")).toHaveCount(5);

    // 3. Bind Alice -> Ada, Bob -> Grace, and create a shared support@ mailbox (Ada sendAs, Grace read-only).
    await call(admin, "mail.admin.binding.set", { user: adaId, address: ALICE, bound: true });
    await call(admin, "mail.admin.binding.set", { user: graceId, address: BOB, bound: true });
    await call(admin, "mail.shared.create", { address: SUPPORT, name: "Support" });
    await call(admin, "mail.shared.member.set", { mailbox: SUPPORT, user: adaId, read: true, sendAs: true, manage: false });
    await call(admin, "mail.shared.member.set", { mailbox: SUPPORT, user: graceId, read: true, sendAs: false, manage: false });

    // 4. Ada composes and sends a message to Bob in Chrome Web Mail.
    const subject = `Native WebMail ${randomUUID().slice(0, 8)}`;
    await visit(ada, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    await expect(ada.getByRole("button", { name: `Mailbox: ${ALICE}` })).toBeVisible();
    await ada.getByRole("button", { name: "Compose" }).click();
    const composer = ada.locator(".ml-composer");
    await composer.getByRole("textbox", { name: "To", exact: true }).fill(BOB);
    await composer.getByPlaceholder("Subject").fill(subject);
    await composer.getByRole("textbox", { name: "Message", exact: true }).fill("Hello from native open-workspace-mail!");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(ada.getByRole("button", { name: "Undo", exact: true })).toBeVisible();

    // Wait for Undo Send window to settle and verify Grace sees the message in her Web Mail inbox.
    await visit(grace, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    const graceInbox = grace.getByRole("list", { name: "Messages" });
    await expect(graceInbox).toContainText(subject, { timeout: 25_000 });
    await graceInbox.getByRole("link", { name: new RegExp(subject) }).click();
    await expect(grace.getByText("Hello from native open-workspace-mail!")).toBeVisible();

    // 5. Shared mailbox permissions in Chrome Web Mail: Bob asks support@, Ada replies as support@, Grace is read-only.
    const supportSubj = `Native Support ${randomUUID().slice(0, 8)}`;
    await call(grace, "mail.message.send", {
      mailbox: BOB,
      to: [SUPPORT],
      subject: supportSubj,
      text: "Please check native shared mailbox.",
    });

    await switchMailbox(ada, ALICE, SUPPORT);
    await expect(ada).toHaveURL(/#\/mail\/support%40openworkspace\.test\/inbox$/);
    const adaSupportList = ada.getByRole("list", { name: "Messages" });
    await expect(adaSupportList).toContainText(supportSubj, { timeout: 15_000 });
    await adaSupportList.getByRole("link", { name: new RegExp(supportSubj) }).click();
    await ada.getByRole("button", { name: "Reply", exact: true }).click();
    const replyDialog = ada.getByRole("dialog", { name: `Re: ${supportSubj}` });
    await expect(replyDialog.locator("output")).toHaveText(`Support <${SUPPORT}>`);
    await replyDialog.getByRole("textbox", { name: "Message" }).fill("Handled via native engine.");
    await replyDialog.getByRole("button", { name: "Send", exact: true }).click();
    await expect(ada.getByRole("region", { name: `Message from ${SUPPORT}` })).toContainText("Handled via native engine.", { timeout: 35_000 });

    await switchMailbox(grace, BOB, SUPPORT);
    const graceSupportList = grace.getByRole("list", { name: "Messages" });
    await expect(graceSupportList).toContainText(supportSubj, { timeout: 15_000 });
    await graceSupportList.getByRole("link", { name: new RegExp(supportSubj) }).click();
    await expect(grace.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
    await expect(grace.getByText("You may read this mailbox, not send as it.").first()).toBeVisible();

    // 6. Client Access & App Password create + one-time secret + revoke in Chrome UI.
    await switchMailbox(ada, SUPPORT, ALICE);
    await ada.getByRole("button", { name: "Mail settings" }).click();
    await ada.getByRole("button", { name: "POP & IMAP client setup" }).click();
    const accessDialog = ada.getByRole("dialog", { name: "POP & IMAP client setup" });
    await expect(accessDialog.getByRole("region", { name: "IMAP (incoming mail)" })).toContainText("Allowed");
    await expect(accessDialog.getByRole("region", { name: "Application passwords" })).toBeVisible();

    await accessDialog.getByLabel("Client or device label").fill("Playwright Thunderbird");
    await accessDialog.getByRole("button", { name: "Create password" }).click();
    const secretBanner = accessDialog.locator(".ml-access-secret");
    await expect(secretBanner).toContainText("Copy this application password now");
    const secretCode = await secretBanner.locator("code").innerText();
    expect(secretCode).toMatch(/^owap_/);

    // Close and reopen: one-time secret is no longer shown, only masked prefix remains.
    await accessDialog.getByRole("button", { name: "Dismiss" }).click();
    await expect(accessDialog).toHaveCount(0);
    await ada.getByRole("button", { name: "Mail settings" }).click();
    await ada.getByRole("button", { name: "POP & IMAP client setup" }).click();
    await expect(accessDialog.locator(".ml-access-secret")).toHaveCount(0);
    const appPwList = accessDialog.locator(".ml-access-app-list");
    await expect(appPwList).toContainText("Playwright Thunderbird");
    await expect(appPwList).toContainText(`Prefix: ${secretCode.slice(0, 13)}`);

    // Revoke in UI and confirm removal + backend revocation state.
    await appPwList.getByRole("button", { name: "Revoke" }).click();
    await expect(accessDialog.getByText("No application passwords have been created.")).toBeVisible();
    const listed = await call<{ name: string; revokedAt?: number }[]>(ada, "mail.app.password.list");
    expect(listed.some((item) => item.name === "Playwright Thunderbird" && !item.revokedAt)).toBe(false);

    await accessDialog.getByRole("button", { name: "Dismiss" }).click();
    const refusedSend = await grace.request.post(api("capabilities/mail.message.send"), {
      data: { mailbox: SUPPORT, to: [ALICE], subject: "Blocked", text: "nope" },
    });
    expect(refusedSend.status()).toBe(403);
  } finally {
    await Promise.all(accounts.map((p) => p.close())).catch(() => {});
    await stack.stop();
  }
});
