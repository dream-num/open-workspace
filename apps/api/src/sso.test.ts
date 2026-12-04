import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import { inflateRawSync } from "node:zlib";
import {
  OIDC_SIGN_IN_FAILED_AUDIT, OIDC_SIGN_IN_SUCCEEDED_AUDIT, SAML_SIGN_IN_FAILED_AUDIT, SAML_SIGN_IN_SUCCEEDED_AUDIT,
  ssoProviderCapabilities as ops, ssoRoutes, type PublicSsoProvider, type SsoProvider,
} from "@open-workspace/core/sso";
import { ssoAppCapabilities as appOps, type SsoAppIssue } from "@open-workspace/core/sign-in-service";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Single sign-on both ways (BP18 Step F, ADP-060):
 *  1. Organization-managed SAML 2.0 Service Provider: SP metadata XML, domain-scoped discovery, HTTP-Redirect
 *     AuthnRequest, HTTP-POST ACS with strict XMLDSig verification, replay protection, XSW/XXE/expiry/audience/
 *     domain-mismatch refusal, cross-tenant & owner/deployment-admin hijack defense, and SAML sign-in audit events.
 *  2. Organization-managed OIDC external IdP: PKCE authorization code flow against a live stand-in OIDC IdP,
 *     sealed client secrets never exposed by HTTP or MCP, disable/update/remove lifecycle.
 *  3. Workspace as OIDC Identity Provider (`identity.ssoapp.*`) over HTTP and MCP, never exposing secrets after issue.
 *
 * Verified over HTTP and MCP on both SQLite and PostgreSQL.
 */

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

async function workspace(context: TestContext, engine: (typeof engines)[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  return accountsServer(context, postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {});
}

/* ---- Independent pure-Node X.509 certificate + SAML 2.0 XMLDSig generator ---- */

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTag = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derInt = (value: Buffer | number) => {
  const raw = typeof value === "number" ? Buffer.from([value]) : value;
  const padded = raw[0] & 0x80 ? Buffer.concat([Buffer.from([0]), raw]) : raw;
  return derTag(0x02, padded);
};
const derBitString = (bytes: Buffer) => derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const derOid = (oid: number[]) => {
  const out = [oid[0] * 40 + oid[1]];
  for (let i = 2; i < oid.length; i++) {
    let v = oid[i];
    const parts = [v & 0x7f];
    while ((v >>= 7) > 0) parts.unshift((v & 0x7f) | 0x80);
    out.push(...parts);
  }
  return derTag(0x06, Buffer.from(out));
};
const derUtcTime = (date: Date) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return derTag(0x17, Buffer.from(`${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`, "ascii"));
};

function makeCert(cn = "idp.acme.example") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const algId = derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00]));
  const name = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(cn, "utf8")))));
  const now = new Date();
  const tbs = derSeq(
    derTag(0xa0, derInt(2)), derInt(Buffer.from([0x01, 0x02, 0x03, 0x05])), algId, name,
    derSeq(derUtcTime(new Date(now.getTime() - 60_000)), derUtcTime(new Date(now.getTime() + 365 * 86_400_000))),
    name, spki,
  );
  const body = derSeq(tbs, algId, derBitString(sign("sha256", tbs, privateKey))).toString("base64");
  const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;
  return { pem, body, privateKey };
}

const SAML_P = "urn:oasis:names:tc:SAML:2.0:protocol";
const SAML_A = "urn:oasis:names:tc:SAML:2.0:assertion";
const DS_NS = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENV_SIG = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

/** Builds a canonically ordered SAML Assertion XML and signs it with RSA-SHA256 enveloped XMLDSig. */
function buildSignedAssertion(privateKey: KeyObject, opts: {
  id: string; issuer: string; nameId: string; email: string; displayName: string;
  recipient: string; inResponseTo: string; audience: string; notBefore: string; notOnOrAfter: string;
  certBody?: string;
}) {
  // Attributes are already in exc-c14n canonical order and empty elements use explicit closing tags.
  const assertionCore = `<saml:Assertion xmlns:saml="${SAML_A}" ID="${opts.id}" IssueInstant="${opts.notBefore}" Version="2.0">`
    + `<saml:Issuer>${opts.issuer}</saml:Issuer>`
    + `<saml:Subject>`
    + `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${opts.nameId}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`
    + `<saml:SubjectConfirmationData InResponseTo="${opts.inResponseTo}" NotOnOrAfter="${opts.notOnOrAfter}" Recipient="${opts.recipient}"></saml:SubjectConfirmationData>`
    + `</saml:SubjectConfirmation>`
    + `</saml:Subject>`
    + `<saml:Conditions NotBefore="${opts.notBefore}" NotOnOrAfter="${opts.notOnOrAfter}">`
    + `<saml:AudienceRestriction><saml:Audience>${opts.audience}</saml:Audience></saml:AudienceRestriction>`
    + `</saml:Conditions>`
    + `<saml:AttributeStatement>`
    + `<saml:Attribute Name="email"><saml:AttributeValue>${opts.email}</saml:AttributeValue></saml:Attribute>`
    + `<saml:Attribute Name="displayName"><saml:AttributeValue>${opts.displayName}</saml:AttributeValue></saml:Attribute>`
    + `</saml:AttributeStatement>`
    + `</saml:Assertion>`;

  const digest = createHash("sha256").update(assertionCore, "utf8").digest("base64");
  const signedInfo = `<ds:SignedInfo xmlns:ds="${DS_NS}">`
    + `<ds:CanonicalizationMethod Algorithm="${EXC_C14N}"></ds:CanonicalizationMethod>`
    + `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>`
    + `<ds:Reference URI="#${opts.id}">`
    + `<ds:Transforms>`
    + `<ds:Transform Algorithm="${ENV_SIG}"></ds:Transform>`
    + `<ds:Transform Algorithm="${EXC_C14N}"></ds:Transform>`
    + `</ds:Transforms>`
    + `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>`
    + `<ds:DigestValue>${digest}</ds:DigestValue>`
    + `</ds:Reference>`
    + `</ds:SignedInfo>`;
  const sigValue = sign("sha256", Buffer.from(signedInfo, "utf8"), privateKey).toString("base64");
  const keyInfo = opts.certBody ? `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${opts.certBody}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>` : "";
  const signature = `<ds:Signature xmlns:ds="${DS_NS}">${signedInfo}<ds:SignatureValue>${sigValue}</ds:SignatureValue>${keyInfo}</ds:Signature>`;
  const afterIssuer = assertionCore.indexOf("</saml:Issuer>") + "</saml:Issuer>".length;
  return assertionCore.slice(0, afterIssuer) + signature + assertionCore.slice(afterIssuer);
}

