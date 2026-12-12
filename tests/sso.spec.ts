import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";
import { startStandInSamlIdp } from "./support/saml-idp";

/*
 * Single sign-on both ways (BP18 Step F, ADP-060):
 *  - Admin › Security › Single sign-on: configuring a company SAML 2.0 identity provider (viewing SP Entity ID,
 *    ACS URL, and SP Metadata XML) and adding an OIDC relying-party SSO app from the built-in app catalog preset.
 *  - Member browser sign-in through domain-based SSO discovery -> HTTP-Redirect AuthnRequest -> stand-in SAML 2.0 IdP
 *    -> signed HTTP-POST ACS -> signed-in workspace session in the organization.
 *  - Admin › Reporting › Audit and investigation filtered by SAML sign-in showing the recorded SAML sign-in event.
 */

test("an administrator configures SAML 2.0 SSO and OIDC SSO apps in Admin, a member signs in through SAML, and the audit records it", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const domain = `acme-${stamp}.example`;
  const samEmail = `sam@${domain}`;
  const idp = await startStandInSamlIdp({ email: samEmail, name: "Sam Acme" });
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const sam = await browser.newPage();

  try {
    // Isolate everything in a dedicated organization.
    const organization = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Acme SSO ${stamp}`,
    });
    await workIn(hedy, organization.id);
    await call(hedy, "organization.invitation.create", { email: samEmail, role: "member" });

    // Open Admin › Security › Single sign-on.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Security", "Sign-in & accounts", "Single sign-on");
    await expect(hedy.getByRole("heading", { name: "Single sign-on", level: 1 })).toBeVisible();

    // 1. Configure a company SAML 2.0 identity provider.
    await hedy.getByRole("button", { name: "Add identity provider" }).click();
    const providerDialog = hedy.getByRole("dialog", { name: "Add identity provider" });
    await expect(providerDialog.getByRole("radio", { name: /SAML 2\.0/ })).toBeChecked();
    await providerDialog.getByLabel("Name", { exact: true }).fill("Acme SAML");
    await providerDialog.getByLabel("Email domains", { exact: true }).fill(domain);
    await providerDialog.getByLabel("IdP Entity ID (Issuer)", { exact: true }).fill(idp.entityId);
    await providerDialog.getByLabel("IdP Single Sign-On URL (HTTP-Redirect)", { exact: true }).fill(idp.ssoUrl);
    await providerDialog.getByLabel("IdP X.509 signing certificate (PEM)", { exact: true }).fill(idp.certificatePem);
    await providerDialog.getByRole("button", { name: "Add identity provider" }).click();

    // Setup info dialog exposes SP Entity ID, ACS URL, and Metadata XML URL.
    const setupDialog = hedy.getByRole("dialog", { name: "Service provider setup for Acme SAML" });
    const acsUrl = (await setupDialog.getByLabel("Assertion Consumer Service (ACS) URL", { exact: true }).textContent())!.trim();
    const metadataUrl = (await setupDialog.getByLabel("SP Metadata XML URL", { exact: true }).textContent())!.trim();
    expect(acsUrl).toContain("/workspace-api/auth/saml/");
    expect(metadataUrl).toContain("/metadata");
    const metaResponse = await hedy.request.get(metadataUrl);
    expect(metaResponse.status()).toBe(200);
    expect(await metaResponse.text()).toContain("SPSSODescriptor");
    await setupDialog.getByRole("button", { name: "Done" }).click();

    const providerRow = hedy.getByRole("table", { name: "Company identity providers" }).getByRole("row", { name: /Acme SAML/ });
    await expect(providerRow).toContainText("SAML 2.0");
    await expect(providerRow).toContainText(domain);
    await expect(providerRow).toContainText("On");

    // 2. Register an OIDC relying-party app from the built-in catalog preset on the same page.
    await expect(hedy.getByLabel("OpenID Connect discovery URL", { exact: true })).toHaveText(`${PAGE}/.well-known/openid-configuration`);
    await hedy.getByRole("button", { name: "Add app" }).click();
    const appDialog = hedy.getByRole("dialog", { name: "Add app" });
    await appDialog.getByLabel("App catalog preset (optional)").selectOption("gitlab");
    await expect(appDialog.getByLabel("Name", { exact: true })).toHaveValue("GitLab");
    await expect(appDialog.getByRole("checkbox", { name: "Groups the person is in" })).toBeChecked();
    await appDialog.getByLabel("Addresses to return to after signing in, one per line").fill("https://gitlab.example.com/users/auth/openid_connect/callback");
    await appDialog.getByRole("button", { name: "Add app" }).click();

    const issuedDialog = hedy.getByRole("dialog", { name: "Configure GitLab" });
    await expect(issuedDialog.getByRole("alert")).toContainText("shown only this once");
    const appSecret = (await issuedDialog.getByLabel("Client secret", { exact: true }).textContent())!.trim();
    expect(appSecret).toMatch(/^owc_/);
    await issuedDialog.getByRole("button", { name: "Done" }).click();
    await expect(hedy.getByText(appSecret)).toHaveCount(0);

    // 3. Sam signs in through the SignIn card using domain-based SSO discovery -> SAML 2.0 IdP -> ACS!
    await sam.request.post(api("sign-out"));
    await visit(sam, "#/files");
    await sam.getByLabel("Email", { exact: true }).fill(samEmail);
    await sam.getByRole("button", { name: "Next", exact: true }).click();
    await sam.getByRole("link", { name: "Continue with Acme SAML" }).click();
    await expect(sam.getByRole("heading", { name: "Stand-in SAML 2.0 IdP" })).toBeVisible();
    await sam.getByRole("button", { name: "Continue as Sam Acme" }).click();
    await expect(sam.getByRole("button", { name: /^Account: Sam Acme/ })).toBeVisible({ timeout: 20_000 });

    // 4. Hedy verifies the SAML sign-in audit record in Admin › Reporting › Audit and investigation.
    await openAdminPage(hedy, "Reporting", "Audit and investigation");
    await expect(hedy.getByRole("heading", { name: "Audit and investigation", level: 1 })).toBeVisible();
    await hedy.getByRole("button", { name: "More filters", exact: true }).click();
    await hedy.getByLabel("Kind", { exact: true }).selectOption({ label: "SAML sign-in" });
    const auditTable = hedy.getByRole("table", { name: "Audit and investigation" });
    await expect(auditTable).toContainText("identity.saml.signin.succeeded");
    await expect(auditTable).toContainText("Sam Acme");
  } finally {
    await sam.close();
    await closeAccounts(pages);
    await idp.close();
  }
});
