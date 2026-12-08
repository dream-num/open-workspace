import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { initializeLanHttps } from "../platform/server-core/src/tls/lan.ts";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

/*
 * BP41 Install and first run (OPS-001 to OPS-006; OPS-AT-02, OPS-AT-04):
 * - First-run setup warns when opened over a non-HTTPS LAN address where browsers refuse camera/microphone
 *   access, without calling getUserMedia, and links straight to local HTTPS trust and phone QR setup.
 * - Admin › Account › HTTPS and device trust serves one-click desktop trust downloads (macOS, Windows, Linux)
 *   and renders a scannable phone enrollment QR code (uqr) with matching SHA-256 fingerprint.
 */

function hostPrivateIpv4(): string | undefined {
  return Object.values(networkInterfaces()).flat().find(entry =>
    entry?.family === "IPv4" && !entry.internal &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(entry.address),
  )?.address;
}

test("OPS-AT-04: first-run setup warns on insecure LAN HTTP and links straight to local HTTPS trust without requesting capture", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await freshServer(CORE);
  try {
    await page.route(/^https?:\/\/192\.168\.50\.10(?::\d+)?\//, async route => {
      const url = new URL(route.request().url());
      const response = await route.fetch({ url: server.origin + url.pathname + url.search });
      await route.fulfill({ response });
    });
    await page.addInitScript(() => {
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
        document.documentElement.dataset.captureRequested = "true";
        throw new Error("Setup must not request a camera or microphone.");
      };
    });

    // Insecure LAN HTTP origin: warning shown with direct link to Admin HTTPS & device trust.
    await page.goto("http://192.168.50.10:3010/#/setup");
    await expect(page.getByRole("navigation", { name: "Steps of the set-up" })).toBeVisible();
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    const notice = page.getByRole("note").filter({ hasText: "camera and microphone" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("trusted HTTPS");
    const link = notice.getByRole("link", { name: /local HTTPS trust/i });
    await expect(link).toHaveAttribute("href", "#/admin/p/console.https");
    await expect(page.locator("html")).not.toHaveAttribute("data-capture-requested", "true");

    // Trusted HTTPS LAN origin and localhost: no warning shown.
    for (const origin of ["https://192.168.50.10:3443", server.origin]) {
      await page.goto(origin + "/#/setup");
      await expect(page.getByRole("navigation", { name: "Steps of the set-up" })).toBeVisible();
      expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
      await expect(page.getByRole("note").filter({ hasText: "camera and microphone" })).toHaveCount(0);
    }
  } finally {
    await server.stop();
  }
});

test("OPS-AT-02: Admin HTTPS and device trust serves one-click OS trust downloads and renders the phone enrollment QR code", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(CORE);
  try {
    const liveIp = hostPrivateIpv4();
    const ip = liveIp ?? "192.168.50.10";
    const { fingerprint } = await initializeLanHttps(server.data, ip);

    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("button", { name: "Open the workspace" })).toBeVisible({ timeout: 30_000 });
    await page.goto(server.origin + "/#/admin/p/console.https");

    const devices = page.getByRole("region", { name: "Private device enrollment" });
    await expect(devices).toContainText(`Local LAN HTTPS authority enrolled for ${ip}.`);
    await expect(devices).toContainText(fingerprint);

    // One-click OS trust downloads for macOS, Windows and Linux.
    for (const [buttonName, expectedFile, expectedContent] of [
      ["macOS / iOS profile (.mobileconfig)", "open-workspace.mobileconfig", "com.apple.security.root"],
      ["macOS Keychain script (.command)", "open-workspace-trust.command", "System.keychain"],
      ["Windows script (.ps1)", "open-workspace-trust.ps1", "certutil.exe -addstore -f Root"],
      ["Linux script (.sh)", "open-workspace-trust.sh", "update-ca-certificates"],
    ] as const) {
      const downloadPromise = page.waitForEvent("download");
      await devices.getByRole("button", { name: buttonName }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(expectedFile);
      const path = await download.path();
      expect(path).toBeTruthy();
      const body = await readFile(path!, "utf8");
      expect(body).toContain(expectedContent);
      expect(body).toContain(fingerprint);
      expect(body).not.toContain("PRIVATE KEY");
      await expect(devices.getByRole("status")).toContainText(`Downloaded ${expectedFile}`);
    }

    // Phone QR code enrollment when the host has an active private IPv4 interface to bind.
    if (liveIp) {
      await devices.getByLabel("Device profile").selectOption("mobileconfig");
      await devices.getByRole("button", { name: "Create enrollment QR code" }).click();
      const qrImage = devices.getByRole("img", { name: "One-time private device enrollment QR code" });
      await expect(qrImage).toBeVisible();
      const src = await qrImage.getAttribute("src");
      expect(src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
      const svg = decodeURIComponent(src!.slice("data:image/svg+xml;charset=utf-8,".length));
      expect(svg).toContain("<svg");
      const urlCode = devices.locator(".ad-https-qr code").first();
      const enrollmentUrl = (await urlCode.textContent())?.trim() ?? "";
      expect(enrollmentUrl).toContain(`http://${liveIp}:`);
      const fetched = await fetch(enrollmentUrl);
      expect(fetched.status).toBe(200);
      const profileXml = await fetched.text();
      expect(profileXml).toContain("com.apple.security.root");
      expect(profileXml).toContain(fingerprint);
    }
  } finally {
    await server.stop();
  }
});