function wrapSamlResponse(assertionXml: string, opts: { destination: string; inResponseTo: string; issuer: string; nowIso: string; extra?: string }) {
  return `<samlp:Response xmlns:samlp="${SAML_P}" xmlns:saml="${SAML_A}" Destination="${opts.destination}" ID="_resp_${Date.now()}" InResponseTo="${opts.inResponseTo}" IssueInstant="${opts.nowIso}" Version="2.0">`
    + `<saml:Issuer>${opts.issuer}</saml:Issuer>`
    + `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>`
    + (opts.extra ?? "")
    + assertionXml
    + `</samlp:Response>`;
}

function extractCookie(setCookie: string | string[] | undefined, prefix: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((item) => item.startsWith(`${prefix}=`));
  assert.ok(found, `expected Set-Cookie starting with ${prefix}=, got ${JSON.stringify(list)}`);
  return found.split(";")[0];
}

/** Extracts AuthnRequest ID & RelayState from a SAML HTTP-Redirect start response. */
function parseSamlStart(location: string) {
  const url = new URL(location);
  const relayState = url.searchParams.get("RelayState")!;
  const deflated = Buffer.from(url.searchParams.get("SAMLRequest")!, "base64");
  const xml = inflateRawSync(deflated).toString("utf8");
  const match = /\bID="([^"]+)"/.exec(xml);
  assert.ok(match, `expected ID in AuthnRequest XML: ${xml}`);
  return { relayState, requestId: match[1], xml };
}

/* ---- Lightweight stand-in OIDC IdP over local HTTP ---- */

