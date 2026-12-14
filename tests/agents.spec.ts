import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { api, closeAccounts, PAGE, prepareAccounts, remove, visit, organizationName } from "./support/accounts";
import { cli, installCli, signInCli } from "./support/cli";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * "MCP / CLI settings" (X7, AGF-016, AGT-12): the page in the account menu gives the address an assistant
 * without a shell is given, the scopes it asks for, the command line, and the way to My agents. The address
 * lists the core tools; the assistant signs in once and makes a document.
 */

type Tool = { name: string };
const mcp = async (request: APIRequestContext, address: string, method: string, params: object, headers: Record<string, string> = {}) =>
  (await request.post(address, { headers: { Accept: "application/json, text/event-stream", ...headers }, data: { jsonrpc: "2.0", id: 1, method, params } })).json();

async function listTools(page: (cursor?: string) => Promise<{ tools: Tool[]; nextCursor?: string }>) {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const result = await page(cursor);
    tools.push(...result.tools);
    cursor = result.nextCursor;
  } while (cursor);
  return tools;
}

async function openConnect(page: Page) {
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.locator(".account-panel").getByRole("link", { name: "MCP / CLI settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "MCP / CLI settings", level: 1 })).toBeVisible();
}

test.describe("a workspace of one's own", () => {
  test.beforeEach(startEmpty);

  test("compares the connection controls with personal Settings at both reference widths", async ({ page }) => {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await page.goto("/#/settings");
      const settings = page.locator(".lr-settings");
      await expect(settings.locator("form")).toBeVisible();
      const reference = await settings.evaluate(panel => ({
        width: panel.getBoundingClientRect().width, heading: getComputedStyle(panel.querySelector("h1")!).fontSize,
        sidePadding: getComputedStyle(panel).paddingInlineStart,
      }));
      await test.info().attach(`personal-settings-${width}.png`, { body: await settings.screenshot(), contentType: "image/png" });
      await openConnect(page);
      const card = page.locator(".ca-card").first();
      const examples = card.locator("summary");
      await examples.hover();
      await examples.focus();
      await examples.press("Enter");
      await expect(card.getByLabel("VS Code · .vscode/mcp.json", { exact: true })).toBeVisible();
      const connection = await page.locator(".ca-page").evaluate(panel => ({
        width: panel.getBoundingClientRect().width, heading: getComputedStyle(panel.querySelector("h1")!).fontSize,
        sidePadding: getComputedStyle(panel).paddingInlineStart,
      }));
      expect(connection.sidePadding).toBe(reference.sidePadding);
      await test.info().attach(`connect-client-examples-${width}.png`, { body: await card.screenshot(), contentType: "image/png" });
      await test.info().attach(`settings-comparison-${width}.json`, { body: JSON.stringify({ reference, connection }), contentType: "application/json" });
    }
  });

  test("the page gives the address, the tools it lists and the command line; the address lists the core tools and makes a document (AGT-12)", async ({ page, request }) => {
    await page.goto("/");
    await openConnect(page);
    const address = page.getByLabel("Address", { exact: true });
    await expect(address).toHaveText(/^http:\/\/127\.0\.0\.1:\d+\/workspace-api\/mcp$/);
    await expect(page.getByText("assistants on this computer connect without signing in", { exact: false })).toBeVisible();
    await page.getByLabel("Every tool").check();
    await expect(address).toHaveText(/\/workspace-api\/mcp\?toolsets=all$/);
    await page.getByLabel("The core tools: files, documents and sheets (recommended)").check();
    await expect(page.getByText("pnpm install --frozen-lockfile", { exact: false })).toBeVisible();
    await expect(page.getByText("The command line is not on the public registry yet.", { exact: false })).toBeVisible();
    await expect(page.getByLabel("Sign in from a copy of the repository", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Skills", { exact: true })).toHaveText(`WORKSPACE_SERVER=${new URL(page.url()).origin} pnpm cli skills get core`);
    await expect(page.getByText("This workspace has no accounts, so no app holds a token for it.")).toBeVisible();

    // The address as copied, reached on the server itself: the core tools, and a document made.
    for (const dimensions of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(dimensions);
      await expect(page.locator("html")).toHaveAttribute("data-form-factor", dimensions.width === 390 ? "mobile" : "desktop");
      const box = await page.locator(".ca-page").evaluate((panel) => {
        const card = panel.querySelector(".ca-card")!;
        const title = panel.querySelector("h1")!;
        const style = getComputedStyle(card);
        const heading = getComputedStyle(title);
        const row = getComputedStyle(panel.querySelector(".ca-row")!);
        return { width: innerWidth, content: document.documentElement.scrollWidth, card: Math.round(card.getBoundingClientRect().width),
          rowPadding: row.padding, radius: style.borderRadius, border: style.borderTopColor, type: heading.fontFamily, size: heading.fontSize, lineHeight: heading.lineHeight };
      });
      expect(box.content).toBeLessThanOrEqual(box.width + 1);
      await test.info().attach(`connection-${dimensions.width}.json`, { body: JSON.stringify(box), contentType: "application/json" });
    }
    await page.getByText("Client configuration examples", { exact: true }).click();
    const example = page.getByLabel("VS Code · .vscode/mcp.json", { exact: true });
    await expect(example).toBeVisible();
    const selectedAddress = await address.textContent();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy VS Code · .vscode/mcp.json" }).click();
    expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(await example.innerText());
    const vscode = JSON.parse(await example.innerText());
    expect(vscode.servers.workspace).toEqual({ type: "http", url: selectedAddress });
    await expect(page.getByLabel("Claude Code · terminal", { exact: true })).toHaveText(`claude mcp add --transport http workspace '${selectedAddress}'`);
    const path = new URL(await address.textContent() ?? "").pathname;
    const tools = await listTools(async (cursor) => (await mcp(request, `${SERVER}${path}`, "tools/list", { cursor })).result);
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["drive_file_list", "office_document_create", "office_sheet_write", "workspace_skills_get"]));
    expect(tools.some((tool) => tool.name.startsWith("automation_"))).toBe(false);
    const made = await mcp(request, `${SERVER}${path}`, "tools/call", { name: "office_document_create", arguments: { kind: "doc", name: "Made by an assistant" } });
    expect(made.result.isError, made.result.content[0].text).toBeFalsy();
    await page.goto("/#/files");
    await expect(page.getByText("Made by an assistant", { exact: true }).first()).toBeVisible();
  });
});

test.describe("a workspace with accounts", () => {
  let accounts: Page[];
  test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
  test.afterAll(async () => { await closeAccounts(accounts ?? []); });

  test("the suggested CLI login reads the server's skill and cannot create a folder (AGF-016)", async () => {
    const [, grace] = accounts;
    await visit(grace, "#/files");
    await openConnect(grace);
    const command = await grace.getByLabel("Sign in from a copy of the repository", { exact: true }).innerText();
    expect(command).toBe(`pnpm cli login --server ${PAGE} --scope read`);
    const home = mkdtempSync(join(tmpdir(), "workspace-read-only-"));
    try {
      installCli(home);
      await signInCli(home, grace, undefined, command.split(" ").slice(2));
      const skill = cli(home, "skills", "get", "core");
      expect(await skill.ended, skill.errors()).toBe(0);
      expect(skill.output()).toContain("ows drive file list");
      const write = cli(home, "call", "drive.folder.create", JSON.stringify({ name: "Read-only terminal" }));
      expect(await write.ended).toBe(4);
      expect(write.errors()).toContain("forbidden");
      expect(await cli(home, "logout").ended).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Grace copies the address into a chat app, signs in once, and it lists the core tools and makes her a document (AGT-12)", async () => {
    test.setTimeout(120_000);
    const [, grace] = accounts;
    await visit(grace, "#/files");
    await openConnect(grace);
    const address = await grace.getByLabel("Address", { exact: true }).textContent();
    expect(address).toBe(`${PAGE}/workspace-api/mcp`);
    await expect(grace.getByLabel("Skills", { exact: true })).toHaveText("pnpm cli skills get core");
    await expect(grace.getByRole("list", { name: "What it asks for" })).toContainText("read");

    // The chat app has no shell: it registers, and sends Grace to sign in once and allow it.
    const callback = "http://127.0.0.1:53998/callback";
    const registered = await (await grace.request.post(api("oauth/register"), { data: { client_name: `Chat app ${Date.now()}`, redirect_uris: [callback] } })).json() as { client_id: string; client_name: string };
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code", client_id: registered.client_id, redirect_uri: callback, scope: "read write", state: "s",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    await grace.route(`${callback}**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "Connected." }));
    await grace.goto(`${PAGE}/workspace-api/oauth/authorize?${query}`);
    await grace.getByRole("button", { name: /^Allow everything these permissions cover / }).click();
    await grace.waitForURL(`${callback}**`);
    const code = new URL(grace.url()).searchParams.get("code")!;
    const tokens = await (await grace.request.post(api("oauth/token"), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({ grant_type: "authorization_code", client_id: registered.client_id, code, redirect_uri: callback, code_verifier: verifier }).toString(),
    })).json() as { access_token: string };
    const as = { Authorization: `Bearer ${tokens.access_token}` };

    const client = new Client({ name: "chat-client", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(address!), { requestInit: { headers: as } }));
    let createdId: string;
    try {
      const tools = await listTools((cursor) => client.listTools({ cursor }));
      expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["drive_file_list", "office_document_create"]));
      expect(tools.some((tool) => tool.name.startsWith("automation_"))).toBe(false);
      const made = await client.callTool({ name: "office_document_create", arguments: { kind: "doc", name: "Notes from the chat app" } });
      expect(made.isError).toBeFalsy();
      const content = made.content as { type: string; text: string }[];
      expect(content[0].type).toBe("text");
      createdId = (JSON.parse(content[0].text) as { id: string }).id;
    } finally { await client.close(); }

    // The page keeps the choice of tools at both widths, and sends her to My agents for what the app may do.
    await visit(grace, "#/files");
    await openConnect(grace);
    const allTools = grace.getByLabel("Every tool");
    await allTools.check();
    for (const width of [1440, 390]) {
      await grace.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await expect(grace.locator("html")).toHaveAttribute("data-form-factor", width === 390 ? "mobile" : "desktop");
      await expect(allTools).toBeChecked();
    }
    await grace.getByRole("link", { name: "Open My agents", exact: true }).click();
    await expect(grace.getByRole("heading", { name: "My agents", level: 1 })).toBeVisible();
    // My agents lists the app with what it may do, at both widths, and disconnects it.
    const connected = grace.getByRole("region", { name: registered.client_name, exact: true });
    await expect(connected.getByText("Everything your account can do, within read and write", { exact: true })).toBeVisible();
    const disconnect = connected.getByRole("button", { name: `Disconnect ${registered.client_name} in ${await organizationName(grace)}`, exact: true });
    await disconnect.focus();
    for (const width of [1440, 390]) {
      await grace.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await expect(disconnect).toBeFocused();
      await test.info().attach(`connected-app-${width}.png`, { body: await connected.screenshot(), contentType: "image/png" });
    }
    await disconnect.click();
    await expect(connected).toHaveCount(0);
    expect((await grace.request.post(address!, { headers: { Accept: "application/json, text/event-stream", ...as }, data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } })).status()).toBe(401);
    await remove(grace, createdId);
  });
});
