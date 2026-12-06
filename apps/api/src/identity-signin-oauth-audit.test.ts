import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation, type PasskeyRequest } from "@open-workspace/core/accounts";
import { ssoAppCapabilities, type SsoAppIssue } from "@open-workspace/core/sign-in-service";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import {
  OAUTH_CONSENT_AUDIT, OAUTH_TOKEN_AUDIT, PASSKEY_ADD_AUDIT, PASSKEY_SIGN_IN_AUDIT,
  PASSWORD_SET_AUDIT, PASSWORD_SIGN_IN_AUDIT, SECOND_STEP_ENABLE_AUDIT,
} from "@open-workspace/identity-server";
import { softwareAuthenticator, type SoftwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { codeAt, stepAt } from "@open-workspace/identity-server/totp";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Workspace password/passkey sign-in and interactive OAuth consent/token audit trail tests:
 *  - Password sign-in failures & successes, 2SV enrollment & 2SV sign-in, and password changes
 *    appear in `admin.audit.list` and `admin.report.trends` with zero credential/cookie leakage.
 *  - Passkey sign-in failures & successes and passkey additions appear in `admin.audit.list`
 *    with zero assertion/signature leakage.
 *  - Interactive OAuth `/oauth/consent` (approve, user deny, policy block) and `/oauth/token`
 *    (authorization_code PKCE failure & success, refresh_token success & replay, confidential
 *    client_secret failure) appear in `admin.audit.list` with zero code/verifier/token/secret leakage.
 *  - Cross-organization tenant isolation: Org B's admin never sees Org A's sign-in or OAuth audit records,
 *    and unknown emails/passkeys write zero records into any organization.
 *
 * Verified on both SQLite and PostgreSQL.
 */

type Workspace = Awaited<ReturnType<typeof accountsServer>>;
interface AuditEntry {
  id: string;
  workspace: string;
  actor: { id: string; name: string; kind: string };
  capability: string;
  outcome: string;
  operation?: Record<string, unknown> & {
    service?: string;
    resource?: { workspace: string; type: string; id: string };
    method?: string;
    reason?: string;
    clientId?: string;
    grantId?: string;
    grantType?: string;
    decision?: string;
    scopes?: string[];
    passkeyId?: string;
    mode?: string;
  };
}

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(9).toString("base64url")} lantern orchard`;

async function workspace(context: TestContext, engine: (typeof engines)[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  return accountsServer(context, {
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
  });
}

function sessionOf(response: { headers: Record<string, unknown> }): { headers: Headers; cookieValue: string } {
  const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
  const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
  assert.ok(session, "a session cookie was issued");
  return { headers: { cookie: session, origin: PAGE }, cookieValue: session.slice("ow_session=".length) };
}

const tokenIn = (text: string, kind: "join" | "recover") => {
  const found = new RegExp(`#/${kind}/([\\w-]+)`).exec(text)?.[1];
  assert.ok(found, `a ${kind} link`);
  return found;
};

