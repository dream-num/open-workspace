import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Part O AIOps (BP63) end-to-end UI tests:
 * 1. Correlated incidents on Admin Home & Alert Center, read-only diagnosis, confirmed remediation,
 *    and daily patrol run.
 * 2. Persistent organization-wide Emergency Stop banner across Admin and the workspace shell
 *    (#/files), activated and lifted from Alert Center.
 * 3. Rich Admin Context (ContextEnvelope), inline "Why?" setting explanation (exact source layer &
 *    lock reason), and "Ask the secretary" opening Copilot with setting context and prompt attached.
 */

test.beforeEach(startEmpty);

async function callCap(id: string, input: object) {
  const res = await fetch(`${SERVER}/workspace-api/capabilities/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test("correlated incidents appear on Admin Home and Alert Center with diagnosis, confirmed remediation, and daily patrol", async ({ page }) => {
  // Isolate from any incidents left open by earlier specs sharing the dev E2E server.
  const clearOpenIncidents = async () => {
    for (const state of ["open", "investigating", "mitigated"] as const) {
      const listed = await callCap("admin.incident.list", { state, limit: 100 });
      if (listed.status === 200 && Array.isArray(listed.body)) {
        for (const inc of listed.body as { id: string }[]) {
          await callCap("admin.incident.resolve", { id: inc.id, summary: "E2E cleanup" });
        }
      }
    }
    const notifs = await callCap("notifications.notification.list", { limit: 100 });
    const ids = (notifs.body?.notifications as { id: string }[] | undefined)?.map((n) => n.id) ?? [];
    if (ids.length) await callCap("notifications.notification.remove", { ids });
  };
  await clearOpenIncidents();
  try {
    const now = Date.now();
    const s1 = await callCap("admin.incident.correlate", {
      signals: [{ kind: "mail.tls_expiring", title: "Mail TLS certificate expires in 5 days", severity: "p1", occurredAt: now }],
    });
    expect(s1.status).toBe(200);
    const s2 = await callCap("admin.incident.correlate", {
      signals: [{ kind: "mail.bounce_spike", title: "Outbound mail bounce spike (18%)", severity: "p0", occurredAt: now + 60_000 }],
    });
    expect(s2.status).toBe(200);
    const s3 = await callCap("admin.incident.correlate", {
      signals: [{ kind: "mail.dns_dkim_changed", title: "DKIM TXT record mismatch", severity: "p1", occurredAt: now + 120_000 }],
    });
    expect(s3.status).toBe(200);
    expect(s3.body.incident.id).toBe(s1.body.incident.id);

    // Admin Home shows the correlated incident summary card.
    await page.goto("/#/admin");
    const homeCard = page.getByTestId("admin-home-incidents");
    await expect(homeCard).toBeVisible();
    await expect(homeCard).toContainText("1 open");
    await expect(homeCard).toContainText("3 correlated signals");
    await expect(homeCard).toContainText("ops-mail-delivery");

    // Deep-link from Admin Home Inspect & diagnose (`?incident=<id>`) auto-opens the incident detail dialog!
    await homeCard.getByRole("link", { name: "Inspect & diagnose" }).first().click();
    const section = page.getByTestId("aiops-incidents-section");
    await expect(section).toBeVisible();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Correlated evidence (3)");
    await expect(dialog).toContainText("Read-only diagnosis");
    await expect(dialog).toContainText("Proposed remediation steps");

    // Owner Decision A4: executing mail remediation on an unconfigured SMTP server runs real capability & live probe,
    // honestly reporting post-verification failure rather than faking success.
    await dialog.getByRole("button", { name: "Confirm & execute" }).first().click();
    await expect(section).toContainText("Remediation ran, but post-action verification did not confirm recovery.");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // Queue incident where live probe confirms healthy queues passes verification genuinely!
    const q1 = await callCap("admin.incident.correlate", {
      signals: [{ kind: "queue.backlog_high", title: "Transient worker backlog", severity: "p1", occurredAt: now + 180_000 }],
    });
    expect(q1.status).toBe(200);
    await page.goto("/#/admin/p/console.alerts");
    await page.reload();
    const qRow = section.locator(`tr[data-incident-id="${q1.body.incident.id}"]`);
    await expect(qRow).toBeVisible();
    await qRow.getByRole("button", { name: "Inspect & diagnose" }).click();
    const qDialog = page.getByRole("dialog");
    await expect(qDialog).toBeVisible();
    await qDialog.getByRole("button", { name: "Confirm & execute" }).first().click();
    await expect(section).toContainText("Remediation executed and post-action verification passed.");
    await qDialog.getByRole("button", { name: "Cancel" }).click();

    // Trigger daily patrol from the UI.
    await page.getByTestId("run-patrol-btn").click();
    await expect(page.getByTestId("latest-patrol-card")).toBeVisible();

    // Resolve the mail incident cleanly.
    const row = section.locator(`tr[data-incident-id="${s1.body.incident.id}"]`);
    await expect(row).toBeVisible();
    await expect(row).toContainText("P0");
    await row.getByRole("button", { name: "Resolve" }).click();
    await expect(section).toContainText("Incident resolved.");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await clearOpenIncidents();
  }
});

test("organization-wide Emergency Stop displays a persistent banner across Admin and Drive until lifted", async ({ page }) => {
  await page.goto("/#/admin/p/console.alerts");
  const card = page.getByTestId("emergency-stop-card");
  await expect(card).toBeVisible();
  await expect(page.getByTestId("emergency-stop-status")).toHaveText("Inactive");
  await expect(page.getByTestId("emergency-stop-banner")).toHaveCount(0);

  // Activate Emergency Stop with a reason.
  await page.getByTestId("emergency-stop-activate-btn").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Reason").fill("Runaway automation drill");
  await page.getByTestId("emergency-stop-confirm-btn").click();

  // Persistent banner appears immediately in Admin.
  const banner = page.getByTestId("emergency-stop-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("Emergency Stop is active");
  await expect(banner).toContainText("Runaway automation drill");
  await expect(page.getByTestId("emergency-stop-status")).toHaveText("Active");

  // Navigate to workspace Drive shell -> banner persists across apps!
  await page.goto("/#/files");
  await expect(page.getByTestId("emergency-stop-banner")).toBeVisible();
  await expect(page.getByTestId("emergency-stop-banner")).toContainText("Runaway automation drill");

  // Follow the banner link back to Admin Alert Center and lift Emergency Stop.
  await page.getByTestId("emergency-stop-banner").getByRole("link", { name: "Manage in Admin" }).click();
  await expect(page.getByTestId("emergency-stop-lift-btn")).toBeVisible();
  await page.getByTestId("emergency-stop-lift-btn").click();

  await expect(page.getByTestId("emergency-stop-status")).toHaveText("Inactive");
  await expect(page.getByTestId("emergency-stop-banner")).toHaveCount(0);

  // Verify banner is gone in Drive shell too.
  await page.goto("/#/files");
  await expect(page.getByTestId("emergency-stop-banner")).toHaveCount(0);
});

test("Admin settings explain their effective layer & lock and open the secretary with full ContextEnvelope attached", async ({ page }) => {
  // Lock files.maxUploadMegabytes at the organization layer.
  const listRes = await callCap("admin.setting.list", { scope: "organization" });
  expect(listRes.status).toBe(200);
  const current = (listRes.body as { key: string; own?: { version?: number } }[]).find((s) => s.key === "files.maxUploadMegabytes");
  const version = current?.own?.version ?? 0;

  const lockRes = await callCap("admin.setting.change", {
    key: "files.maxUploadMegabytes",
    value: 25,
    lock: "Security bandwidth ceiling",
    expectedVersion: version,
  });
  expect(lockRes.status).toBe(200);

  const stubConnRes = await callCap("models.connection.create", {
    preset: "self-hosted",
    name: "AIOps Secretary Stub",
    address: "http://127.0.0.1:1/v1",
    models: ["stub-chat"],
    private: true,
  });
  expect(stubConnRes.status).toBe(200);
  const stubConnId = (stubConnRes.body as { id: string }).id;

  try {
    await page.goto("/#/admin/files");
    const settingSection = page.locator('.ad-setting[data-setting-key="files.maxUploadMegabytes"]');
    await expect(settingSection).toBeVisible();
    const star = await page.locator('button[data-panel="copilot"] img').getAttribute("src");
    const ask = settingSection.getByRole("button", { name: "Ask the secretary" });
    await expect(ask.locator("img")).toHaveAttribute("src", star!);
    await expect(ask.locator("img")).toHaveCSS("width", "16px");
    await test.info().attach("admin-secretary-setting", { body: await page.locator(".ad-setting").first().screenshot(), contentType: "image/png" });

    // Inline "Why?" explanation returns exact source layer & lock reason.
    await settingSection.locator('[data-explain-setting="files.maxUploadMegabytes"]').click();
    const explainBox = page.getByTestId("explain-setting-files.maxUploadMegabytes");
    await expect(explainBox).toBeVisible();
    await expect(explainBox).toContainText("Effective layer: organization");
    await expect(explainBox).toContainText("Security bandwidth ceiling");

    // "Ask the secretary" opens the Copilot side panel with the setting's ContextEnvelope and prompt pre-attached.
    await ask.click();
    const copilotPanel = page.locator('aside.side-panel[data-panel="copilot"]');
    await expect(copilotPanel).toBeVisible();

    const contextChip = copilotPanel.locator(".cp-context");
    await expect(contextChip).toHaveAttribute("data-admin-setting", "files.maxUploadMegabytes");
    await expect(contextChip).toContainText("files.maxUploadMegabytes");
    await expect(contextChip).toContainText("locked");

    const composer = copilotPanel.locator("textarea");
    await expect(composer).toHaveValue(/Why does setting files\.maxUploadMegabytes not apply/);
  } finally {
    await callCap("models.connection.remove", { id: stubConnId }).catch(() => undefined);
    // Restore setting to inherited default so later tests stay clean.
    const latest = await callCap("admin.setting.list", { scope: "organization" });
    const row = (latest.body as { key: string; own?: { version?: number } }[]).find((s) => s.key === "files.maxUploadMegabytes");
    await callCap("admin.setting.change", {
      key: "files.maxUploadMegabytes",
      lock: null,
      expectedVersion: row?.own?.version ?? 1,
    });
  }
});
