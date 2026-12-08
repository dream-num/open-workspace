import { deflateSync } from "node:zlib";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { firstDayInbox } from "./support/first-day-inbox";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

/*
 * End-to-end Chrome verification of Shared Drive Governance, Controlled Publishing,
 * multi-approver k/N Request Quorums, clickable PersonChip triggers, and horizontal PersonCard actions:
 *
 * 1. Admin/Manager creates a Shared Drive and configures Governance in TeamDriveDialog:
 *    - Automatic access audience = All organization members (read-only viewer),
 *    - Controlled publishing enabled with N = 2 designated leaders (Manager 1 + Manager 2) and auto-lock read-only.
 * 2. Member updates their own Personal signature (bio) and raster PNG avatar via AccountPanel,
 *    creates "Q4 Budget Template", triggers "Publish to shared drive" (PublishToDriveModal), and submits.
 * 3. Manager 1 opens #/requests, clicks the requester's PersonChip (Avatar + Name) to open PersonCard,
 *    verifying Avatar, Name, Personal Signature (bio), Organization Name, Department, Email, and
 *    horizontal module-registered actions (Message [Chat], Send email [Mail], Schedule [Calendar]);
 *    Manager 1 approves -> UI updates live to 1 / 2 with Manager 1's clickable PersonChip.
 * 4. Manager 2 opens #/requests, sees 1 / 2 and Manager 1's clickable PersonChip, approves -> reaches 2 / 2
 *    -> published document appears locked read-only inside the Shared Drive.
 * 5. Clicking "Send email" on PersonCard navigates to Mail (#/mail) and opens Compose pre-addressed with the person's email.
 */

const MEMBER_PASSWORD = "meadow lantern river stone";
const GOVERNANCE_MODULES = `${CORE},files,drive,office,exchange,covers,features,chat,mail,calendar,approvals`;

/** Builds a valid 24x24 solid-blue PNG buffer so browser canvas cropping & magic-byte validation both succeed. */
function makeSolidPng(width = 24, height = 24): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([26, 115, 232]))]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function capabilityCaller(page: Page, origin: string) {
  return async <T = unknown>(id: string, data: object = {}): Promise<T> => {
    const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, {
      data,
      headers: { origin },
    });
    expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
    return response.json() as Promise<T>;
  };
}

async function joinInvitedMember(
  browser: Browser,
  inviteLink: string,
  displayName: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(inviteLink, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Your name").fill(displayName);
  const usePassword = page.getByRole("button", { name: "Use a password instead" });
  if (await usePassword.isVisible()) await usePassword.click();
  await page.getByLabel("Create a password").fill(MEMBER_PASSWORD);
  await page.getByLabel("Confirm", { exact: true }).fill(MEMBER_PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: `Welcome, ${displayName}` })).toBeVisible({ timeout: 25_000 });
  return { context, page };
}

