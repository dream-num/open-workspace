import { expect, test } from "@playwright/test";
import { turnStandIn } from "../modules/rtc/server/turn.testing";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

/*
 * BP43 — Meetings through company networks (TURN relay) (TRN-001 to TRN-003; TRN-AT-02).
 * Exercises the Admin › Apps › Calls TURN relay test flow against a deterministic local stand-in
 * TURN server (UDP + TCP) and the Meet lobby in-page Network check + relay-only mode toggle.
 */

const TURN_SECRET = "synthetic-e2e-bp43-turn-secret-at-least-32-bytes";

test("TRN-AT-02: administrator tests TURN relays in Admin and participant runs Meet in-page network check", async ({ page }) => {
  test.setTimeout(120_000);
  const turn = await turnStandIn({ secret: TURN_SECRET });
  const server = await freshServer(`${CORE},rtc,meet`, "off", { WORKSPACE_TESTING: "1" });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await expect.poll(async () => (await (await page.request.get(`${server.origin}/workspace-api/session`)).json()).principal?.workspace?.id).toBe("default");

    // 1. Create a meeting and verify the lobby Network check BEFORE TURN is configured (relay-only disabled with reason).
    const created = await page.request.post(`${server.origin}/workspace-api/capabilities/meet.meeting.create`, { data: {} });
    expect(created.ok()).toBeTruthy();
    const { meeting } = (await created.json()) as { meeting: { code: string } };

    await page.goto(`${server.origin}/#/meet/${meeting.code}`);
    await expect(page.getByRole("button", { name: "Join now" })).toBeVisible();
    await page.getByRole("button", { name: "More options" }).click();
    await page.getByRole("button", { name: "Check network" }).click();
    const panel = page.getByTestId("meet-network-check-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("meet-network-item-relay")).toContainText("Limited");
    await expect(page.getByTestId("meet-network-candidates")).toContainText("Gathered");
    const relayToggleBefore = page.getByTestId("meet-relay-only-toggle");
    await expect(relayToggleBefore).toBeDisabled();

    // 2. Open Admin › Apps › Calls, configure local STUN + TURN UDP/TCP + TLS 443 hint, and run Test TURN relays.
    await page.goto(`${server.origin}/#/admin/p/rtc.settings`);
    const form = page.getByRole("region", { name: "Call relays" });
    const urlsField = form.getByLabel("STUN and TURN URLs, one per line");
    const configuredUrls = [
      `stun:127.0.0.1:${turn.udpPort}`,
      `turn:127.0.0.1:${turn.udpPort}?transport=udp`,
      `turn:127.0.0.1:${turn.tcpPort}?transport=tcp`,
    ].join("\n");
    await urlsField.fill(configuredUrls);
    await form.getByLabel("TURN shared secret").fill(TURN_SECRET);
    await form.getByLabel("Credential lifetime in seconds").fill("43200");
    await form.getByRole("button", { name: "Save and check relays" }).click();
    await expect(form.getByRole("status")).toContainText("Relay settings saved");

    // Click "Test TURN relays" and inspect structured per-URL results.
    await form.getByTestId("admin-turn-test-button").click();
    const results = form.getByTestId("admin-turn-test-results");
    await expect(results).toBeVisible();
    await expect(results).toContainText("Relay probe: 3 of 3 reachable.");
    await expect(results).toContainText(`TCP:${turn.tcpPort}`);
    await expect(results).toContainText(`UDP:${turn.udpPort}`);
    await expect(results).toContainText("ms");
    // Shared secret must never appear anywhere in the Admin DOM.
    await expect(page.locator("body")).not.toContainText(TURN_SECRET);

    // 3. Return to the Meet lobby, run Network check again, and toggle relay-only mode (iceTransportPolicy: "relay").
    await page.goto(`${server.origin}/#/meet/${meeting.code}`);
    await page.getByRole("button", { name: "More options" }).click();
    await page.getByRole("button", { name: "Check network" }).click();
    await expect(page.getByTestId("meet-network-check-panel")).toBeVisible();
    await expect(page.getByTestId("meet-network-item-relay")).toContainText("TURN over TCP or TLS");
    const relayToggleAfter = page.getByTestId("meet-relay-only-toggle");
    await expect(relayToggleAfter).toBeEnabled();
    await relayToggleAfter.check();
    await expect(relayToggleAfter).toBeChecked();
    await expect(page.locator("body")).not.toContainText(TURN_SECRET);

    // 4. Restore host settings cleanly.
    await page.goto(`${server.origin}/#/admin/p/rtc.settings`);
    await form.getByRole("button", { name: "Use host settings" }).click();
    await expect(form.getByText("This installation inherits its host settings.")).toBeVisible();
  } finally {
    await page.close();
    await server.stop();
    await turn.close();
  }
});
