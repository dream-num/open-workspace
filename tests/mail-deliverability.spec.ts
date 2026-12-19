import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * BP42 Mail deliverability (DLV-AT-02):
 * Exercises Admin › Apps › Mail › Deliverability & DNS in Chrome at desktop (1440×900) and
 * mobile (390×844) in English and Simplified Chinese against injected fake DNS fixtures and
 * the local native mail stand-in (zero external DNS or external accounts required).
 */

const SECRET = "bp42-e2e-secret";
const RSA_2048_PUB = Buffer.alloc(270, 0x35).toString("base64");

let standIn: { address: string; child: ChildProcess } | undefined;
test.afterAll(() => { standIn?.child.kill(); });

async function startStandIn() {
  if (standIn) return standIn.address;
  const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: /(http:\/\/\S+)/.exec(line)![1], child };
  return standIn.address;
}

type Setting = { key: string; own?: { version: number } };
async function setSetting(page: Page, key: string, value: unknown) {
  const list = await call<Setting[]>(page, "admin.setting.list", { scope: "organization" });
  const own = list.find((s) => s.key === key)?.own;
  if (value === undefined && !own) return;
  await call(page, "admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: own?.version ?? 0 });
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(metrics.scrollWidth, `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test("DLV-AT-02: Admin runs live DNS deliverability checks, reviews copy-paste DNS records, and executes a test send across desktop, mobile, and zh-CN", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser);
  const [admin] = accounts;
  try {
    const mailUrl = await startStandIn();
    await setSetting(admin, "mail.native.mode", "test");
    await setSetting(admin, "mail.native.url", mailUrl);
    await setSetting(admin, "mail.native.secret", SECRET);

    const domain = "acme.example";
    const mailHost = "mail.acme.example";
    const ip = "198.51.101.25";
    await call(admin, "organization.domain.add", { domain });

    // Inject failing/warning fake DNS fixture first.
    await call(admin, "mailfixture.provider.point", {
      endpoints: {},
      dns: {
        mx: { [domain]: [{ priority: 10, exchange: mailHost }] },
        a: { [mailHost]: [ip] },
        ptr: {},
        txt: {
          [domain]: ["v=spf1 mx ~all", "v=spf1 include:_spf.dup.example ~all"],
          [`default._domainkey.${domain}`]: ["v=DKIM1; k=rsa; p="],
          [`_dmarc.${domain}`]: [`v=DMARC1; p=none; rua=mailto:dmarc@${domain}`],
        },
      },
    });

    await admin.setViewportSize({ width: 1440, height: 900 });
    await visit(admin, "#/admin/p/mail.settings/delivery");
    await expect(admin.getByRole("heading", { name: "Mail", level: 1 })).toBeVisible();

    const section = admin.getByRole("region", { name: "Deliverability & DNS" });
    await expect(section).toBeVisible();

    // Fill domain & mail host, verify copy-paste DNS records table loads, then run live DNS check.
    await section.getByLabel("Domain", { exact: true }).fill(domain);
    await section.getByLabel("Mail server host (optional)").fill(mailHost);
    await section.getByRole("button", { name: "Run live DNS check" }).click();

    const resultsTable = section.getByRole("table", { name: "Live DNS deliverability checks" });
    await expect(resultsTable).toBeVisible();
    await expect(section).toContainText("Deliverability warnings & spam risks");
    await expect(resultsTable).toContainText("Multiple SPF records found");
    await expect(resultsTable).toContainText("revoked");
    await expect(resultsTable).toContainText("p=none");
    await expect(resultsTable).toContainText("No PTR");

    const recordsTable = section.getByRole("table", { name: "Expected DNS records" });
    await expect(recordsTable).toBeVisible();
    await expect(recordsTable).toContainText(`_dmarc.${domain}`);
    await expect(recordsTable).toContainText(`_mta-sts.${domain}`);
    await expect(recordsTable).toContainText(`_smtp._tls.${domain}`);
    await recordsTable.getByRole("button", { name: "Copy" }).first().click();
    await expect(recordsTable.getByRole("button", { name: "Copied" })).toBeVisible();

    await assertNoHorizontalOverflow(admin, "desktop-fail");

    // Switch fake DNS to a completely healthy 100/100 configuration and re-check.
    await call(admin, "mailfixture.provider.point", {
      endpoints: {},
      dns: {
        mx: { [domain]: [{ priority: 10, exchange: mailHost }] },
        a: { [mailHost]: [ip] },
        ptr: { [ip]: [mailHost] },
        txt: {
          [domain]: [`v=spf1 mx a:${mailHost} ip4:${ip} -all`],
          [`default._domainkey.${domain}`]: [`v=DKIM1; k=rsa; p=${RSA_2048_PUB}`],
          [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; adkim=s; aspf=s; pct=100; rua=mailto:dmarc@${domain}`],
          [`_mta-sts.${domain}`]: ["v=STSv1; id=2026120501"],
          [`_smtp._tls.${domain}`]: [`v=TLSRPTv1; rua=mailto:tls@${domain}`],
        },
        mtaStsPolicies: {
          [domain]: `version: STSv1\nmode: enforce\nmx: ${mailHost}\nmax_age: 604800\n`,
        },
      },
    });

    await section.getByRole("button", { name: "Run live DNS check" }).click();
    await expect(section).toContainText("Deliverability score: 100/100");
    await expect(section.getByRole("region", { name: "Deliverability warnings & spam risks" })).toHaveCount(0);

    // Run diagnostic test send against the local native mail stand-in.
    await section.getByLabel("Recipient address").fill("bob@openworkspace.test");
    await section.getByLabel("Sender address (optional)").fill("no-reply@openworkspace.test");
    await section.getByRole("button", { name: "Send test email" }).click();
    await expect(section).toContainText("Submitted to the mail server for bob@openworkspace.test");

    // Mobile viewport (390×844): zero horizontal overflow.
    await admin.setViewportSize({ width: 390, height: 844 });
    await expect(resultsTable).toBeVisible();
    await assertNoHorizontalOverflow(admin, "mobile-en");

    // Switch to Simplified Chinese (zh-CN) via localization preferences and verify localized Deliverability & DNS UI with zero overflow.
    const prefView = await call<{ preferences: { uiLocale: { version: number } } }>(admin, "localization.preferences.get", {});
    await call(admin, "localization.preferences.update", {
      changes: { uiLocale: { value: "zh-CN", expectedVersion: prefView.preferences.uiLocale.version } },
    });
    await admin.reload();
    await expect(admin.locator("html")).toHaveAttribute("lang", "zh-CN");
    const zhSection = admin.getByRole("region", { name: "送达率与 DNS 检查" });
    await expect(zhSection).toBeVisible({ timeout: 15_000 });
    await expect(zhSection.getByRole("button", { name: "运行实时 DNS 检查" })).toBeVisible();
    await assertNoHorizontalOverflow(admin, "mobile-zh-CN");
  } finally {
    const prefView = await call<{ preferences: { uiLocale: { own?: unknown; version: number } } }>(admin, "localization.preferences.get", {}).catch(() => undefined);
    if (prefView?.preferences.uiLocale.own !== undefined) {
      await call(admin, "localization.preferences.reset", { expectedVersions: { uiLocale: prefView.preferences.uiLocale.version } }).catch(() => undefined);
    }
    await call(admin, "mailfixture.provider.point", { endpoints: {}, dns: { reset: true } }).catch(() => undefined);
    await call(admin, "organization.domain.remove", { domain: "acme.example" }).catch(() => undefined);
    for (const key of ["mail.native.mode", "mail.native.url", "mail.native.secret"]) {
      await setSetting(admin, key, undefined).catch(() => undefined);
    }
    await closeAccounts(accounts);
  }
});