async function startStandInOidcIdp(
  context: TestContext,
  expectedSecret: string,
  userClaims: { sub: string; email: string; name?: string },
  options: {
    discoveryOverride?: Record<string, unknown>;
    discoveryRedirect?: string;
    tokenRedirect?: string;
    userinfo?: Record<string, unknown>;
  } = {},
) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "standin-1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { nonce?: string; challenge?: string; clientId: string; redirectUri: string }>();
  let issuer = "";

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      if (options.discoveryRedirect) {
        res.writeHead(302, { location: options.discoveryRedirect });
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        ...(options.userinfo ? { userinfo_endpoint: `${issuer}/userinfo` } : {}),
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        ...options.discoveryOverride,
      }));
    }
    if (url.pathname === "/userinfo" && options.userinfo) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ sub: userClaims.sub, ...options.userinfo }));
    }
    if (url.pathname === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (url.pathname === "/authorize") {
      const code = `code-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      codes.set(code, {
        nonce: url.searchParams.get("nonce") ?? undefined,
        challenge: url.searchParams.get("code_challenge") ?? undefined,
        clientId: url.searchParams.get("client_id") ?? "",
        redirectUri: url.searchParams.get("redirect_uri") ?? "",
      });
      const redirect = new URL(url.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: redirect.href });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      if (options.tokenRedirect) {
        res.writeHead(302, { location: options.tokenRedirect });
        return res.end();
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const auth = req.headers.authorization ?? "";
      let presentedSecret = body.get("client_secret") ?? "";
      if (auth.startsWith("Basic ")) {
        const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
        presentedSecret = decodeURIComponent(decoded.slice(decoded.indexOf(":") + 1));
      }
      if (presentedSecret !== expectedSecret) {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "invalid_client" }));
      }
      const entry = codes.get(body.get("code") ?? "");
      if (!entry) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "invalid_grant" }));
      }
      codes.delete(body.get("code")!);
      const verifier = body.get("code_verifier") ?? "";
      if (entry.challenge && createHash("sha256").update(verifier).digest("base64url") !== entry.challenge) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "invalid_grant" }));
      }
      const iat = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "standin-1" })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({
        iss: issuer, sub: userClaims.sub, aud: entry.clientId, iat, exp: iat + 3600,
        ...(entry.nonce ? { nonce: entry.nonce } : {}),
        email: userClaims.email, email_verified: true,
        ...(userClaims.name !== undefined ? { name: userClaims.name } : {}),
      })).toString("base64url");
      const sig = sign("sha256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ access_token: "at-standin", token_type: "Bearer", expires_in: 3600, id_token: `${header}.${payload}.${sig}` }));
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  issuer = `http://127.0.0.1:${address.port}`;
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { issuer };
}

for (const engine of engines) {
  test(`${engine}: SAML 2.0 SP full sign-in, security gauntlet (invalid sig, XSW, XXE, expired, audience, replay, domain, hijack), tenant isolation, and SAML audit events`,
    { skip: needsPostgres(engine) }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person, organization, database } = server;
      const grace = await person("grace", "owner");
      await database.accounts.addAdministrator("grace@example.com", Date.now());
      await database.accounts.claimAdministrator("grace@example.com", "grace");

      // Create Org A (Acme) and Org B (Beta) with verified domain beta.example.
      await organization("acme", "Acme Corp");
      await organization("beta", "Beta Corp");
      const acmeAdmin = await person("alice", "admin", "acme");
      const acmeOwner = await person("owner-acme", "owner", "acme");
      await database.accounts.putUser({ id: "owner-acme", name: "Acme Owner", email: "owner@acme.example" }, Date.now(), true);
      const betaAdmin = await person("bob", "admin", "beta");
      await database.organization.putDomain({ domain: "beta.example", workspace: "beta", verification: "v", verifiedAt: Date.now(), addedAt: Date.now() });
      // Invite sam@acme.example to BOTH Acme and Beta to verify org SSO only admits into Acme (not Beta!).
      await capability("organization.invitation.create", { email: "sam@acme.example", role: "member" }, acmeAdmin);
      await capability("organization.invitation.create", { email: "sam@acme.example", role: "member" }, betaAdmin);

      const idpCert = makeCert("idp.acme.example");
      const attackerCert = makeCert("evil.example");
      const idpEntityId = "https://idp.acme.example/metadata";
      const ssoUrl = "https://idp.acme.example/sso";

      // Tenant isolation: Acme admin cannot claim Beta's verified domain.
      const stolenDomain = await capability(ops.create.id, {
        protocol: "saml", name: "Fake Beta", domains: ["beta.example"], idpEntityId, ssoUrl, certificate: idpCert.pem,
      }, acmeAdmin);
      assert.equal(stolenDomain.status, 403);

      // Acme admin configures SAML 2.0 SP for acme.example.
      const created = await capability(ops.create.id, {
        protocol: "saml", name: "Acme SAML", domains: ["acme.example"], idpEntityId, ssoUrl, certificate: idpCert.pem,
      }, acmeAdmin);
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const saml = created.body as SsoProvider;
      assert.equal(saml.protocol, "saml");
      assert.equal(saml.spEntityId, `${PAGE}${ssoRoutes.samlMetadata(saml.id)}`);
      assert.equal(saml.acsUrl, `${PAGE}${ssoRoutes.samlAcs(saml.id)}`);
      assert.ok(saml.certificateFingerprint);

      // Cross-tenant isolation: Beta admin cannot read, update, or delete Acme's provider.
      assert.equal((await capability(ops.get.id, { id: saml.id }, betaAdmin)).status, 404);
      assert.equal((await capability(ops.update.id, { id: saml.id, expectedVersion: 1, name: "Hacked" }, betaAdmin)).status, 404);
      assert.deepEqual((await capability(ops.remove.id, { id: saml.id }, betaAdmin)).body, { removed: false });

      // SP metadata XML endpoint serves valid SAML 2.0 SP metadata.
      const metadata = await call("GET", ssoRoutes.samlMetadata(saml.id));
      assert.equal(metadata.status, 200);
      assert.match(String(metadata.headers["content-type"]), /application\/samlmetadata\+xml/);
      assert.match(String(metadata.body), new RegExp(saml.acsUrl!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      // Domain-scoped discovery returns Acme SAML for acme.example and nothing for unrelated domains.
      const discAcme = await call("POST", ssoRoutes.discover, { email: "sam@acme.example" });
      assert.deepEqual((discAcme.body.providers as PublicSsoProvider[]).map((p) => p.name), ["Acme SAML"]);
      const discOther = await call("POST", ssoRoutes.discover, { email: "stranger@other.example" });
      assert.deepEqual(discOther.body.providers, []);

      // Helper to initiate SAML start and POST a response to ACS.
      async function samlAttempt(makeXml: (req: { requestId: string; nowIso: string; notOnOrAfter: string }) => string) {
        const start = await call("GET", `${ssoRoutes.samlStart(saml.id)}?return=%23%2Ffiles`);
        assert.equal(start.status, 302);
        const attemptCookie = extractCookie(start.headers["set-cookie"], "ow_org_saml");
        const { relayState, requestId } = parseSamlStart(String(start.headers.location));
        const now = Date.now();
        const xml = makeXml({
          requestId,
          nowIso: new Date(now - 10_000).toISOString(),
          notOnOrAfter: new Date(now + 5 * 60_000).toISOString(),
        });
        const formBody = new URLSearchParams({
          SAMLResponse: Buffer.from(xml, "utf8").toString("base64"),
          RelayState: relayState,
        }).toString();
        const acs = await call("POST", ssoRoutes.samlAcs(saml.id), formBody, {
          "content-type": "application/x-www-form-urlencoded",
          cookie: attemptCookie,
        });
        return { acs, formBody, attemptCookie, requestId, relayState };
      }

      // 1. Valid SAML 2.0 sign-in for sam@acme.example!
      const validId = `_assert_valid_${Date.now()}`;
      const good = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => wrapSamlResponse(
        buildSignedAssertion(idpCert.privateKey, {
          id: validId, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Sam Acme",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter, certBody: idpCert.body,
        }),
        { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
      ));
      assert.equal(good.acs.status, 302);
      assert.equal(good.acs.headers.location, `${PAGE}/#/files`);
      const samCookie = extractCookie(good.acs.headers["set-cookie"], "ow_session");
      const samSession = await call("GET", "/workspace-api/session", undefined, { cookie: samCookie });
      assert.equal(samSession.body.principal.user.email, "sam@acme.example");
      assert.equal(samSession.body.principal.workspace.id, "acme");
      // Tenant isolation: Sam was NOT admitted to Beta Corp even though Beta invited sam@acme.example!
      assert.deepEqual((samSession.body.workspaces as { id: string }[]).map((w) => w.id), ["acme"]);
      assert.deepEqual(samSession.body.invitations, [], "unverified-domain org SSO user must not see other orgs' invitations");

      // 2. Replay attack: reusing the same Assertion ID in a fresh attempt is rejected!
      const replayed = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => wrapSamlResponse(
        buildSignedAssertion(idpCert.privateKey, {
          id: validId, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Sam Acme",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter,
        }),
        { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
      ));
      assert.match(String(replayed.acs.headers.location), /sign-in-error=failed/);
      assert.equal(String(replayed.acs.headers["set-cookie"]).includes("ow_session="), false);

      // 3. Invalid signature (attacker key with attacker cert embedded in KeyInfo).
      const badSig = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => wrapSamlResponse(
        buildSignedAssertion(attackerCert.privateKey, {
          id: `_assert_bad_${Date.now()}`, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Evil",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter, certBody: attackerCert.body,
        }),
        { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
      ));
      assert.match(String(badSig.acs.headers.location), /sign-in-error=failed/);

      // 4. XML Signature Wrapping (XSW): unsigned sibling assertion injected before legit signed assertion.
      const xsw = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => {
        const legit = buildSignedAssertion(idpCert.privateKey, {
          id: `_assert_xsw_legit_${Date.now()}`, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Sam",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter,
        });
        const evil = `<saml:Assertion xmlns:saml="${SAML_A}" ID="_evil_xsw" IssueInstant="${nowIso}" Version="2.0">`
          + `<saml:Issuer>${idpEntityId}</saml:Issuer><saml:Subject><saml:NameID>boss@acme.example</saml:NameID></saml:Subject></saml:Assertion>`;
        return wrapSamlResponse(evil + legit, { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso });
      });
      assert.match(String(xsw.acs.headers.location), /sign-in-error=failed/);

      // 5. XXE / DOCTYPE injection rejected.
      const xxe = await samlAttempt(({ requestId, nowIso }) =>
        `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>`
        + wrapSamlResponse("", { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso }),
      );
      assert.match(String(xxe.acs.headers.location), /sign-in-error=failed/);

      // 6. Expired assertion rejected.
      const expired = await samlAttempt(({ requestId }) => {
        const past = new Date(Date.now() - 15 * 60_000).toISOString();
        return wrapSamlResponse(
          buildSignedAssertion(idpCert.privateKey, {
            id: `_assert_exp_${Date.now()}`, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Sam",
            recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: past, notOnOrAfter: past,
          }),
          { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso: past },
        );
      });
      assert.match(String(expired.acs.headers.location), /sign-in-error=failed/);

      // 7. Wrong audience rejected.
      const wrongAud = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => wrapSamlResponse(
        buildSignedAssertion(idpCert.privateKey, {
          id: `_assert_aud_${Date.now()}`, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Sam",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: "https://wrong-sp.example/metadata", notBefore: nowIso, notOnOrAfter,
        }),
        { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
      ));
      assert.match(String(wrongAud.acs.headers.location), /sign-in-error=failed/);

      // 8. Domain mismatch rejected (IdP returns email outside configured domains).
      const wrongDomain = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => wrapSamlResponse(
        buildSignedAssertion(idpCert.privateKey, {
          id: `_assert_dom_${Date.now()}`, issuer: idpEntityId, nameId: "bob@beta.example", email: "bob@beta.example", displayName: "Bob",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter,
        }),
        { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
      ));
      assert.match(String(wrongDomain.acs.headers.location), /sign-in-error=not-allowed/);

      // 9. Owner hijack defense: org SAML IdP cannot claim/hijack an organization owner account by email.
      const hijackOwner = await samlAttempt(({ requestId, nowIso, notOnOrAfter }) => wrapSamlResponse(
        buildSignedAssertion(idpCert.privateKey, {
          id: `_assert_own_${Date.now()}`, issuer: idpEntityId, nameId: "owner@acme.example", email: "owner@acme.example", displayName: "Spoofed Owner",
          recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter,
        }),
        { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
      ));
      assert.match(String(hijackOwner.acs.headers.location), /sign-in-error=not-allowed/);
      assert.ok(acmeOwner);
      assert.ok(grace);

      // 10. SAML audit log records are visible and filterable by `identity.saml.`!
      const samlAudit = (await capability("admin.audit.list", { kind: "identity.saml.", limit: 50 }, acmeAdmin)).body as { capability: string; outcome: string; operation?: { reason?: string } }[];
      assert.ok(samlAudit.some((entry) => entry.capability === SAML_SIGN_IN_SUCCEEDED_AUDIT && entry.outcome === "done"));
      const failureReasons = new Set(samlAudit.filter((entry) => entry.capability === SAML_SIGN_IN_FAILED_AUDIT).map((entry) => entry.operation?.reason));
      for (const expectedReason of ["replay", "invalid_signature", "xsw_rejected", "xxe_rejected", "expired", "audience_mismatch", "domain_mismatch", "protected_account"]) {
        assert.ok(failureReasons.has(expectedReason), `expected SAML audit failure reason "${expectedReason}" in ${JSON.stringify([...failureReasons])}`);
      }
    });

  test(`${engine}: org OIDC IdP full sign-in, sealed client secret never exposed, and HTTP + MCP lifecycle for SSO providers and SSO apps`,
    { skip: needsPostgres(engine) }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person, app, mcp } = server;
      const grace = await person("grace", "admin");
      const clientSecret = "super-secret-oidc-987654321";
      const standIn = await startStandInOidcIdp(context, clientSecret, { sub: "idp-sam", email: "sam@corp.example", name: "Sam Corp" });

      // Invite sam@corp.example into default org.
      await capability("organization.invitation.create", { email: "sam@corp.example", role: "member" }, grace);

      // Open MCP administration and create the org OIDC provider over MCP!
      assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, grace)).status, 200);
      const adminApp = await app("Admin MCP", grace, "read write administer");
      const mcpCreate = await mcp("tools/call", {
        name: "identity_sso_provider_create",
        arguments: {
          protocol: "oidc", name: "Corp OIDC", domains: ["corp.example"],
          issuer: standIn.issuer, clientId: "ow-corp", clientSecret,
        },
      }, adminApp.headers);
      const createText = (mcpCreate.body.result.content as { text: string }[]).map((p) => p.text).join("");
      assert.equal(mcpCreate.body.result.isError, undefined, createText);
      const oidc = JSON.parse(createText) as SsoProvider;
      assert.equal(oidc.hasClientSecret, true);
      assert.equal(createText.includes(clientSecret), false, "clientSecret must never be returned on create");

      // List and get over HTTP and MCP never expose the raw clientSecret.
      const listedHttp = await capability(ops.list.id, {}, grace);
      assert.equal(JSON.stringify(listedHttp.body).includes(clientSecret), false);
      const getMcp = await mcp("tools/call", { name: "identity_sso_provider_get", arguments: { id: oidc.id } }, adminApp.headers);
      assert.equal(JSON.stringify(getMcp.body).includes(clientSecret), false);

      // Complete real PKCE OIDC sign-in through stand-in IdP!
      const start = await call("GET", `${ssoRoutes.oidcStart(oidc.id)}?return=%23%2Ffiles`);
      assert.equal(start.status, 302);
      const oidcCookie = extractCookie(start.headers["set-cookie"], "ow_org_oidc");
      const idpRes = await fetch(String(start.headers.location), { redirect: "manual" });
      assert.equal(idpRes.status, 302);
      const callbackUrl = new URL(idpRes.headers.get("location")!);
      const finished = await call("GET", `${callbackUrl.pathname}${callbackUrl.search}`, undefined, { cookie: oidcCookie });
      assert.equal(finished.status, 302);
      assert.equal(finished.headers.location, `${PAGE}/#/files`);
      const samCookie = extractCookie(finished.headers["set-cookie"], "ow_session");
      const samSession = await call("GET", "/workspace-api/session", undefined, { cookie: samCookie });
      assert.equal(samSession.body.principal.user.email, "sam@corp.example");
      assert.equal(samSession.body.principal.workspace.id, "default");

      // Audit log records OIDC sign-in and never contains the clientSecret.
      const auditRows = (await capability("admin.audit.list", { kind: "identity.", limit: 50 }, grace)).body as { capability: string }[];
      assert.ok(auditRows.some((r) => r.capability === OIDC_SIGN_IN_SUCCEEDED_AUDIT));
      assert.equal(JSON.stringify(auditRows).includes(clientSecret), false);

      // Disable provider -> discovery no longer returns it, start returns 404.
      const disabled = await capability(ops.update.id, { id: oidc.id, expectedVersion: oidc.version, enabled: false }, grace);
      assert.equal(disabled.status, 200);
      assert.deepEqual((await call("POST", ssoRoutes.discover, { email: "sam@corp.example" })).body.providers, []);
      assert.equal((await call("GET", ssoRoutes.oidcStart(oidc.id))).status, 404);

      // Remove over MCP (confirming the destructive action as required by agent permissions).
      const askRemove = await mcp("tools/call", { name: "identity_sso_provider_remove", arguments: { id: oidc.id } }, adminApp.headers);
      if (askRemove.body.result.isError) {
        assert.equal(await server.confirm(askRemove.body.result.structuredContent, grace), true);
        const confirmed = await mcp("tools/call", { name: "identity_sso_provider_remove", arguments: { id: oidc.id } }, adminApp.headers);
        assert.equal(JSON.parse((confirmed.body.result.content as { text: string }[])[0].text).removed, true);
      } else {
        assert.equal(JSON.parse((askRemove.body.result.content as { text: string }[])[0].text).removed, true);
      }

      // Workspace as OIDC IdP (`identity.ssoapp.*`): full create -> list (no secret) -> rotate -> disable -> remove over HTTP + MCP.
      const madeApp = await capability(appOps.create.id, {
        name: "GitLab", redirectUris: ["https://gitlab.example.com/users/auth/openid_connect/callback"], claims: ["profile", "email", "groups"],
      }, grace);
      assert.equal(madeApp.status, 200);
      const issued = madeApp.body as SsoAppIssue;
      assert.ok(issued.secret?.startsWith("owc_"));
      const listAppsMcp = await mcp("tools/call", { name: "identity_ssoapp_list", arguments: {} }, adminApp.headers);
      const listAppsText = (listAppsMcp.body.result.content as { text: string }[]).map((p) => p.text).join("");
      assert.equal(listAppsText.includes(issued.secret!), false, "SSO app secret must never appear in list");
      const rotated = await capability(appOps.rotate.id, { id: issued.app.id }, grace);
      assert.equal(rotated.status, 200);
      assert.notEqual(rotated.body.secret, issued.secret);
      const turnedOff = await capability(appOps.update.id, { id: issued.app.id, expectedVersion: rotated.body.app.version, state: "disabled" }, grace);
      assert.equal(turnedOff.status, 200);
      assert.equal(turnedOff.body.state, "disabled");
      const deleted = await capability(appOps.remove.id, { id: issued.app.id }, grace);
      assert.deepEqual(deleted.body, { removed: true });
    });
}

