import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * BP30 Document management end-to-end acceptance scenarios (DOCM-AT-01 to DOCM-AT-04):
 * - DOCM-AT-01: Administrator control over document creation in Admin, Drive New menu & ProductHome
 * - DOCM-AT-02: Organization-defined classification labels & fields in Admin and Drive inspector/filter
 * - DOCM-AT-03: Default branded documents and themes in Admin and new Docs, Sheets & Slides
 * - DOCM-AT-04: Organization template gallery in Admin, ProductHome Organization templates tab & Drive
 */

async function resetCreationSettings(admin: Page) {
  const settings = await call<{ key: string; own?: { value?: unknown; version: number } }[]>(admin, "admin.setting.list", { scope: "organization" });
  for (const key of ["files.allowFileCreation", "files.allowedCreationKinds"]) {
    const entry = settings.find((item) => item.key === key);
    if (entry?.own && entry.own.value !== undefined) {
      await call(admin, "admin.setting.change", { key, expectedVersion: entry.own.version });
    }
  }
}

async function resetBrandingDefaults(admin: Page) {
  await call(admin, "office.branding.defaults.set", {
    enabled: false, useOrgBrand: true, fontFamily: "inherit", accentColor: "inherit", headerText: "inherit", slideTheme: "light", sheetHeaderStyle: true,
  });
}

test("DOCM-AT-01: an administrator restricts document creation in Admin and disallowed creation actions are disabled with reason in Drive and product home", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  try {
    await resetCreationSettings(hedy);

    // Step 1: Administrator opens Admin › Apps › Drive (files settings) and narrows allowed creation kinds to sheet and folder.
    await visit(hedy, "#/admin/files");
    await expect(hedy.getByRole("heading", { level: 1 })).toBeVisible();
    const kindsRow = hedy.getByRole("region", { name: "Allowed file kinds for creation" });
    await expect(kindsRow).toBeVisible();
    await kindsRow.getByRole("button", { name: "Change" }).click();
    const kindsInput = kindsRow.getByRole("textbox", { name: "Allowed file kinds for creation" });
    await kindsInput.fill("sheet, folder");
    await kindsRow.getByRole("button", { name: "Save" }).click();
    await expect(hedy.getByText(/sheet, folder/)).toBeVisible();

    // Step 2: Member opens Drive and clicks New — Docs and File upload are disabled with the policy reason, while Sheets stays enabled.
    await visit(grace, "#/files");
    await grace.getByRole("button", { name: "New", exact: true }).click();
    const docsMenuItem = grace.getByRole("menuitem", { name: "Docs", exact: true });
    await expect(docsMenuItem).toBeDisabled();
    await expect(docsMenuItem).toHaveAttribute("title", /turned off creating new Docs/i);
    const uploadMenuItem = grace.getByRole("menuitem", { name: "File upload", exact: true });
    await expect(uploadMenuItem).toBeDisabled();
    await expect(uploadMenuItem).toHaveAttribute("title", /turned off creating new File upload/i);
    const sheetsMenuItem = grace.getByRole("menuitem", { name: "Sheets", exact: true });
    await expect(sheetsMenuItem).toBeEnabled();

    // Step 3: Member opens Docs home page — Blank document and templates are disabled with reason banner.
    await visit(grace, "#/doc");
    await expect(grace.locator(".ph-policy-note")).toContainText(/turned off creating new Docs/i);
    await expect(grace.locator(".ph-template").first()).toBeDisabled();
    await expect(grace.locator(".ph-template").first()).toHaveAttribute("title", /turned off creating new Docs/i);
  } finally {
    await resetCreationSettings(hedy).catch(() => undefined);
    await closeAccounts(pages);
  }
});