function steps(server: Workspace) {
  const { call } = server;
  return {
    async createWithPasskey(token: string, name: string, device: SoftwareAuthenticator) {
      const options = await call("POST", accountRoutes.passkeyCreation, { token, name }, page);
      assert.equal(options.status, 200, JSON.stringify(options.body));
      return call("POST", accountRoutes.create, { token, name, credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Phone" }, page);
    },
    createWithPassword: (token: string, name: string, password: string) =>
      call("POST", accountRoutes.create, { token, name, password }, page),
    async passkey(device: SoftwareAuthenticator) {
      const options = await call("POST", accountRoutes.passkeyOptions, {}, page);
      assert.equal(options.status, 200);
      const assertion = device.get(options.body as PasskeyRequest, PAGE);
      return { response: await call("POST", accountRoutes.passkey, { credential: assertion }, page), assertion };
    },
    async addPasskey(who: Headers, device: SoftwareAuthenticator, name: string) {
      const options = await call("POST", accountRoutes.passkeyCreation, {}, who);
      assert.equal(options.status, 200, JSON.stringify(options.body));
      return call("POST", accountRoutes.passkeys, { name, credential: device.create(options.body as PasskeyCreation, PAGE) }, who);
    },
    password: (email: string, password: string) => call("POST", accountRoutes.password, { email, password }, page),
    code: (ticket: string, code: string) => call("POST", accountRoutes.code, { ticket, code }, page),
    whoIs: async (who: Headers) => (await call("GET", "/workspace-api/session", undefined, who)).body,
  };
}

for (const engine of engines) {
  test(`${engine}: password, passkey, 2SV, and interactive OAuth consent/token flows are audited with tenant isolation and zero secret leakage`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, engine);
      const step = steps(server);
      const secretsToNeverLeak: string[] = [];

      // 1. Setup Org A ("default") with owner Ada (synced passkey) and member Bob (password).
      const adaDevice = softwareAuthenticator("ES256", true);
      const printed = await nameFirstAdministrator(server.config, "ada@alpha.example");
      const adaMade = await step.createWithPasskey(tokenIn(printed, "join"), "Ada Alpha", adaDevice);
      assert.equal(adaMade.status, 200, JSON.stringify(adaMade.body));
      const adaSession = sessionOf(adaMade);
      secretsToNeverLeak.push(adaSession.cookieValue);
      const ada = adaSession.headers;
      const adaId = (await step.whoIs(ada)).principal.user.id as string;

      const bobInvite = await server.capability("organization.invitation.create", { email: "bob@alpha.example", role: "member", link: true }, ada);
      assert.equal(bobInvite.status, 200, JSON.stringify(bobInvite.body));
      const bobPassword = madePassword();
      const wrongPassword = madePassword();
      const nextPassword = madePassword();
      secretsToNeverLeak.push(bobPassword, wrongPassword, nextPassword);

      const bobMade = await step.createWithPassword(tokenIn(bobInvite.body.link as string, "join"), "Bob Alpha", bobPassword);
      assert.equal(bobMade.status, 200, JSON.stringify(bobMade.body));
      const bobInitialSession = sessionOf(bobMade);
      secretsToNeverLeak.push(bobInitialSession.cookieValue);
      const bobId = (await step.whoIs(bobInitialSession.headers)).principal.user.id as string;

      // Setup Org B ("beta") with its own admin Zoe (password) to verify strict cross-org isolation.
      await server.organization("beta", "Beta Corp");
      const zoe = await server.person("zoe", "owner", "beta");

      // 2. Password sign-in: unknown email -> 401 and zero audit records; wrong password -> unauthenticated audit; right password -> done audit.
      const unknownSignIn = await step.password("nobody@unknown.example", wrongPassword);
      assert.equal(unknownSignIn.status, 401);

      const badPw = await step.password("bob@alpha.example", wrongPassword);
      assert.equal(badPw.status, 401);

      const goodPw = await step.password("bob@alpha.example", bobPassword);
      assert.equal(goodPw.status, 200, JSON.stringify(goodPw.body));
      const bobSession = sessionOf(goodPw);
      secretsToNeverLeak.push(bobSession.cookieValue);
      const bob = bobSession.headers;

      // 3. Password change: wrong current password -> unauthenticated audit; valid change -> done audit.
      const badChange = await server.call("PUT", accountRoutes.setPassword, { current: wrongPassword, password: nextPassword }, bob);
      assert.equal(badChange.status, 401);
      const goodChange = await server.call("PUT", accountRoutes.setPassword, { current: bobPassword, password: nextPassword }, bob);
      assert.equal(goodChange.status, 200, JSON.stringify(goodChange.body));

      // 4. 2SV enrollment + password+2SV sign-in (failure + success).
      const started2sv = await server.call("POST", accountRoutes.secondStep, {}, bob);
      assert.equal(started2sv.status, 200, JSON.stringify(started2sv.body));
      const totpSecret = started2sv.body.secret as string;
      const validTotpNow = codeAt(totpSecret, stepAt(Date.now()));
      const wrongTotp = validTotpNow === "000000" ? "111111" : "000000";
      secretsToNeverLeak.push(totpSecret, started2sv.body.uri as string);

      const badConfirm = await server.call("PUT", accountRoutes.secondStep, { code: wrongTotp }, bob);
      assert.equal(badConfirm.status, 400);
      const goodConfirm = await server.call("PUT", accountRoutes.secondStep, { code: validTotpNow }, bob);
      assert.equal(goodConfirm.status, 200, JSON.stringify(goodConfirm.body));
      const recoveryCodes = goodConfirm.body.recoveryCodes as string[];
      secretsToNeverLeak.push(...recoveryCodes);

      const pwStep = await step.password("bob@alpha.example", nextPassword);
      assert.equal(pwStep.status, 200);
      assert.equal(pwStep.body.step, "code");
      const ticket = pwStep.body.ticket as string;
      secretsToNeverLeak.push(ticket);

      const badCode = await step.code(ticket, wrongTotp);
      assert.equal(badCode.status, 401);
      // Use a recovery code for the second step (TOTP step was just used on confirm).
      const usedRecovery = recoveryCodes[0];
      const goodCode = await step.code(ticket, usedRecovery);
      assert.equal(goodCode.status, 200, JSON.stringify(goodCode.body));
      const bob2svSession = sessionOf(goodCode);
      secretsToNeverLeak.push(bob2svSession.cookieValue);

      // 5. Passkey sign-in (unknown passkey -> no audit; forged challenge for Ada's passkey -> unauthenticated audit; valid passkey -> done audit; add passkey -> done audit).
      const unknownPasskey = await step.passkey(softwareAuthenticator());
      assert.equal(unknownPasskey.response.status, 401);

      const forgedAssertion = adaDevice.get({ challenge: "not-a-real-challenge", rpId: "127.0.0.1", timeout: 1000, userVerification: "required", allowCredentials: [] }, PAGE);
      secretsToNeverLeak.push(forgedAssertion.response.signature, forgedAssertion.response.clientDataJSON, forgedAssertion.response.authenticatorData);
      const badPasskey = await server.call("POST", accountRoutes.passkey, { credential: forgedAssertion }, page);
      assert.equal(badPasskey.status, 401);

      const goodPasskey = await step.passkey(adaDevice);
      assert.equal(goodPasskey.response.status, 200, JSON.stringify(goodPasskey.response.body));
      const adaAgain = sessionOf(goodPasskey.response);
      secretsToNeverLeak.push(
        adaAgain.cookieValue,
        goodPasskey.assertion.response.signature,
        goodPasskey.assertion.response.clientDataJSON,
        goodPasskey.assertion.response.authenticatorData,
      );

      const secondKey = softwareAuthenticator("EdDSA", false);
      const addedKey = await step.addPasskey(adaAgain.headers, secondKey, "Backup key");
      assert.equal(addedKey.status, 200, JSON.stringify(addedKey.body));
      const goodSecurityKey = await step.passkey(secondKey);
      assert.equal(goodSecurityKey.response.status, 200, JSON.stringify(goodSecurityKey.response.body));
      const adaKeySession = sessionOf(goodSecurityKey.response);
      secretsToNeverLeak.push(
        adaKeySession.cookieValue,
        goodSecurityKey.assertion.response.signature,
        goodSecurityKey.assertion.response.clientDataJSON,
        goodSecurityKey.assertion.response.authenticatorData,
      );

      // 6. Interactive OAuth: /oauth/consent (deny, approve, policy blocked) and /oauth/token (PKCE fail, code exchange, refresh, replay, confidential SSO secret fail).
      const reg = await server.call("POST", "/workspace-api/oauth/register", {
        client_name: "Audit Notes App",
        redirect_uris: ["http://127.0.0.1/callback"],
      });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
      const clientId = reg.body.client_id as string;

      const verifier = randomBytes(32).toString("base64url");
      const badVerifier = randomBytes(32).toString("base64url");
      secretsToNeverLeak.push(verifier, badVerifier);
      const authRequest = {
        response_type: "code",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:53682/callback",
        scope: "read write",
        state: "state-audit-1",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      };

      // 6a. User denies consent.
      const deniedConsent = await server.call("POST", "/workspace-api/oauth/consent", { ...authRequest, approve: false }, bob);
      assert.equal(deniedConsent.status, 200, JSON.stringify(deniedConsent.body));
      assert.equal(new URL(deniedConsent.body.redirect).searchParams.get("error"), "access_denied");

      // 6b. User approves consent.
      const approvalBody = await server.approval(authRequest, bob);
      const approvedConsent = await server.call("POST", "/workspace-api/oauth/consent", approvalBody, bob);
      assert.equal(approvedConsent.status, 200, JSON.stringify(approvedConsent.body));
      const authCode = new URL(approvedConsent.body.redirect).searchParams.get("code")!;
      assert.ok(authCode);
      secretsToNeverLeak.push(authCode);

      // 6c. /oauth/token with bad PKCE verifier -> refused & audited.
      const badPkce = await server.token({
        grant_type: "authorization_code",
        client_id: clientId,
        code: authCode,
        redirect_uri: authRequest.redirect_uri,
        code_verifier: badVerifier,
      });
      assert.equal(badPkce.status, 400);
      assert.equal(badPkce.body.error, "invalid_grant");

      // 6d. /oauth/token with valid PKCE verifier -> succeeds & audited.
      const issued = await server.token({
        grant_type: "authorization_code",
        client_id: clientId,
        code: authCode,
        redirect_uri: authRequest.redirect_uri,
        code_verifier: verifier,
      });
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      const accessToken = issued.body.access_token as string;
      const refreshToken = issued.body.refresh_token as string;
      secretsToNeverLeak.push(accessToken, refreshToken);

      // 6e. /oauth/token refresh_token -> succeeds & audited.
      const renewed = await server.token({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
      });
      assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
      secretsToNeverLeak.push(renewed.body.access_token as string, renewed.body.refresh_token as string);

      // 6f. Replay old refresh_token -> refused & audited as token_replayed.
      const replayedRefresh = await server.token({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
      });
      assert.equal(replayedRefresh.status, 400);
      assert.equal(replayedRefresh.body.error, "invalid_grant");

      // 6g. Admin blocks app -> consent attempt refused by policy & audited.
      const blockedPolicy = await server.capability("identity.client.policy", { id: clientId, policy: "blocked" }, ada);
      assert.equal(blockedPolicy.status, 200, JSON.stringify(blockedPolicy.body));
      const blockedConsent = await server.call("POST", "/workspace-api/oauth/consent", approvalBody, bob);
      assert.equal(blockedConsent.status, 200, JSON.stringify(blockedConsent.body));
      assert.equal(new URL(blockedConsent.body.redirect).searchParams.get("error"), "access_denied");

      // 6h. Confidential SSO app wrong client_secret at /oauth/token -> refused & audited without leaking secret.
      const createdSso = await server.capability(ssoAppCapabilities.create.id, {
        name: "Confidential Tool",
        kind: "confidential",
        redirectUris: ["https://tool.alpha.example/cb"],
        claims: ["email"],
      }, ada);
      assert.equal(createdSso.status, 200, JSON.stringify(createdSso.body));
      const ssoIssue = createdSso.body as SsoAppIssue;
      const wrongClientSecret = `wrong-secret-${randomBytes(12).toString("base64url")}`;
      secretsToNeverLeak.push(ssoIssue.secret!, wrongClientSecret);
      const badSecretToken = await server.token({
        grant_type: "authorization_code",
        client_id: ssoIssue.app.id,
        client_secret: wrongClientSecret,
        code: "irrelevant-code",
        redirect_uri: "https://tool.alpha.example/cb",
        code_verifier: verifier,
      });
      assert.equal(badSecretToken.status, 401);

      // 7. Inspect Org A's audit log via `admin.audit.list`!
      const orgAAuditRes = await server.capability("admin.audit.list", { kind: "identity.", limit: 200 }, ada);
      assert.equal(orgAAuditRes.status, 200, JSON.stringify(orgAAuditRes.body));
      const records = orgAAuditRes.body as AuditEntry[];

      // Password sign-in audit assertions
      assert.ok(records.some((r) =>
        r.capability === PASSWORD_SIGN_IN_AUDIT && r.outcome === "unauthenticated"
        && r.actor.id === bobId && r.operation?.method === "password" && r.operation?.reason === "wrong_password"),
      "wrong password sign-in is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSWORD_SIGN_IN_AUDIT && r.outcome === "done"
        && r.actor.id === bobId && r.operation?.method === "password"),
      "successful password sign-in is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSWORD_SIGN_IN_AUDIT && r.outcome === "unauthenticated"
        && r.actor.id === bobId && r.operation?.method === "password_2sv" && r.operation?.reason === "wrong_code"),
      "wrong 2SV code during password sign-in is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSWORD_SIGN_IN_AUDIT && r.outcome === "done"
        && r.actor.id === bobId && r.operation?.method === "password_2sv"),
      "completed password+2SV sign-in is audited");
      assert.ok(!records.some((r) => JSON.stringify(r).includes("nobody@unknown.example")),
        "unknown email sign-in creates no audit record");

      // Password change & 2SV enrollment audit assertions
      assert.ok(records.some((r) =>
        r.capability === PASSWORD_SET_AUDIT && r.outcome === "unauthenticated"
        && r.actor.id === bobId && r.operation?.reason === "wrong_current_password"),
      "failed password change is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSWORD_SET_AUDIT && r.outcome === "done"
        && r.actor.id === bobId && r.operation?.mode === "change"),
      "successful password change is audited");
      assert.ok(records.some((r) =>
        r.capability === SECOND_STEP_ENABLE_AUDIT && r.outcome === "unauthenticated" && r.actor.id === bobId),
      "failed 2SV confirmation is audited");
      assert.ok(records.some((r) =>
        r.capability === SECOND_STEP_ENABLE_AUDIT && r.outcome === "done" && r.actor.id === bobId),
      "2SV enablement is audited");

      // Passkey sign-in & add passkey audit assertions
      assert.ok(records.some((r) =>
        r.capability === PASSKEY_SIGN_IN_AUDIT && r.outcome === "unauthenticated"
        && r.actor.id === adaId && r.operation?.reason === "invalid_challenge" && Boolean(r.operation?.passkeyId)),
      "failed passkey sign-in for known passkey is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSKEY_SIGN_IN_AUDIT && r.outcome === "done"
        && r.actor.id === adaId && r.operation?.method === "passkey" && Boolean(r.operation?.passkeyId)),
      "successful synced passkey sign-in is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSKEY_SIGN_IN_AUDIT && r.outcome === "done"
        && r.actor.id === adaId && r.operation?.method === "key" && Boolean(r.operation?.passkeyId)),
      "successful security key sign-in is audited");
      assert.ok(records.some((r) =>
        r.capability === PASSKEY_ADD_AUDIT && r.outcome === "done" && r.actor.id === adaId),
      "adding a passkey is audited");

      // Interactive OAuth consent audit assertions
      const consentRecords = records.filter((r) => r.capability === OAUTH_CONSENT_AUDIT);
      assert.ok(consentRecords.some((r) =>
        r.outcome === "forbidden" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.decision === "denied" && r.operation?.reason === "user_denied" && !r.operation?.grantId),
      "user-denied OAuth consent is audited");
      const approvedRecord = consentRecords.find((r) =>
        r.outcome === "done" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.decision === "approved");
      assert.ok(approvedRecord, "approved OAuth consent is audited");
      assert.ok(approvedRecord.operation?.grantId, "approved OAuth consent includes grantId");
      assert.deepEqual(approvedRecord.operation?.scopes, ["read", "write"]);
      assert.ok(consentRecords.some((r) =>
        r.outcome === "forbidden" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.decision === "denied" && r.operation?.reason === "policy_refused"),
      "policy-blocked OAuth consent is audited");

      // Interactive OAuth token audit assertions
      const tokenRecords = records.filter((r) => r.capability === OAUTH_TOKEN_AUDIT);
      assert.ok(tokenRecords.some((r) =>
        r.outcome === "forbidden" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.grantType === "authorization_code" && r.operation?.reason === "invalid_pkce_verifier"),
      "PKCE failure at /oauth/token is audited");
      assert.ok(tokenRecords.some((r) =>
        r.outcome === "done" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.grantId === approvedRecord.operation?.grantId && r.operation?.grantType === "authorization_code"),
      "authorization_code exchange at /oauth/token is audited");
      assert.ok(tokenRecords.some((r) =>
        r.outcome === "done" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.grantId === approvedRecord.operation?.grantId && r.operation?.grantType === "refresh_token"),
      "refresh_token exchange at /oauth/token is audited");
      assert.ok(tokenRecords.some((r) =>
        r.outcome === "forbidden" && r.actor.id === bobId && r.operation?.clientId === clientId
        && r.operation?.grantType === "refresh_token" && r.operation?.reason === "token_replayed"),
      "replayed refresh_token at /oauth/token is audited");
      assert.ok(tokenRecords.some((r) =>
        r.outcome === "forbidden" && r.operation?.clientId === ssoIssue.app.id
        && r.operation?.grantType === "authorization_code" && r.operation?.reason === "invalid_client"),
      "invalid client_secret at /oauth/token is audited");

      // 8. Admin Reports (`admin.report.trends`) picks up workspace sign-ins and failed sign-ins automatically.
      // Populate Org A to 10 active non-guest members so Part S.1 minimum group size (default 10) permits aggregate trends.
      for (let i = 1; i <= 8; i++) {
        await server.person(`alpha-member-${i}`, "member");
      }
      const trendsRes = await server.capability("admin.report.trends", { days: 7 }, ada);
      assert.equal(trendsRes.status, 200, JSON.stringify(trendsRes.body));
      assert.ok(trendsRes.body.totals.signIns >= 3, `expected >= 3 sign-ins in trends, got ${trendsRes.body.totals.signIns}`);
      assert.ok(trendsRes.body.totals.failedSignIns >= 3, `expected >= 3 failed sign-ins in trends, got ${trendsRes.body.totals.failedSignIns}`);

      // 9. Zero secret/credential/code/token leakage anywhere in audit log!
      const serialized = JSON.stringify(records);
      for (const secretValue of secretsToNeverLeak) {
        assert.ok(secretValue.length >= 6, "sanity check secret length");
        assert.equal(serialized.includes(secretValue), false, `audit log must never contain secret material`);
      }

      // 10. Cross-organization isolation: Org B's admin ("beta") sees ZERO of Org A's sign-in or OAuth records!
      const orgBAuditRes = await server.capability("admin.audit.list", { kind: "identity.", limit: 200 }, zoe);
      assert.equal(orgBAuditRes.status, 200, JSON.stringify(orgBAuditRes.body));
      const orgBRecords = orgBAuditRes.body as AuditEntry[];
      assert.equal(orgBRecords.length, 0, `Org B should see zero Org A identity audit records, saw ${JSON.stringify(orgBRecords)}`);
    });
}