test("B1 SSRF defense: refuses private/metadata OIDC issuers, loopback HTTP on HTTPS deployments, malicious discovery endpoints, and redirects; fetches UserInfo when name is absent", async (context) => {
  // 1. HTTPS deployment must NEVER allow plain HTTP loopback for OIDC issuer or SAML ssoUrl.
  const httpsServer = await accountsServer(context, { WORKSPACE_URL: "https://workspace.example.com" });
  const httpsAdmin = await httpsServer.person("https-admin", "admin");
  const cert = makeCert("idp.secure.example");
  assert.equal((await httpsServer.capability(ops.create.id, {
    protocol: "oidc", name: "Loopback OIDC", domains: ["secure.example"],
    issuer: "http://127.0.0.1:9999", clientId: "cid", clientSecret: "sec",
  }, httpsAdmin)).status, 400);
  assert.equal((await httpsServer.capability(ops.create.id, {
    protocol: "saml", name: "Loopback SAML", domains: ["secure.example"],
    idpEntityId: "https://idp.secure.example/meta", ssoUrl: "http://127.0.0.1:9999/sso", certificate: cert.pem,
  }, httpsAdmin)).status, 400);

  // 2. Private / link-local / cloud metadata OIDC issuers are rejected on create.
  const server = await accountsServer(context);
  const { call, capability, person } = server;
  const admin = await person("ssrf-admin", "admin");
  for (const badIssuer of ["https://169.254.169.254", "https://10.0.0.1", "https://192.168.1.10"]) {
    const res = await capability(ops.create.id, {
      protocol: "oidc", name: "Bad Issuer", domains: ["ssrf.example"],
      issuer: badIssuer, clientId: "cid", clientSecret: "sec",
    }, admin);
    assert.equal(res.status, 400, `expected 400 for issuer ${badIssuer}, got ${res.status}`);
  }

  // 3. Malicious discovery pointing token_endpoint, jwks_uri, or userinfo_endpoint to private/metadata IPs is refused.
  for (const [label, domain, override] of [
    ["token_endpoint", "evil-token.example", { token_endpoint: "https://169.254.169.254/latest/meta-data/token" }],
    ["jwks_uri", "evil-jwks.example", { jwks_uri: "https://10.0.0.1/jwks" }],
    ["userinfo_endpoint", "evil-userinfo.example", { userinfo_endpoint: "https://169.254.169.254/userinfo" }],
  ] as const) {
    const evilIdp = await startStandInOidcIdp(
      context, "sec-1", { sub: `u-${label}`, email: `u@${domain}`, name: "Evil" },
      { discoveryOverride: override },
    );
    const createdEvil = await capability(ops.create.id, {
      protocol: "oidc", name: `Evil ${label}`, domains: [domain],
      issuer: evilIdp.issuer, clientId: "ow", clientSecret: "sec-1",
    }, admin);
    assert.equal(createdEvil.status, 200, JSON.stringify(createdEvil.body));
    const evilProv = createdEvil.body as SsoProvider;
    const startEvil = await call("GET", ssoRoutes.oidcStart(evilProv.id));
    assert.equal(startEvil.status, 302);
    assert.match(String(startEvil.headers.location), /sign-in-error=failed/, `expected SSRF refusal for ${label}`);
    assert.equal(String(startEvil.headers["set-cookie"]).includes("ow_session="), false);
  }

  // 4. Redirect on OIDC token_endpoint during callback is refused by guardedOidcFetch (no session issued).
  const tokenRedirIdp = await startStandInOidcIdp(
    context, "sec-tr", { sub: "u-tr", email: "u@token-redir.example", name: "TR" },
    { tokenRedirect: "https://169.254.169.254/latest/meta-data/" },
  );
  const tokenRedirProv = (await capability(ops.create.id, {
    protocol: "oidc", name: "Token Redirect", domains: ["token-redir.example"],
    issuer: tokenRedirIdp.issuer, clientId: "ow", clientSecret: "sec-tr",
  }, admin)).body as SsoProvider;
  const startTr = await call("GET", ssoRoutes.oidcStart(tokenRedirProv.id));
  assert.equal(startTr.status, 302);
  const trCookie = extractCookie(startTr.headers["set-cookie"], "ow_org_oidc");
  const authTr = await fetch(String(startTr.headers.location), { redirect: "manual" });
  const trCb = new URL(authTr.headers.get("location")!);
  const badTrCb = await call("GET", `${trCb.pathname}${trCb.search}`, undefined, { cookie: trCookie });
  assert.equal(badTrCb.status, 302);
  assert.match(String(badTrCb.headers.location), /sign-in-error=failed/);
  assert.equal(String(badTrCb.headers["set-cookie"]).includes("ow_session="), false);

  // 5. Redirect on OIDC discovery is refused.
  const redirectIdp = await startStandInOidcIdp(
    context, "sec-3", { sub: "u3", email: "u3@redirect.example", name: "U3" },
    { discoveryRedirect: "https://169.254.169.254/latest/meta-data/" },
  );
  const redirectProv = (await capability(ops.create.id, {
    protocol: "oidc", name: "Redirect IdP", domains: ["redirect.example"],
    issuer: redirectIdp.issuer, clientId: "ow", clientSecret: "sec-3",
  }, admin)).body as SsoProvider;
  const startRedir = await call("GET", ssoRoutes.oidcStart(redirectProv.id));
  assert.equal(startRedir.status, 302);
  assert.match(String(startRedir.headers.location), /sign-in-error=failed/);

  const oidcAudit = (await capability("admin.audit.list", { kind: "identity.oidc.", limit: 50 }, admin)).body as { capability: string }[];
  assert.ok(oidcAudit.filter((r) => r.capability === OIDC_SIGN_IN_FAILED_AUDIT).length >= 5);

  // 6. UserInfo fallback populates `name` when ID token carries `email` without `name`.
  await capability("organization.invitation.create", { email: "pat@userinfo.example", role: "member" }, admin);
  const userInfoIdp = await startStandInOidcIdp(
    context, "sec-ui", { sub: "u-ui", email: "pat@userinfo.example" },
    { userinfo: { name: "Pat From UserInfo" } },
  );
  const uiProv = (await capability(ops.create.id, {
    protocol: "oidc", name: "UserInfo OIDC", domains: ["userinfo.example"],
    issuer: userInfoIdp.issuer, clientId: "ow", clientSecret: "sec-ui",
  }, admin)).body as SsoProvider;
  const startUi = await call("GET", ssoRoutes.oidcStart(uiProv.id));
  const uiCookie = extractCookie(startUi.headers["set-cookie"], "ow_org_oidc");
  const authUi = await fetch(String(startUi.headers.location), { redirect: "manual" });
  const uiCb = new URL(authUi.headers.get("location")!);
  const doneUi = await call("GET", `${uiCb.pathname}${uiCb.search}`, undefined, { cookie: uiCookie });
  assert.equal(doneUi.status, 302);
  const patCookie = extractCookie(doneUi.headers["set-cookie"], "ow_session");
  const patSession = await call("GET", "/workspace-api/session", undefined, { cookie: patCookie });
  assert.equal(patSession.body.principal.user.name, "Pat From UserInfo");
});

