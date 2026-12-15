import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";
import { menuItem } from "./support/workspace";

type Setting = { key: string; own?: { version: number; value: unknown } };

async function setting(admin: Page, key: string, value?: unknown) {
  const list = await call<Setting[]>(admin, "admin.setting.list", { scope: "organization" });
  const own = list.find(s => s.key === key)?.own;
  if (value === undefined && !own) return;
  await call(admin, "admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 });
}

test("public links require management, a permitted lifetime and the current organization policy (AUTH-05)", async ({ browser }) => {
  test.setTimeout(150_000);
  const [admin, owner, other] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const guest = await browser.newPage();
  const title = "Release notes " + Date.now();
  const id = await make(owner, "doc", title);
  const save = async (text: string) => {
    const saved = await owner.request.put(api("files/" + id + "/content"), { data: {
      content: { id, body: { dataStream: text + "\r\n" }, privateMetadata: "internal-only" }, preview: "",
    } });
    expect(saved.ok(), await saved.text()).toBe(true);
  };
  const post = (page: Page, operation: string, input: object) => page.request.post(api("capabilities/drive.publiclink." + operation), { data: { id, ...input } });
  const open = (token: string, password?: string) => guest.request.post(api("drive/public/open"), { data: { token, password } });
  const issue = async (duration: number, password?: string, page = owner) => {
    const token = randomBytes(32).toString("hex");
    const response = await post(page, "create", { hash: createHash("sha256").update(token).digest("hex"), expiresAt: Date.now() + duration, password });
    return { token, response };
  };
  const original = await call<Setting[]>(admin, "admin.setting.list", { scope: "organization" });
  const day = 86_400_000;
  try {
    await save("Published paragraph");
    await setting(admin, "files.publicLinks", false);
    expect((await issue(day)).response.status()).toBe(403);
    await setting(admin, "files.publicLinkPassword", true);
    await setting(admin, "files.publicLinkDays", 3);
    await setting(admin, "files.publicLinks", true);
    const password = randomBytes(12).toString("hex");
    expect((await issue(day, password, other)).response.ok()).toBe(false);
    expect((await issue(day)).response.status()).toBe(400);
    expect((await issue(day * 4, password)).response.status()).toBe(400);
    expect((await issue(-1, password)).response.status()).toBe(400);
    await visit(owner, "#/files");
    await owner.getByRole("gridcell", { name: title, exact: true }).click({ button: "right" });
    await menuItem(owner, "Share").hover();
    await owner.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
    const panel = owner.locator(".sh-public");
    await panel.locator("summary").click();
    await panel.getByRole("spinbutton").fill("2");
    await panel.locator('input[type="password"]').fill(password);
    const [days, secret] = await panel.locator("form input").evaluateAll(fields => fields.map(field => {
      const { y, height, width } = field.getBoundingClientRect();
      return { y, height, width };
    }));
    expect(secret).toEqual(days);
    await panel.getByRole("button", { name: "Create public link" }).click();
    const link = await panel.locator("input[readonly]").inputValue();
    const token = link.split("/").at(-1)!;
    await guest.goto(link);
    await expect(guest.getByRole("heading", { name: "Enter the link password" })).toBeVisible();
    await expect(guest.getByText(title)).toHaveCount(0);
    const [entry, unlock] = await guest.locator("form input, form button[type=submit]").evaluateAll(fields => fields.map(field => {
      const { x, height, width } = field.getBoundingClientRect();
      return { x, height, width };
    }));
    expect(unlock).toEqual(entry);
    await guest.getByLabel("Password", { exact: true }).fill("wrong");
    await guest.getByRole("button", { name: "View file" }).click();
    await expect(guest.getByRole("alert")).toContainText("Incorrect");
    await guest.getByLabel("Password", { exact: true }).fill(password);
    await guest.getByRole("button", { name: "View file" }).click();
    await expect(guest.getByText("Published paragraph")).toBeVisible();
    const view = await open(token, password);
    expect(view.headers()["cache-control"]).toContain("no-store");
    expect(await view.text()).not.toContain("internal-only");
    expect((await post(other, "revoke", {})).ok()).toBe(false);
    await setting(admin, "files.publicLinkDays", 1);
    expect((await open(token, password)).status()).toBe(404);
    await setting(admin, "files.publicLinkDays", 3);
    await panel.getByRole("button", { name: "Revoke link" }).click();
    await expect(panel.locator("input[readonly]")).toHaveCount(0);
    expect((await open(token, password)).status()).toBe(404);
    await setting(admin, "files.publicLinkPassword", false);
    const short = await issue(1500);
    expect(short.response.ok(), await short.response.text()).toBe(true);
    expect((await open(short.token)).ok()).toBe(true);
    await expect.poll(async () => (await open(short.token)).status()).toBe(404);
    const first = await issue(day);
    const second = await issue(day);
    expect((await open(first.token)).status()).toBe(404);
    expect((await open(second.token)).ok()).toBe(true);
    await setting(admin, "files.publicLinkPassword", true);
    expect((await open(second.token)).status()).toBe(404);
    await setting(admin, "files.publicLinkPassword", false);
    await save("Private revision");
    expect((await open(second.token)).status()).toBe(404);
    const throttled = await issue(day, password);
    for (let attempt = 0; attempt < 10; attempt++) {
      expect(await (await open(throttled.token, "wrong")).json()).toEqual({ locked: true, incorrect: true });
    }
    expect((await open(throttled.token, "wrong")).status()).toBe(429);
    // Another file or a replacement link opened behind the same gateway has its own budget.
    const latest = await issue(day);
    expect((await open(latest.token)).ok()).toBe(true);
    await setting(admin, "files.publicLinks", false);
    expect((await open(latest.token)).status()).toBe(404);
  } finally {
    for (const key of ["files.publicLinks", "files.publicLinkPassword", "files.publicLinkDays"]) {
      await setting(admin, key, original.find(s => s.key === key)?.own?.value);
    }
    await remove(owner, id);
    await closeAccounts([guest, admin, owner, other]);
  }
});

test("publishing requires a current manager and withholds hidden cells, formulas and speaker notes", async ({ browser }) => {
  test.setTimeout(120_000);
  const [admin, owner, member] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const visitor = await browser.newPage();
  const original = await call<Setting[]>(admin, "admin.setting.list", { scope: "organization" });
  const visible = "Release date";
  const hidden = "Internal discussion";
  const page = {
    elementOrder: ["text", "internal"], speakerNotes: hidden,
    elements: {
      text: { id: "text", type: "text", text: visible },
      internal: { id: "internal", type: "text", text: hidden, visible: false },
    },
  };
  const sheet = {
    columnData: { 1: { hd: 1 } }, rowData: { 1: { hd: 1 } },
    cellData: { 0: { 0: { v: visible, f: '="' + hidden + '"' }, 1: { v: hidden } }, 1: { 0: { v: hidden } } },
  };
  const doc = { body: { dataStream: visible + "\r\n" } };
  const snapshots = {
    doc, smartdoc: doc,
    sheet: { sheetOrder: ["a", "b"], sheets: { a: sheet, b: { hidden: 1, cellData: { 0: { 0: { v: hidden } } } } } },
    slide: { slideOrder: ["p"], slides: { p: page } },
    board: { pageOrder: ["p"], pages: { p: page } },
    base: { tableOrder: ["t"], tables: { t: {
      fieldOrder: ["title", "internal"],
      fields: { title: { name: "Topic", type: "text" }, internal: { name: "Key", system: true, type: "text" } },
      records: { row: { values: { title: visible, internal: hidden } } },
    } } },
  };
  const subject = { kind: "user", id: await sessionUserId(member) };
  try {
    await setting(admin, "files.publicLinks", true);
    await setting(admin, "files.publicLinkPassword", false);
    for (const [kind, snapshot] of Object.entries(snapshots)) {
      const id = await make(owner, kind, "Public release " + kind);
      try {
        const saved = await owner.request.put(api("files/" + id + "/content"), {
          data: { content: { ...snapshot, id, privateMetadata: hidden }, preview: "" },
        });
        expect(saved.ok(), await saved.text()).toBe(true);
        const issue = async (user: Page) => {
          const token = randomBytes(32).toString("hex");
          const response = await user.request.post(api("capabilities/drive.publiclink.create"), {
            data: { id, hash: createHash("sha256").update(token).digest("hex"), expiresAt: Date.now() + 600_000 },
          });
          return { token, response };
        };
        const open = (token: string) => visitor.request.post(api("drive/public/open"), { data: { token } });
        for (const role of ["viewer", "commenter", "editor", "manager"]) {
          await call(owner, "drive.access.grant", { id, subject, role });
          const { token, response } = await issue(member);
          expect(response.status(), kind + " " + role).toBe(role === "manager" ? 200 : 403);
          if (role !== "manager") continue;
          expect((await open(token)).ok()).toBe(true);
          await call(owner, "drive.access.revoke", { id, subject });
          expect((await open(token)).status()).toBe(404);
          expect(await call(owner, "drive.publiclink.get", { id })).toMatchObject({ active: false });
        }
        const { token, response } = await issue(owner);
        expect(response.ok(), await response.text()).toBe(true);
        const text = await (await open(token)).text();
        expect(text).toContain(visible);
        expect(text).not.toContain(hidden);
        const current = await call<{ settings: { key: string; version: number }[] }>(owner, "drive.access.get", { id });
        const expectedVersion = current.settings.find(row => row.key === "copy")!.version;
        await call(owner, "drive.access.settings.update", { id, key: "copy", value: "editor", expectedVersion });
        expect((await open(token)).status()).toBe(404);
        expect(await call(owner, "drive.publiclink.get", { id })).toMatchObject({ active: false });
      } finally {
        await remove(owner, id);
      }
    }
  } finally {
    for (const key of ["files.publicLinks", "files.publicLinkPassword"]) {
      await setting(admin, key, original.find(s => s.key === key)?.own?.value);
    }
    await closeAccounts([visitor, admin, owner, member]);
  }
});

test("organization sharing controls align in both packs and remain operable on a phone", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const [admin] = await prepareAccounts(browser);
  try {
    for (const pack of ["google", "slack"]) {
      await admin.setViewportSize({ width: 1440, height: 900 });
      await visit(admin, `?pack=${pack}#/admin/authorization`);
      const row = admin.locator('[data-setting-key="authorization.shareWithMembers"]');
      await row.getByRole("button", { name: "Change", exact: true }).click();
      const toggle = row.getByRole("checkbox");
      const original = await toggle.isChecked();
      await toggle.hover();
      await toggle.focus();
      await toggle.press("Space");
      await expect(toggle).toBeChecked({ checked: !original });
      await toggle.blur();
      for (const width of [1440, 960, 390]) {
        await admin.setViewportSize({ width, height: 900 });
        const form = row.locator("form");
        await expect(form).toBeVisible();
        const controls = await form.locator(".ad-switch, .ad-actions button").evaluateAll(items => items.map(item => {
          const { y, height } = item.getBoundingClientRect();
          return { y, height };
        }));
        expect(controls).toHaveLength(3);
        const [field, cancel, save] = controls;
        expect(cancel).toEqual(save);
        const contrast = await form.locator("button[type=submit]").evaluate(button => {
          const style = getComputedStyle(button);
          const luminance = (value: string) => {
            const [r, g, b] = value.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(n => n / 255)
              .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const [low, high] = [style.color, style.backgroundColor].map(luminance).sort((a, b) => a - b);
          return (high + 0.05) / (low + 0.05);
        });
        expect(contrast).toBeGreaterThanOrEqual(4.5);
        expect(field.height).toBe(save.height);
        if (width >= 960) expect(field.y).toBe(save.y);
        expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(save.height).toBe(pack === "google" ? 40 : 36);
        await info.attach(`sharing-${pack}-${width}`, { body: await row.screenshot(), contentType: "image/png" });
      }
      await row.getByRole("button", { name: "Cancel", exact: true }).click();
      await row.getByRole("button", { name: "Change", exact: true }).click();
      await expect(toggle).toBeChecked({ checked: original });
      await toggle.click();
      await expect(toggle).toBeChecked({ checked: !original });
      await row.getByRole("button", { name: "Cancel", exact: true }).click();
    }
  } finally {
    await closeAccounts([admin]);
  }
});