test("DOCM-AT-02: an administrator defines a classification label in Admin, an editor attaches typed fields in Drive, and filtering by label narrows the file list", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const labelName = `Sensitivity ${Date.now()}`;
  try {
    await resetCreationSettings(hedy);

    // Step 1: Administrator creates a classification label in Admin › Apps › Classification labels.
    await visit(hedy, "#/admin/p/drive.labels");
    await expect(hedy.getByRole("heading", { name: "Classification labels", level: 1 })).toBeVisible();
    await hedy.getByLabel("Label name").fill(labelName);
    await hedy.getByLabel("Description").fill("Confidentiality tier");
    await hedy.getByLabel("Badge color").selectOption("red");
    await hedy.getByPlaceholder("Field name").first().fill("Tier");
    await hedy.getByLabel("Field type").first().selectOption("selection");
    await hedy.getByLabel("Required").first().check();
    await hedy.getByLabel("Selection options").first().fill("Public, Confidential");
    await hedy.getByRole("button", { name: "Create label" }).click();
    await expect(hedy.getByText("Classification label created.")).toBeVisible();
    await expect(hedy.getByRole("table", { name: "Classification labels" })).toContainText(labelName);

    // Step 2: Member creates two documents in Drive so filtering is unambiguous.
    const labeledName = `Board Plan ${Date.now()}`;
    const unlabeledName = `Scratch Notes ${Date.now()}`;
    await call(grace, "office.document.create", { kind: "doc", name: labeledName, text: "Board plan content" });
    await call(grace, "office.document.create", { kind: "doc", name: unlabeledName, text: "Scratch content" });

    // Step 3: Member opens File information for Board Plan, attaches the label with Tier = Confidential.
    await visit(grace, "#/files");
    await expect(grace.getByText(labeledName)).toBeVisible();
    await expect(grace.getByText(unlabeledName)).toBeVisible();
    const row = grace.locator(".dr-item", { hasText: labeledName }).first();
    await row.getByRole("button", { name: `Actions for ${labeledName}` }).click();
    await grace.getByRole("menuitem", { name: "File information" }).click();
    const dialog = grace.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Attach or edit label").selectOption({ label: labelName });
    await dialog.getByLabel("Tier").selectOption({ label: "Confidential" });
    await dialog.getByRole("button", { name: "Save label" }).click();
    await expect(dialog.getByText("Label saved.")).toBeVisible();
    await expect(dialog.locator("dd").filter({ hasText: "Confidential" })).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // Step 4: Badge appears on the labeled file, and filtering by the Label chip shows only the labeled file.
    await expect(grace.locator(".dr-item", { hasText: labeledName }).first().locator(".dr-label-chip")).toContainText(labelName);
    const clearSelection = grace.getByRole("button", { name: "Clear selection" });
    if (await clearSelection.isVisible()) await clearSelection.click();
    await grace.getByRole("button", { name: "Label", exact: true }).click();
    await grace.getByRole("menuitemradio", { name: labelName }).click();
    await expect(grace.getByText(labeledName)).toBeVisible();
    await expect(grace.getByText(unlabeledName)).toHaveCount(0);
  } finally {
    await closeAccounts(pages);
  }
});