test("B2 tenant & account hardening: returning-user promotion blocked, competing domain claims refused, stale discovery filtered after verification, malformed OIDC email rejected", async (context) => {
  const server = await accountsServer(context);
  const { call, capability, person, organization, database } = server;
  await organization("acme", "Acme Corp");
  await organization("beta", "Beta Corp");
  const acmeAdmin = await person("alice-b2", "admin", "acme");
  const betaAdmin = await person("bob-b2", "admin", "beta");
  await capability("organization.invitation.create", { email: "sam@acme.example", role: "member" }, acmeAdmin);

  const idpCert = makeCert("idp.acme.example");
  const idpEntityId = "https://idp.acme.example/metadata";
  const ssoUrl = "https://idp.acme.example/sso";

  const saml = (await capability(ops.create.id, {
    protocol: "saml", name: "Acme SAML", domains: ["acme.example", "contested.example"],
    idpEntityId, ssoUrl, certificate: idpCert.pem,
  }, acmeAdmin)).body as SsoProvider;

  // 1. Competing-tenant domain claim refusal: Beta cannot claim `contested.example` while Acme holds it unverified.
  const competingClaim = await capability(ops.create.id, {
    protocol: "saml", name: "Beta Contested", domains: ["contested.example"],
    idpEntityId: "https://idp.beta.example/meta", ssoUrl: "https://idp.beta.example/sso", certificate: idpCert.pem,
  }, betaAdmin);
  assert.equal(competingClaim.status, 403);

  // 2. Post-verification stale discovery filtering: once Beta verifies `contested.example`, discovery hides Acme's stale provider.
  assert.deepEqual((await call("POST", ssoRoutes.discover, { email: "user@contested.example" })).body.providers.map((p: PublicSsoProvider) => p.name), ["Acme SAML"]);
  await database.organization.putDomain({ domain: "contested.example", workspace: "beta", verification: "v", verifiedAt: Date.now(), addedAt: Date.now() });
  assert.deepEqual((await call("POST", ssoRoutes.discover, { email: "user@contested.example" })).body.providers, []);

  // Verified owner Beta can now configure its own provider for `contested.example`, and discovery returns only Beta's.
  const betaClaim = await capability(ops.create.id, {
    protocol: "saml", name: "Beta Official", domains: ["contested.example"],
    idpEntityId: "https://idp.beta.example/meta", ssoUrl: "https://idp.beta.example/sso", certificate: idpCert.pem,
  }, betaAdmin);
  assert.equal(betaClaim.status, 200);
  assert.deepEqual((await call("POST", ssoRoutes.discover, { email: "user@contested.example" })).body.providers.map((p: PublicSsoProvider) => p.name), ["Beta Official"]);

  // 3. Returning-user protected-account checks: Sam signs in via SAML once, then gets promoted.
  async function samlSignIn(assertionId: string) {
    const start = await call("GET", ssoRoutes.samlStart(saml.id));
    const attemptCookie = extractCookie(start.headers["set-cookie"], "ow_org_saml");
    const { relayState, requestId } = parseSamlStart(String(start.headers.location));
    const now = Date.now();
    const nowIso = new Date(now - 10_000).toISOString();
    const notOnOrAfter = new Date(now + 5 * 60_000).toISOString();
    const xml = wrapSamlResponse(
      buildSignedAssertion(idpCert.privateKey, {
        id: assertionId, issuer: idpEntityId, nameId: "sam@acme.example", email: "sam@acme.example", displayName: "Sam Acme",
        recipient: saml.acsUrl!, inResponseTo: requestId, audience: saml.spEntityId!, notBefore: nowIso, notOnOrAfter,
      }),
      { destination: saml.acsUrl!, inResponseTo: requestId, issuer: idpEntityId, nowIso },
    );
    return call("POST", ssoRoutes.samlAcs(saml.id), new URLSearchParams({
      SAMLResponse: Buffer.from(xml, "utf8").toString("base64"), RelayState: relayState,
    }).toString(), { "content-type": "application/x-www-form-urlencoded", cookie: attemptCookie });
  }

  const first = await samlSignIn("_assert_ret_1");
  assert.equal(first.status, 302);
  const samCookie = extractCookie(first.headers["set-cookie"], "ow_session");
  const samUserId = (await call("GET", "/workspace-api/session", undefined, { cookie: samCookie })).body.principal.user.id as string;

  // 3a. Returning user later promoted to org owner is refused with `protected_account`.
  await database.organization.putMember("acme", samUserId, "owner", "active", "direct", Date.now());
  const asOwner = await samlSignIn("_assert_ret_owner");
  assert.match(String(asOwner.headers.location), /sign-in-error=not-allowed/);
  assert.equal(String(asOwner.headers["set-cookie"]).includes("ow_session="), false);

  // 3b. Returning user added to another organization is refused with `protected_account`.
  await database.organization.putMember("acme", samUserId, "member", "active", "direct", Date.now());
  await database.organization.putMember("beta", samUserId, "member", "active", "direct", Date.now());
  const inOtherOrg = await samlSignIn("_assert_ret_multi");
  assert.match(String(inOtherOrg.headers.location), /sign-in-error=not-allowed/);
  assert.equal(String(inOtherOrg.headers["set-cookie"]).includes("ow_session="), false);

  // 3c. Returning user promoted to deployment administrator is refused with `protected_account`.
  await database.organization.removeMember("beta", samUserId);
  await database.accounts.addAdministrator("sam@acme.example", Date.now());
  await database.accounts.claimAdministrator("sam@acme.example", samUserId);
  const asDeployAdmin = await samlSignIn("_assert_ret_depadmin");
  assert.match(String(asDeployAdmin.headers.location), /sign-in-error=not-allowed/);
  assert.equal(String(asDeployAdmin.headers["set-cookie"]).includes("ow_session="), false);

  const auditRows = (await capability("admin.audit.list", { kind: "identity.saml.", limit: 50 }, acmeAdmin)).body as { capability: string; operation?: { reason?: string } }[];
  const protectedCount = auditRows.filter((r) => r.capability === SAML_SIGN_IN_FAILED_AUDIT && r.operation?.reason === "protected_account").length;
  assert.equal(protectedCount, 3, "all three returning-user privilege-escalation attempts must be audited as protected_account");

  // 4. Strict email parsing: malformed email rejected in both discovery and OIDC callback.
  const badDiscover = await call("POST", ssoRoutes.discover, { email: "victim@other.example @acme.example" });
  assert.deepEqual(badDiscover.body.providers, []);

  const malformedIdp = await startStandInOidcIdp(context, "sec-mal", {
    sub: "mal-sub", email: "victim@other.example @acme.example", name: "Spoof",
  });
  const malProv = (await capability(ops.create.id, {
    protocol: "oidc", name: "Acme Malformed OIDC", domains: ["acme.example"],
    issuer: malformedIdp.issuer, clientId: "ow", clientSecret: "sec-mal",
  }, acmeAdmin)).body as SsoProvider;
  const startMal = await call("GET", ssoRoutes.oidcStart(malProv.id));
  const malCookie = extractCookie(startMal.headers["set-cookie"], "ow_org_oidc");
  const authMal = await fetch(String(startMal.headers.location), { redirect: "manual" });
  const malCb = new URL(authMal.headers.get("location")!);
  const doneMal = await call("GET", `${malCb.pathname}${malCb.search}`, undefined, { cookie: malCookie });
  assert.equal(doneMal.status, 302);
  assert.match(String(doneMal.headers.location), /sign-in-error=not-allowed/);
  assert.equal(String(doneMal.headers["set-cookie"]).includes("ow_session="), false);
});
