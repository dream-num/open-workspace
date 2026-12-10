import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

export async function signaturePage(page: Page, origin: string, mailbox: string, recipient: string, screenshots?: string) {
  const settings = page.getByRole("button", { name: "Mail settings" });
  const dialog = page.getByRole("dialog", { name: "Signature", exact: true });
  const open = async () => {
    await settings.focus(); await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Signature", exact: true }).click();
    await expect(dialog.getByLabel("Signature text")).toBeVisible();
  };
  const text = "-- \nMail Desk";
  const compose = page.getByRole("button", { name: "Compose", exact: true });
  const draft = page.locator(".ml-composer");
  const body = draft.getByRole("textbox", { name: "Message", exact: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await open();
  await dialog.getByLabel("Signature text").fill(text);
  const desktop = await dialog.boundingBox();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(settings).toBeFocused();
  // Hold the genuine provider response across a mailbox switch and return to the original address.
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), returned = Promise.withResolvers<void>();
  const signatureRoute = "**/workspace-api/capabilities/mail.signature.get";
  await page.route(signatureRoute, async route => {
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    try { await route.fulfill({ response }); } finally { returned.resolve(); }
  });
  try {
    await compose.click(); await arrived.promise;
    await page.evaluate(other => { location.hash = "#/mail/" + encodeURIComponent(other) + "/inbox"; }, recipient);
    await expect.poll(() => page.url()).toContain(encodeURIComponent(recipient));
    await expect(page.getByRole("alert").filter({ hasText: recipient })).toBeVisible();
    await page.evaluate(address => { location.hash = "#/mail/" + encodeURIComponent(address) + "/inbox"; }, mailbox);
    await expect(page.getByRole("button", { name: "Mailbox: " + mailbox })).toBeVisible();
    release.resolve(); await returned.promise;
    await expect(draft).toHaveCount(0);
  } finally { release.resolve(); await page.unroute(signatureRoute); }
  await compose.click();
  await expect(body).toHaveValue("\n\n" + text);
  // Reopening from Compose must retain exactly what was left in the draft.
  const edited = "A note without the saved footer.";
  await body.fill(edited);
  await draft.getByRole("button", { name: "Save & close" }).click();
  await expect(draft).toHaveCount(0);
  await compose.click();
  await expect(body).toHaveValue(edited);
  await draft.getByRole("button", { name: "Discard draft" }).click();
  await expect(draft).toHaveCount(0);

  await open();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByLabel("Signature text")).toHaveValue(text);
  const phone = await dialog.boundingBox();
  assert.ok(desktop && phone && phone.x >= 0 && phone.x + phone.width <= 390);
  if (screenshots) await page.screenshot({ path: screenshots + "/signature-phone.png" });
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await compose.click();
  await expect(body).toHaveValue("\n\n" + text);
  const subject = "A signed browser message " + randomUUID();
  const message = "A note from Web Mail.\n\n" + text;
  await draft.getByRole("textbox", { name: "To", exact: true }).fill(recipient);
  await draft.getByPlaceholder("Subject").fill(subject);
  await body.fill(message);
  if (screenshots) await draft.screenshot({ path: screenshots + "/signature-compose.png" });
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  await expect(draft).toHaveCount(0);
  // Read the exact committed body through the sender's real mailbox as well as the independent native inbox.
  const read = async (id: string, data: object) => {
    const res = await page.request.post(origin + "/workspace-api/capabilities/" + id, { data });
    assert.equal(res.status(), 200, id);
    return res.json();
  };
  let id = "";
  await expect.poll(async () => {
    const rows = await read("mail.message.search", { mailbox, folder: "sent", subject, limit: 20 });
    const matching = rows.messages.filter((row: { subject: string }) => row.subject === subject);
    id = matching[0]?.id;
    return matching.length;
  }, { timeout: 35_000 }).toBe(1);
  const thread = await read("mail.thread.get", { mailbox, message: id });
  assert.equal(thread.messages.find((item: { id: string }) => item.id === id).text.replace(/\r\n/g, "\n").trimEnd(), message);
  await page.goto(origin + "/#/mail/" + encodeURIComponent(mailbox) + "/sent/" + encodeURIComponent(id));
  for (const action of ["Reply", "Forward"]) {
    await page.getByRole("button", { name: action, exact: true }).click();
    await expect(body).toHaveValue("\n\n" + text);
    await draft.getByRole("button", { name: "Discard draft" }).click();
    await expect(draft).toHaveCount(0);
  }
  await open();
  await dialog.getByLabel("Signature text").fill("");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(settings).toBeFocused();
  await compose.click();
  await expect(body).toHaveValue("");
  await draft.getByRole("button", { name: "Discard draft" }).click();
  console.log("Sender signature (CSS px)", { desktop: desktop.width, phone: phone.width });
  return { subject, message };
}