test("DOCM-AT-03: an administrator enables default branded documents and themes in Admin and new Docs, Sheets and Slides receive them automatically", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  try {
    await resetCreationSettings(hedy);
    await resetBrandingDefaults(hedy);

    // Step 1: Administrator configures defaults through the separate Document branding page.
    await visit(hedy, "#/admin/p/office.document-management");
    await expect(hedy.getByRole("heading", { name: "Template library", level: 1 })).toBeVisible();
    await expect(hedy.getByLabel("Default font family")).toHaveCount(0);
    await hedy.getByRole("link", { name: "Document branding", exact: true }).click();
    await expect(hedy).toHaveURL(/#\/admin\/p\/office\.document-branding$/);
    await expect(hedy.getByRole("heading", { name: "Document branding", level: 1 })).toBeVisible();
    await expect(hedy.getByRole("button", { name: "Add templates" })).toHaveCount(0);
    await hedy.getByLabel("Apply branded document defaults automatically").check();
    await hedy.getByLabel("Default font family").selectOption("Georgia");
    await hedy.getByLabel("Primary accent color").fill("#0b5c4a");
    await hedy.getByLabel("Default document header text").fill("Northstar Official");
    await hedy.getByLabel("Default slide theme").selectOption("tinted");
    await hedy.getByRole("button", { name: "Save branding defaults" }).click();
    await expect(hedy.getByText("Default branded document settings saved.")).toBeVisible();
    await expect(hedy.getByText(/Font: Georgia · Accent: #0b5c4a · Header: Northstar Official/)).toBeVisible();

    // Step 2: Member creates a new Doc from Docs home page and verifies the collaboration snapshot has the branded defaults.
    await visit(grace, "#/doc");
    await grace.locator(".ph-template").first().click();
    await expect(grace.getByRole("menubar")).toBeVisible({ timeout: 60_000 });
    const docId = new URL(grace.url()).hash.split("/").at(-1)!;
    await expect.poll(async () => {
      const raw = await call<string>(grace, "drive.file.read", { id: docId });
      try {
        const snap = JSON.parse(raw);
        return snap?.documentStyle?.textStyle?.ff === "Georgia"
          && snap?.customProperties?.brandAccentColor?.value === "#0b5c4a"
          && String(snap?.headers?.["brand-header"]?.body?.dataStream ?? "").includes("Northstar Official");
      } catch {
        return false;
      }
    }, { timeout: 20_000 }).toBe(true);

    // Step 3: Creating a Sheet and Slide also automatically applies the branded defaults.
    const sheet = await call<{ id: string }>(grace, "office.document.create", { kind: "sheet", name: `Branded Sheet ${Date.now()}`, rows: [["Metric", "Value"], ["ARR", 1200]] });
    const sheetSnap = JSON.parse(await call<string>(grace, "drive.file.read", { id: sheet.id }));
    expect(sheetSnap.defaultStyle.ff).toBe("Georgia");
    expect(sheetSnap.sheets[sheetSnap.sheetOrder[0]].tabColor).toBe("#0b5c4a");
    expect(sheetSnap.styles["brand-header"].bg.rgb).toBe("#0b5c4a");

    const slide = await call<{ id: string }>(grace, "office.document.create", { kind: "slide", name: `Branded Slide ${Date.now()}` });
    const slideSnap = JSON.parse(await call<string>(grace, "drive.file.read", { id: slide.id }));
    expect(slideSnap.theme.colorScheme.acc1).toBe("#0b5c4a");
    expect(slideSnap.theme.fontScheme.heading).toBe("Georgia");
    expect(slideSnap.slides[slideSnap.slideOrder[0]].headerFooter.header.text).toBe("Northstar Official");
  } finally {
    await resetBrandingDefaults(hedy).catch(() => undefined);
    await closeAccounts(pages);
  }
});

test("DOCM-AT-04: an administrator publishes an organization template and a member creates a new document from the Organization templates gallery", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const tplTitle = `Launch Brief ${Date.now()}`;
  try {
    await resetCreationSettings(hedy);

    // Step 1: Administrator publishes an organization template in Admin › Apps › Template library.
    await visit(hedy, "#/admin/p/office.document-management");
    await expect(hedy.getByRole("heading", { name: "Organization template gallery", level: 2 })).toBeVisible();
    await hedy.getByRole("button", { name: "Add templates" }).click();
    await hedy.getByLabel("Template title").fill(tplTitle);
    await hedy.getByLabel("Document kind").selectOption("doc");
    await hedy.getByRole("textbox", { name: "Category", exact: true }).fill("Product");
    await hedy.getByLabel("Description").fill("Standard launch brief template");
    await hedy.getByLabel("Starter content (optional)").fill("# Launch Brief\nExecutive summary for the upcoming launch.");
    await hedy.getByRole("button", { name: "Publish template" }).click();
    await expect(hedy.getByText("Organization template published.")).toBeVisible();
    const gallery = hedy.getByRole("table", { name: "Organization template gallery" });
    await expect(gallery.getByRole("row").nth(1)).toContainText(tplTitle);

    // Step 2: Member opens Docs home page, switches to Organization templates tab, and clicks the published template.
    await visit(grace, "#/doc");
    await grace.getByRole("tab", { name: /Organization templates/ }).click();
    const templateCard = grace.getByRole("button", { name: new RegExp(tplTitle) });
    await expect(templateCard).toBeVisible();
    await templateCard.click();

    // Step 3: Editor opens with the template's content in a newly created document.
    await expect(grace.getByRole("menubar")).toBeVisible({ timeout: 60_000 });
    const createdId = new URL(grace.url()).hash.split("/").at(-1)!;
    const text = await call<string>(grace, "office.doc.read", { id: createdId });
    expect(text).toContain("Launch Brief");
    expect(text).toContain("Executive summary for the upcoming launch.");
  } finally {
    await closeAccounts(pages);
  }
});