test("Shared Drive governance UI, controlled publishing N=2 quorum, clickable PersonChip & horizontal PersonCard actions, and Send email pre-addressed compose", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const server = await freshServer(GOVERNANCE_MODULES, "embedded");
  const mail = await firstDayInbox();
  const contexts: BrowserContext[] = [];

  try {
    const adminCall = capabilityCaller(page, server.origin);

    // Bootstrap workspace administrator ("Ada Lovelace", org "Analytical Engines").
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue with Clean Slate" }).click();
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible({ timeout: 20_000 });

    // Configure local JMAP test mail provider so Mail compose opens with a real bound mailbox.
    for (const [key, value] of [
      ["mail.stalwart.mode", "test"],
      ["mail.stalwart.url", mail.url],
      ["mail.stalwart.secret", mail.secret],
    ] as const) {
      await adminCall("admin.setting.change", { key, value, expectedVersion: 0 });
    }

    // Create Finance department and invite Member (Clara) + Manager 1 (Morgan) + Manager 2 (Nadia).
    const financeDept = await adminCall<{ id: string }>("organization.department.create", { name: "Finance" });
    const claraInvite = await adminCall<{ link: string }>("organization.invitation.create", {
      email: "clara@example.com",
      primaryDepartmentId: financeDept.id,
      link: true,
    });
    const morganInvite = await adminCall<{ link: string }>("organization.invitation.create", {
      email: "morgan@example.com",
      primaryDepartmentId: financeDept.id,
      link: true,
    });
    const nadiaInvite = await adminCall<{ link: string }>("organization.invitation.create", {
      email: "nadia@example.com",
      primaryDepartmentId: financeDept.id,
      link: true,
    });

    const clara = await joinInvitedMember(browser, claraInvite.link, "Clara Oswald");
    contexts.push(clara.context);
    const morgan = await joinInvitedMember(browser, morganInvite.link, "Morgan Ellis");
    contexts.push(morgan.context);
    const nadia = await joinInvitedMember(browser, nadiaInvite.link, "Nadia Park");
    contexts.push(nadia.context);

    // Bind a test mailbox to Manager 1 (Morgan) so clicking "Send email" opens Mail compose pre-addressed.
    const members = await adminCall<{ userId: string; email?: string }[]>("organization.member.list");
    const morganUserId = members.find((m) => m.email === "morgan@example.com")?.userId;
    expect(morganUserId).toBeTruthy();
    await adminCall("mail.admin.binding.set", {
      user: morganUserId!,
      address: "alice@openworkspace.test",
      bound: true,
    });

    // 1. Admin creates Shared Drive "Finance Templates" and configures Governance in TeamDriveDialog.
    await page.goto(`${server.origin}/#/projects`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: "New shared drive", exact: true }).click();
    const createDialog = page.getByRole("dialog", { name: "New shared drive" });
    await expect(createDialog).toBeVisible();
    await createDialog.getByRole("textbox").fill("Finance Templates");
    await createDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Finance Templates" })).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Manage members", exact: true }).click();
    const tdDialog = page.locator(".td-dialog");
    await expect(tdDialog).toBeVisible({ timeout: 15_000 });
    await tdDialog.getByRole("button", { name: "Shared drive settings", exact: true }).click();

    const govSection = tdDialog.getByRole("region", { name: "Organization governance & approvals" });
    await expect(govSection).toBeVisible({ timeout: 15_000 });

    // Default audience = All organization members (read-only viewer).
    await govSection.getByLabel("Automatic access audience").selectOption("members");
    await expect(govSection.getByLabel("Default role")).toHaveValue("viewer");

    // Enable controlled publishing with N = 2 approvals, auto-lock read-only, designated leaders = Morgan + Nadia.
    await govSection.getByLabel("Allow members to submit drafts for publishing").check();
    await govSection.getByLabel("Publish approver source").selectOption("designated");
    await govSection.getByLabel("Required publish approvals (N)").fill("2");

    const leaderPicker = govSection.getByRole("combobox", { name: "Designated leaders" });
    await leaderPicker.click();
    await leaderPicker.fill("Morgan");
    await page.getByRole("option", { name: /Morgan Ellis/ }).click();
    await expect(govSection.locator(".td-gov-approver-pill", { hasText: "Morgan Ellis" })).toBeVisible();

    await leaderPicker.click();
    await leaderPicker.fill("Nadia");
    await page.getByRole("option", { name: /Nadia Park/ }).click();
    await expect(govSection.locator(".td-gov-approver-pill", { hasText: "Nadia Park" })).toBeVisible();

    await expect(govSection.getByLabel("Lock published files read-only automatically")).toBeChecked();
    await govSection.getByRole("button", { name: "Save governance", exact: true }).click();
    await expect(govSection.getByRole("status")).toContainText("Governance settings saved.");
    await tdDialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(tdDialog).toHaveCount(0);

    // 2. Clara updates Personal signature (bio) & Avatar via AccountPanel, creates "Q4 Budget Template", and submits via PublishToDriveModal.
    const claraBio = "FP&A Lead · Quarterly Forecasting & Budgets";
    const claraCall = capabilityCaller(clara.page, server.origin);
    await clara.page.goto(`${server.origin}/#/files`, { waitUntil: "domcontentloaded" });
    await clara.page.getByRole("button", { name: /^Account: Clara Oswald/ }).click();
    await clara.page.getByRole("button", { name: "Edit profile", exact: true }).click();
    const editRegion = clara.page.getByRole("region", { name: "Edit profile" });
    await expect(editRegion).toBeVisible();
    await expect(editRegion.getByLabel("Display name")).toHaveValue("Clara Oswald", { timeout: 15_000 });

    await editRegion.locator('input[type="file"][aria-label="Upload photo"]').setInputFiles({
      name: "clara-avatar.png",
      mimeType: "image/png",
      buffer: makeSolidPng(24, 24),
    });
    const uploadedAvatar = editRegion.locator('img.avatar[src*="/workspace-api/identity/avatar/"]');
    await expect(uploadedAvatar).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => uploadedAvatar.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

    await editRegion.getByLabel("Personal signature").fill(claraBio);
    const saveProfileBtn = editRegion.getByRole("button", { name: "Save", exact: true });
    await saveProfileBtn.click();
    await expect(saveProfileBtn).toBeDisabled({ timeout: 15_000 });
    await expect(editRegion.getByLabel("Personal signature")).toHaveValue(claraBio);
    await clara.page.locator(".account-panel .account-close").click();

    await claraCall("office.document.create", {
      kind: "doc",
      name: "Q4 Budget Template",
      text: "FY27 Q4 Budget Allocation Guidelines",
    });
    await clara.page.reload({ waitUntil: "domcontentloaded" });
    await expect(clara.page.locator('.dr-item[aria-label="Q4 Budget Template"]')).toBeVisible({ timeout: 20_000 });

    await clara.page.getByRole("button", { name: "Actions for Q4 Budget Template" }).click();
    await clara.page.getByRole("menuitem", { name: "Publish to shared drive", exact: true }).click();

    const publishModal = clara.page.getByRole("dialog", { name: "Publish to shared drive" });
    await expect(publishModal).toBeVisible();
    await expect(publishModal.getByLabel("Target shared drive")).toContainText("Finance Templates");
    await expect(publishModal).toContainText("Requires 2 distinct approvals before publishing.");
    await expect(publishModal).toContainText("Published files are locked read-only automatically.");
    await publishModal.getByLabel("Publish note or summary (optional)").fill("Q4 corporate budget release");
    await publishModal.getByRole("button", { name: "Submit for publishing", exact: true }).click();
    await expect(publishModal.getByRole("status")).toContainText("Submitted for approval (0 / 2 approvals)");
    await expect(publishModal.getByRole("status")).toContainText("Target shared drive: Finance Templates");
    await publishModal.getByRole("button", { name: "Close", exact: true }).click();
    await expect(publishModal).toHaveCount(0);

    // 3. Manager 1 (Morgan) opens #/requests, inspects Clara's PersonChip & PersonCard (bio, org, dept, email, horizontal actions), and approves (0/2 -> 1/2).
    await morgan.page.goto(`${server.origin}/#/requests`, { waitUntil: "domcontentloaded" });
    const morganQueue = morgan.page.getByRole("list", { name: "Waiting for your decision" });
    await expect(morganQueue).toBeVisible({ timeout: 20_000 });
    const morganRow = morganQueue.locator("li").filter({ hasText: "Clara Oswald" }).first();
    await expect(morganRow).toContainText("Approvals: 0 / 2");

    const requesterChip = morganRow.locator(".pc-chip").filter({ hasText: "Clara Oswald" }).first();
    await expect(requesterChip).toBeVisible();
    const chipAvatar = requesterChip.locator("img.pp-avatar");
    await expect(chipAvatar).toHaveAttribute("src", /\/workspace-api\/identity\/avatar\//);
    await expect.poll(async () => chipAvatar.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

    await requesterChip.locator(".pc-trigger").click();
    const claraCard = morgan.page.getByRole("dialog", { name: "Clara Oswald" });
    await expect(claraCard).toBeVisible({ timeout: 15_000 });

    const cardAvatar = claraCard.locator(".pc-head img.pp-avatar");
    await expect(cardAvatar).toBeVisible();
    await expect(cardAvatar).toHaveAttribute("src", /\/workspace-api\/identity\/avatar\//);
    await expect.poll(async () => cardAvatar.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
    await expect(claraCard.locator(".pc-name")).toHaveText("Clara Oswald");
    await expect(claraCard.locator(".pc-bio")).toHaveText(claraBio);
    await expect(claraCard.locator(".pc-facts")).toContainText("Organization: Analytical Engines");
    await expect(claraCard.locator(".pc-facts")).toContainText("Department: /Finance");
    await expect(claraCard).toContainText("clara@example.com");

    // Verify module-registered horizontal action buttons: Message (Chat), Send email (Mail), Schedule (Calendar).
    const msgBtn = claraCard.getByRole("button", { name: "Message", exact: true });
    const mailBtn = claraCard.getByRole("button", { name: "Send email", exact: true });
    const calBtn = claraCard.getByRole("button", { name: "Schedule", exact: true });
    await expect(msgBtn).toBeVisible();
    await expect(mailBtn).toBeVisible();
    await expect(calBtn).toBeVisible();

    const actionsContainer = claraCard.locator(".pc-actions");
    await expect(actionsContainer).toHaveCSS("display", "flex");
    await expect(actionsContainer).toHaveCSS("flex-direction", "row");
    const msgBox = (await msgBtn.boundingBox())!;
    const mailBox = (await mailBtn.boundingBox())!;
    expect(mailBox.x).toBeGreaterThan(msgBox.x);
    expect(Math.abs(mailBox.y - msgBox.y)).toBeLessThan(6);

    await morgan.page.keyboard.press("Escape");
    await expect(claraCard).toHaveCount(0);

    // Morgan opens the request detail and approves -> UI updates to 1 / 2 with Morgan's clickable PersonChip.
    await morganRow.locator('a[href^="#/requests/"]').first().click();
    await expect(morgan.page).toHaveURL(/#\/requests\/.+/, { timeout: 15_000 });
    const requestUrl = morgan.page.url();
    await expect(morgan.page.locator(".rq-quorum")).toContainText("Approvals: 0 / 2");
    await morgan.page.getByRole("button", { name: "Allow this once" }).click();

    await expect(morgan.page.locator(".rq-state")).toContainText("Waiting for a decision", { timeout: 15_000 });
    await expect(morgan.page.locator(".rq-quorum")).toContainText("Approvals: 1 / 2");
    await expect(morgan.page.locator(".rq-quorum .pc-chip", { hasText: "Morgan Ellis" })).toBeVisible();
    await expect(morgan.page.getByRole("button", { name: "Allow this once" })).toHaveCount(0);

    // 4. Manager 2 (Nadia) opens #/requests, sees 1 / 2 and Morgan's clickable PersonChip, approves -> reaches 2 / 2.
    await nadia.page.goto(`${server.origin}/#/requests`, { waitUntil: "domcontentloaded" });
    const nadiaQueue = nadia.page.getByRole("list", { name: "Waiting for your decision" });
    await expect(nadiaQueue).toBeVisible({ timeout: 20_000 });
    const nadiaRow = nadiaQueue.locator("li").filter({ hasText: "Clara Oswald" }).first();
    await expect(nadiaRow).toContainText("Approvals: 1 / 2");

    const morganVoteChip = nadiaRow.locator(".rq-approvers .pc-chip", { hasText: "Morgan Ellis" });
    await expect(morganVoteChip).toBeVisible();
    await morganVoteChip.locator(".pc-trigger").click();
    const morganCard = nadia.page.getByRole("dialog", { name: "Morgan Ellis" });
    await expect(morganCard).toBeVisible({ timeout: 15_000 });
    await expect(morganCard).toContainText("morgan@example.com");
    await nadia.page.keyboard.press("Escape");
    await expect(morganCard).toHaveCount(0);

    await nadiaRow.locator('a[href^="#/requests/"]').first().click();
    await expect(nadia.page.locator(".rq-quorum")).toContainText("Approvals: 1 / 2");
    await expect(nadia.page.locator(".rq-quorum .pc-chip", { hasText: "Morgan Ellis" })).toBeVisible();
    await nadia.page.getByRole("button", { name: "Allow this once" }).click();

    await expect(nadia.page.locator(".rq-state")).toContainText("Approved", { timeout: 15_000 });
    await expect(nadia.page.locator(".rq-quorum")).toContainText("Approvals: 2 / 2");
    await expect(nadia.page.locator(".rq-quorum .pc-chip", { hasText: "Morgan Ellis" })).toBeVisible();
    await expect(nadia.page.locator(".rq-quorum .pc-chip", { hasText: "Nadia Park" })).toBeVisible();

    // Verify published document appears locked read-only inside "Finance Templates" Shared Drive!
    await clara.page.goto(`${server.origin}/#/projects`, { waitUntil: "domcontentloaded" });
    const sharedDriveItem = clara.page.locator('.dr-item[aria-label="Finance Templates"]');
    await expect(sharedDriveItem).toBeVisible({ timeout: 20_000 });
    await sharedDriveItem.dblclick();
    await expect(clara.page.getByRole("heading", { name: "Finance Templates" })).toBeVisible({ timeout: 20_000 });
    await clara.page.getByRole("radio", { name: "List layout", exact: true }).click();

    const publishedRow = clara.page.getByRole("row", { name: "Q4 Budget Template" });
    await expect(publishedRow).toBeVisible({ timeout: 20_000 });
    await expect(publishedRow.locator(".dr-lock-badge")).toHaveText("Locked");
    await publishedRow.hover();
    await expect(publishedRow.getByRole("button", { name: "Rename", exact: true })).toBeDisabled();

    // Confirm server-side read-only viewer role & lock on the published copy in Finance Templates.
    const drives = await claraCall<{ id: string; name: string }[]>("drive.drive.list");
    const financeDrive = drives.find((d) => d.name === "Finance Templates");
    expect(financeDrive).toBeTruthy();
    const publishedFiles = await claraCall<{ id: string; name: string; role: string; lock?: { locked: boolean; lockReason?: string } }[]>(
      "drive.file.list",
      { folder: financeDrive!.id },
    );
    const publishedDoc = publishedFiles.find((f) => f.name === "Q4 Budget Template");
    expect(publishedDoc?.role).toBe("viewer");
    expect(publishedDoc?.lock?.locked).toBe(true);
    expect(publishedDoc?.lock?.lockReason).toBe("approved");

    // 5. Clicking "Send email" on Clara's PersonCard navigates to Mail compose (#/mail) pre-addressed with clara@example.com.
    await morgan.page.goto(requestUrl, { waitUntil: "domcontentloaded" });
    const detailRequesterChip = morgan.page.locator(".rq-byline .pc-chip", { hasText: "Clara Oswald" });
    await expect(detailRequesterChip).toBeVisible({ timeout: 15_000 });
    await detailRequesterChip.locator(".pc-trigger").click();
    const morganClaraCard = morgan.page.getByRole("dialog", { name: "Clara Oswald" });
    await expect(morganClaraCard).toBeVisible({ timeout: 15_000 });
    await morganClaraCard.getByRole("button", { name: "Send email", exact: true }).click();

    await expect(morgan.page).toHaveURL(/#\/mail/, { timeout: 20_000 });
    const composer = morgan.page.getByRole("dialog", { name: "New Message" });
    await expect(composer).toBeVisible({ timeout: 20_000 });
    await expect(composer.getByRole("textbox", { name: "To", exact: true })).toHaveValue("clara@example.com");
  } finally {
    for (const ctx of contexts) await ctx.close().catch(() => undefined);
    await mail.stop();
    await server.stop();
  }
});
