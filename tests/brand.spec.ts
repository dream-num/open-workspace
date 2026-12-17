import { expect, test, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { crc32, deflateSync } from "node:zlib";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * The brand example of EXT-10 (U4): a company makes the workspace its own by configuration, with no code. An
 * administrator sets its name, logo, mark, color, font, corner shape and navigation links in Admin › Account › Brand,
 * with the page wearing the changes as a preview; a color text cannot be read in is refused with its contrast; an SVG
 * with active content is refused; and everyone in the organization then sees the brand in every app's header and in the apps launcher.
 * The same over HTTP and MCP, on both databases, is apps/api/src/brand.test.ts.
 */

/** A real PNG of one invented color, made here: no company's mark is test data. */
function png(width: number, height: number, [red, green, blue]: [number, number, number] = [11, 92, 74]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

interface Settings { parts: Record<string, { own: unknown; version: number }> }
/** Takes the organization's brand off again, so that the other tests on this server find the workspace as it was. */
async function unbrand(administrator: Page) {
  const { parts } = await call<Settings>(administrator, "admin.brand.settings.get");
  const changes = Object.fromEntries(Object.entries(parts).filter(([, part]) => part.own !== null)
    .map(([name, part]) => [name, { expectedVersion: part.version }]));
  if (Object.keys(changes).length) await call(administrator, "admin.brand.update", { changes });
}
/** A token of the interface as the page has it now. */
const token = (page: Page, name: string) => page.evaluate((property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(), name);

test("EXT-10 an administrator makes the workspace the company's own in Admin › Brand, and everyone in the organization sees it", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const visitor = await browser.newPage();
  try {
    await unbrand(hedy);
    // Before: the interface's own color, and no mark of the organization's in the header.
    await visit(grace, "#/files");
    await expect(grace.getByRole("button", { name: /^Account: Grace Hopper/ })).toBeVisible();
    expect(await token(grace, "--ow-palette-primary-600")).toBe("#0b57d0");
    await expect(grace.getByRole("img", { name: "Northstar Freight" })).toHaveCount(0);

    // Step 1. The administrator opens Admin › Account › Brand.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Account", "Brand");
    await expect(hedy.getByRole("heading", { name: "Brand", level: 1 })).toBeVisible();
    const preview = hedy.getByRole("region", { name: "Preview" });
    const sample = preview.getByText("Button", { exact: true });
    const save = hedy.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    await hedy.getByRole("textbox", { name: "Brand name", exact: true }).fill("Northstar Freight");
    await expect(preview.getByText("Northstar Freight")).toBeVisible();

    await hedy.getByRole("textbox", { name: "Product name", exact: true }).fill("Northstar Portal");

    // Step 2. A color text cannot be read in is measured and cannot be saved; the page offers the nearest shade that can.
    const color = hedy.getByRole("textbox", { name: "Brand color", exact: true });
    await color.fill("#ffcc00");
    await expect(hedy.getByText(/^Text in this color cannot be read on its light tint: 1\.\d\d to 1, and text needs 4\.5 to 1\.$/)).toBeVisible();
    await expect(save).toBeDisabled();
    await hedy.getByRole("button", { name: /^Use #[0-9a-f]{6}$/ }).click();
    await expect(hedy.getByText(/^Readable: 4\.\d\d to 1 as text on its light tint/)).toBeVisible();
    await expect(save).toBeEnabled();
    await color.fill("teal");
    await expect(hedy.getByText("Write the color as #rrggbb, such as #0b5c4a.")).toBeVisible();
    await expect(save).toBeDisabled();

    // Step 3. The company's own color, a font and a shape: the page wears them before anything is saved.
    await color.fill("#0b5c4a");
    await expect(hedy.getByText(/^Readable: 6\.\d\d to 1 as text on its light tint and 7\.\d\d to 1 under white text\. Text needs 4\.5 to 1\.$/)).toBeVisible();
    await expect(sample).toHaveCSS("background-color", "rgb(11, 92, 74)");
    await hedy.getByRole("combobox", { name: "Font", exact: true }).selectOption("serif");
    await hedy.getByRole("combobox", { name: "Corner shape", exact: true }).selectOption("square");
    const pack = hedy.getByRole("combobox", { name: "Sound pack", exact: true });
    await expect(pack).toHaveValue("crystal");
    await pack.selectOption("rhodes");
    for (const name of ["Preview ringtone", "Preview join", "Preview voice"]) {
      await hedy.getByRole("button", { name, exact: true }).click();
    }
    await expect(hedy.locator("html")).toHaveAttribute("data-sound", "rhodes");
    await pack.selectOption("marimba");
    await expect(sample).toHaveCSS("border-top-left-radius", "0px");
    await expect(sample).toHaveCSS("font-family", /ui-serif/);
    // Nobody else sees a draft.
    expect((await call<{ color: string | null }>(grace, "admin.brand.get")).color).toBeNull();

    // Step 4. A link to the company's own system, and Save.
    await hedy.getByRole("button", { name: "Add a link", exact: true }).click();
    await hedy.getByRole("textbox", { name: "Label of link 1", exact: true }).fill("Intranet");
    await expect(save).toBeDisabled();
    await hedy.getByRole("textbox", { name: "Address of link 1", exact: true }).fill("https://intranet.northstar.example/");
    await save.click();
    await expect(hedy.getByText("Brand saved.")).toBeVisible();
    await expect(save).toBeDisabled();

    // Step 5. Both themes share one set of images across the header, compact mark, sign-in and tab.
    const upload = async (label: string, color: string) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1081" height="1081"><circle cx="540" cy="540" r="500" fill="${color}"/></svg>`;
      await hedy.getByLabel(`${label} picture`, { exact: true }).setInputFiles({ name: "icon.svg", mimeType: "image/svg+xml", buffer: Buffer.from(svg) });
      const current = hedy.getByRole("img", { name: `Current ${label.toLowerCase()}`, exact: true });
      await expect(current).toBeVisible();
      return (await current.getAttribute("src"))!;
    };
    const advanced = hedy.locator("summary").filter({ hasText: "Advanced settings" });
    await expect(hedy.getByLabel("Browser tab icon picture")).toBeHidden();
    const light = await upload("Light theme logo", "navy");
    const dark = await upload("Dark theme logo", "yellow");
    const header = grace.getByRole("img", { name: "Northstar Freight" });
    await grace.emulateMedia({ colorScheme: "light" });
    await visit(grace, "#/files");
    await expect(header).toHaveAttribute("src", light);
    await expect(grace.locator('link[rel="icon"]')).toHaveAttribute("href", light);
    await grace.setViewportSize({ width: 390, height: 844 });
    await grace.emulateMedia({ colorScheme: "dark" });
    await expect(header).toHaveAttribute("src", dark);
    await expect(grace.locator('link[rel="icon"]')).toHaveAttribute("href", dark);
    await grace.setViewportSize({ width: 1440, height: 900 });
    await grace.emulateMedia({ colorScheme: "light" });

    const icon = visitor.locator('link[rel="icon"]');
    const signIn = visitor.locator(".sign-in-brand img");
    await visitor.emulateMedia({ colorScheme: "light" });
    await visit(visitor, "#/files");
    await expect(signIn).toHaveAttribute("src", /brand\/sign-in\/sharedLogo\//);
    await expect(icon).toHaveAttribute("href", (await signIn.getAttribute("src"))!);
    await visitor.emulateMedia({ colorScheme: "dark" });
    await expect(signIn).toHaveAttribute("src", /brand\/sign-in\/sharedLogoDark\//);
    await expect(icon).toHaveAttribute("href", (await signIn.getAttribute("src"))!);

    // A tab override leaves the sign-in logo alone. Removing it immediately restores the shared image.
    await advanced.click();
    const tab = await upload("Browser tab icon", "red");
    await expect(advanced).toContainText("1 override");
    const adminIcon = hedy.locator('link[rel="icon"]');
    await expect(adminIcon).toHaveAttribute("href", tab);
    await visitor.reload();
    await expect(icon).toHaveAttribute("href", /brand\/sign-in\/favicon\//);
    await expect(signIn).toHaveAttribute("src", /brand\/sign-in\/sharedLogoDark\//);
    await hedy.getByRole("button", { name: "Remove browser tab icon" }).click();
    await expect(adminIcon).toHaveAttribute("href", light);
    await expect(advanced).not.toContainText("override");

    // Each location can also have its own image. A script in an SVG is refused.
    await hedy.getByLabel("Header logo picture", { exact: true }).setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: png(160, 48) });
    await expect(hedy.getByRole("img", { name: "Current header logo" })).toBeVisible();
    await hedy.getByLabel("Compact mark picture", { exact: true }).setInputFiles({
      name: "mark.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>'),
    });
    await expect(hedy.getByRole("alert")).toContainText("static SVG without scripts");
    await expect(hedy.getByRole("img", { name: "Current compact mark" })).toHaveCount(0);
    await hedy.getByLabel("Compact mark picture", { exact: true }).setInputFiles({ name: "mark.png", mimeType: "image/png", buffer: png(48, 48, [122, 31, 162]) });
    await expect(hedy.getByRole("img", { name: "Current compact mark" })).toBeVisible();

    await upload("Browser tab icon", "green");
    await upload("Sign-in logo", "black");
    await upload("Dark theme sign-in logo", "white");
    await upload("Dark theme header logo", "orange");
    await upload("Dark theme compact mark", "purple");
    await expect(advanced).toContainText("7 overrides");
    await visitor.emulateMedia({ colorScheme: "light" });
    await visit(visitor, "#/files");
    await expect(visitor).toHaveTitle("Sign in - Northstar Portal");
    await expect(visitor.getByText("Northstar Portal", { exact: true })).toBeVisible();
    await expect(icon).toHaveAttribute("href", /brand\/sign-in\/favicon\/.*\.png$/);
    await expect(signIn).toHaveAttribute("src", /brand\/sign-in\/signInLogo\//);
    await expect.poll(() => signIn.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(132);
    await visitor.emulateMedia({ colorScheme: "dark" });
    await expect(signIn).toHaveAttribute("src", /brand\/sign-in\/signInLogoDark\//);
    await expect(icon).toHaveAttribute("href", /brand\/sign-in\/favicon\//);

    await visitor.locator('.sign-in-foot button[lang="zh-CN"]').click();
    await expect(visitor).toHaveTitle("登录 - Northstar Portal");
    await expect(visitor.getByText("以继续使用 Northstar Portal")).toBeVisible();
    await visitor.locator('.sign-in-foot button[lang="en-US"]').click();
    await expect(visitor).toHaveTitle("Sign in - Northstar Portal");

    // Step 6. Someone else in the organization opens Drive: the company's logo is in the header, from the workspace's
    // own address, and the interface is in its color, font and shape.
    await visit(grace, "#/files");
    const logo = grace.getByRole("img", { name: "Northstar Freight" });
    await expect(logo).toBeVisible();
    expect(await logo.getAttribute("src")).toMatch(/^\/workspace-api\/brand\/images\/[0-9a-f]{64}\.png$/);
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(160);
    await expect(grace).toHaveTitle(/Northstar Portal$/);
    await expect(grace.locator('link[rel="icon"]')).toHaveAttribute("href", /brand\/images\/.*\.png$/);
    await grace.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(132);
    await grace.emulateMedia({ colorScheme: "light" });
    await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(160);
    expect(await token(grace, "--ow-palette-primary-600")).toBe("#0b5c4a");
    await expect(grace.locator("html")).toHaveAttribute("data-shape", "square");
    await expect(grace.locator("html")).toHaveAttribute("data-font", "serif");
    await expect(grace.locator("html")).toHaveAttribute("data-sound", "marimba");
    // The picture is an image and nothing a browser would run, for the organization's people alone.
    const served = await grace.request.get(new URL((await logo.getAttribute("src"))!, grace.url()).toString());
    expect(served.headers()["content-type"]).toBe("image/png");
    expect(served.headers()["x-content-type-options"]).toBe("nosniff");
    expect(served.headers()["content-security-policy"]).toBe("default-src 'none'; sandbox");

    // Step 7. The company's link stands under the apps in the launcher, and opens beside the workspace.
    await grace.getByLabel("Apps").click();
    const link = grace.getByRole("group", { name: "Northstar Freight" }).getByRole("link", { name: "Intranet", exact: true });
    await expect(link).toHaveAttribute("href", "https://intranet.northstar.example/");
    await expect(link).toHaveAttribute("target", "_blank");
    await grace.keyboard.press("Escape");
    // A member reads the brand and changes nothing of it.
    expect((await grace.request.post(api("capabilities/admin.brand.update"), { data: { changes: { name: { value: "Mine", expectedVersion: 1 } } } })).status()).toBe(403);

    // Step 8. On a phone the header has no room for the logo: the small mark stands there.
    await hedy.setViewportSize({ width: 390, height: 844 });
    await visit(hedy, "#/admin");
    const mark = hedy.getByRole("img", { name: "Northstar Freight" });
    await expect(mark).toBeVisible();
    await expect.poll(() => mark.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(48);
    await hedy.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => mark.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(132);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // Step 9. The brand taken off again: the interface is its own.
    await unbrand(hedy);
    await visitor.reload();
    await expect(visitor).toHaveTitle("Sign in - Open Workspace");
    await expect(visitor.locator(".sign-in-brand use")).toBeVisible();
    await expect(icon).toHaveAttribute("href", /favicon\.svg/);
    await visit(grace, "#/files");
    await expect(grace.getByRole("button", { name: /^Account: Grace Hopper/ })).toBeVisible();
    await expect(grace.getByRole("img", { name: "Northstar Freight" })).toHaveCount(0);
    expect(await token(grace, "--ow-palette-primary-600")).toBe("#0b57d0");
    await expect(grace.locator("html")).not.toHaveAttribute("data-shape", "square");
    await expect(grace.locator("html")).toHaveAttribute("data-sound", "crystal");
  } finally {
    await unbrand(hedy).catch(() => undefined);
    await closeAccounts([...pages, visitor]);
  }
});
