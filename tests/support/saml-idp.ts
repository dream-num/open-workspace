import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { inflateRawSync } from "node:zlib";

/*
 * Stand-in SAML 2.0 Identity Provider for browser end-to-end tests (tests/sso.spec.ts).
 * Uses Node's built-in `node:crypto` and `node:zlib` to parse deflated HTTP-Redirect AuthnRequests
 * and emit real RSA-SHA256 enveloped XMLDSig SAML 2.0 Responses over HTTP-POST binding.
 */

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

const SAML_P = "urn:oasis:names:tc:SAML:2.0:protocol";
const SAML_A = "urn:oasis:names:tc:SAML:2.0:assertion";
const DS_NS = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENV_SIG = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface StandInSamlIdp {
  entityId: string;
  ssoUrl: string;
  certificatePem: string;
  close(): Promise<void>;
}

export async function startStandInSamlIdp(user: { email: string; name: string }): Promise<StandInSamlIdp> {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const algId = derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00]));
  const nameDer = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from("saml-idp.test", "utf8")))));
  const now = new Date();
  const tbs = derSeq(
    derTag(0xa0, derInt(2)), derInt(Buffer.from([0x01, 0x02, 0x03, 0x06])), algId, nameDer,
    derSeq(derUtcTime(new Date(now.getTime() - 60_000)), derUtcTime(new Date(now.getTime() + 365 * 86_400_000))),
    nameDer, spki,
  );
  const certBody = derSeq(tbs, algId, derBitString(sign("sha256", tbs, privateKey))).toString("base64");
  const certificatePem = `-----BEGIN CERTIFICATE-----\n${certBody.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;

  let baseUrl = "";
  let entityId = "";
  let assertionCounter = 0;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", baseUrl);
    if (url.pathname !== "/sso") {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const samlRequest = url.searchParams.get("SAMLRequest") ?? "";
    const relayState = url.searchParams.get("RelayState") ?? "";
    const authnXml = inflateRawSync(Buffer.from(samlRequest, "base64")).toString("utf8");
    const requestId = /\bID="([^"]+)"/.exec(authnXml)?.[1] ?? "";
    const acsUrl = /\bAssertionConsumerServiceURL="([^"]+)"/.exec(authnXml)?.[1] ?? "";
    const audience = /<saml:Issuer>([^<]+)<\/saml:Issuer>/.exec(authnXml)?.[1] ?? "";

    const at = Date.now();
    const notBefore = new Date(at - 10_000).toISOString();
    const notOnOrAfter = new Date(at + 5 * 60_000).toISOString();
    const assertionId = `_browser_assert_${++assertionCounter}_${at}`;

    const assertionCore = `<saml:Assertion xmlns:saml="${SAML_A}" ID="${assertionId}" IssueInstant="${notBefore}" Version="2.0">`
      + `<saml:Issuer>${entityId}</saml:Issuer>`
      + `<saml:Subject>`
      + `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${user.email}</saml:NameID>`
      + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`
      + `<saml:SubjectConfirmationData InResponseTo="${requestId}" NotOnOrAfter="${notOnOrAfter}" Recipient="${acsUrl}"></saml:SubjectConfirmationData>`
      + `</saml:SubjectConfirmation>`
      + `</saml:Subject>`
      + `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">`
      + `<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>`
      + `</saml:Conditions>`
      + `<saml:AttributeStatement>`
      + `<saml:Attribute Name="email"><saml:AttributeValue>${user.email}</saml:AttributeValue></saml:Attribute>`
      + `<saml:Attribute Name="displayName"><saml:AttributeValue>${user.name}</saml:AttributeValue></saml:Attribute>`
      + `</saml:AttributeStatement>`
      + `</saml:Assertion>`;

    const digest = createHash("sha256").update(assertionCore, "utf8").digest("base64");
    const signedInfo = `<ds:SignedInfo xmlns:ds="${DS_NS}">`
      + `<ds:CanonicalizationMethod Algorithm="${EXC_C14N}"></ds:CanonicalizationMethod>`
      + `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>`
      + `<ds:Reference URI="#${assertionId}">`
      + `<ds:Transforms>`
      + `<ds:Transform Algorithm="${ENV_SIG}"></ds:Transform>`
      + `<ds:Transform Algorithm="${EXC_C14N}"></ds:Transform>`
      + `</ds:Transforms>`
      + `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>`
      + `<ds:DigestValue>${digest}</ds:DigestValue>`
      + `</ds:Reference>`
      + `</ds:SignedInfo>`;
    const sigValue = sign("sha256", Buffer.from(signedInfo, "utf8"), privateKey).toString("base64");
    const signature = `<ds:Signature xmlns:ds="${DS_NS}">${signedInfo}<ds:SignatureValue>${sigValue}</ds:SignatureValue></ds:Signature>`;
    const afterIssuer = assertionCore.indexOf("</saml:Issuer>") + "</saml:Issuer>".length;
    const signedAssertion = assertionCore.slice(0, afterIssuer) + signature + assertionCore.slice(afterIssuer);
    const responseXml = `<samlp:Response xmlns:samlp="${SAML_P}" xmlns:saml="${SAML_A}" Destination="${acsUrl}" ID="_resp_${at}" InResponseTo="${requestId}" IssueInstant="${notBefore}" Version="2.0">`
      + `<saml:Issuer>${entityId}</saml:Issuer>`
      + `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>`
      + signedAssertion
      + `</samlp:Response>`;

    const samlResponseB64 = Buffer.from(responseXml, "utf8").toString("base64");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <h1>Stand-in SAML 2.0 IdP</h1>
      <form method="POST" action="${escapeHtml(acsUrl)}">
        <input type="hidden" name="SAMLResponse" value="${escapeHtml(samlResponseB64)}"/>
        <input type="hidden" name="RelayState" value="${escapeHtml(relayState)}"/>
        <button type="submit">Continue as ${escapeHtml(user.name)}</button>
      </form>
    </body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("Failed to bind stand-in SAML IdP");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  entityId = `${baseUrl}/metadata`;
  return {
    entityId,
    ssoUrl: `${baseUrl}/sso`,
    certificatePem,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
