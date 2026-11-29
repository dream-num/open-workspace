import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";

interface Reply { state: string; enabled: boolean; subject?: string; text?: string; start?: string; end?: string }
/** A real signed-in reader saves a New York fall-back day, sees a stale edit refused, and ends replies from a phone. */
export async function vacationPage(page: Page, origin: string, mailbox: string, screenshots?: string) {
  async function call(id: string, input: object): Promise<Reply> {
    const result = await page.request.post(origin + "/workspace-api/capabilities/" + id, { data: input });
    assert.equal(result.status(), 200, id);
    return result.json();
  }
  const get = () => call("mail.vacation.get", { mailbox });
  // Start a new document after seeding the person’s region settings, as a fresh sign-in does.
  await page.goto("about:blank");
  await page.goto(origin + "/#/mail/" + encodeURIComponent(mailbox) + "/inbox");
  const settings = page.getByRole("button", { name: "Mail settings" });
  const dialog = page.getByRole("dialog", { name: "Vacation responder", exact: true });
  async function open() {
    await settings.focus(); await page.keyboard.press("Enter");
    const vacation = page.getByRole("button", { name: "Vacation responder", exact: true });
    await vacation.focus(); await page.keyboard.press("Enter");
    await expect(dialog.getByRole("radio", { name: "Vacation responder on" })).toBeVisible();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await open();
  await dialog.getByRole("radio", { name: "Vacation responder on" }).check();
  await dialog.getByLabel("First day (optional)").fill("2027-11-07");
  await dialog.getByLabel("Last day (optional)").fill("2027-11-07");
  await dialog.getByLabel("Subject", { exact: true }).fill("Away for the day");
  await dialog.getByRole("textbox", { name: "Message", exact: true }).fill("I will read your message when I return.");
  await expect(dialog.getByText(/Dates use America\/New_York/)).toBeVisible();
  const desktop = await dialog.boundingBox(), message = await dialog.getByRole("textbox", { name: "Message", exact: true }).boundingBox();
  assert.ok(desktop && message);
  if (screenshots) await dialog.screenshot({ path: screenshots + "/vacation-desktop.png" });
  const save = dialog.getByRole("button", { name: "Save changes" });
  await save.click();
  await expect(settings).toBeFocused();
  const saved = await get();
  assert.equal(saved.subject, "Away for the day");
  assert.ok(saved.start && saved.end);
  assert.equal(Date.parse(saved.start), Date.parse("2027-11-07T04:00:00Z"));
  assert.equal(Date.parse(saved.end), Date.parse("2027-11-08T05:00:00Z"));

  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  await expect(dialog.getByLabel("Subject", { exact: true })).toHaveValue(saved.subject);
  const phone = await dialog.boundingBox(), action = await save.boundingBox();
  assert.ok(phone && action && phone.x >= 0 && phone.x + phone.width <= 390);
  await expect(save).toBeInViewport();
  if (screenshots) await page.screenshot({ path: screenshots + "/vacation-phone.png" });
  await call("mail.vacation.update", { mailbox, expectedState: saved.state, enabled: true, message: { text: "Saved elsewhere" } });
  await dialog.getByLabel("Subject", { exact: true }).fill("Old form");
  await save.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(save).toBeDisabled();
  assert.equal((await get()).text, "Saved elsewhere");
  await dialog.getByRole("button", { name: "Reload settings" }).click();
  await expect(dialog.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("Saved elsewhere");
  await dialog.getByRole("radio", { name: "Vacation responder off" }).check();
  await save.click();
  await expect(settings).toBeFocused();
  const off = await get();
  assert.equal(off.enabled, false);
  assert.equal(off.text, "Saved elsewhere");
  await open();
  await expect(dialog.getByRole("radio", { name: "Vacation responder off" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  console.log("Vacation responder (CSS px)", { desktop: desktop.width, message: message.height, phone: phone.width, save: [action.width, action.height] });
}
