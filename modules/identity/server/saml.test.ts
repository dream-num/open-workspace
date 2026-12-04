import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { test } from "node:test";
import { buildAuthnRequestUrl, buildSpMetadata, SAML_ASSERTION_NS, SAML_BEARER_METHOD, SAML_PROTOCOL_NS, SAML_STATUS_SUCCESS, SamlError, validateCertificatePem, verifySamlResponse } from "./saml.ts";
import { parseXml, signEnvelopedXml, XmlSecurityError } from "./saml-xml.ts";

/* ---- Minimal pure-Node self-signed X.509 certificate generator for tests (no openssl binary required) ---- */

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
  const text = `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(text, "ascii"));
};

export function makeSelfSignedCert(kind: "rsa" | "ec" = "rsa", cn = "idp.acme.example") {
  const { publicKey, privateKey } = kind === "rsa"
    ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const algId = kind === "rsa"
    ? derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])) // sha256WithRSAEncryption
    : derSeq(derOid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const name = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(cn, "utf8")))));
  const now = new Date();
  const later = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
  const tbs = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(Buffer.from([0x01, 0x02, 0x03, 0x04])),
    algId,
    name,
    derSeq(derUtcTime(new Date(now.getTime() - 60_000)), derUtcTime(later)),
    name,
    spki,
  );
  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, algId, derBitString(signature));
  const body = certDer.toString("base64");
  const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;
  return { pem, body, privateKey, publicKey };
}

const SP_ENTITY = "http://127.0.0.1:4999/workspace-api/auth/saml/idp-1/metadata";
const ACS_URL = "http://127.0.0.1:4999/workspace-api/auth/saml/idp-1/acs";
const IDP_ENTITY = "https://idp.acme.example/metadata";
const REQ_ID = "_req_1234567890abcdef";
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

function buildAssertionXml(overrides: {
  id?: string;
  issuer?: string;
  nameId?: string;
  email?: string;
  displayName?: string;
  recipient?: string;
  inResponseTo?: string;
  audience?: string;
  notBefore?: string;
  notOnOrAfter?: string;
  subjectNotOnOrAfter?: string;
} = {}) {
  const id = overrides.id ?? "_assert_001";
  const issuer = overrides.issuer ?? IDP_ENTITY;
  const nameId = overrides.nameId ?? "ada@acme.example";
  const email = overrides.email ?? "ada@acme.example";
  const displayName = overrides.displayName ?? "Ada Lovelace";
  const recipient = overrides.recipient ?? ACS_URL;
  const inResponseTo = overrides.inResponseTo ?? REQ_ID;
  const audience = overrides.audience ?? SP_ENTITY;
  const notBefore = overrides.notBefore ?? new Date(NOW - 30_000).toISOString();
  const notOnOrAfter = overrides.notOnOrAfter ?? new Date(NOW + 5 * 60_000).toISOString();
  const subjectNotOnOrAfter = overrides.subjectNotOnOrAfter ?? notOnOrAfter;
  return `<saml:Assertion xmlns:saml="${SAML_ASSERTION_NS}" ID="${id}" Version="2.0" IssueInstant="${new Date(NOW).toISOString()}">`
    + `<saml:Issuer>${issuer}</saml:Issuer>`
    + `<saml:Subject>`
    + `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${nameId}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="${SAML_BEARER_METHOD}">`
    + `<saml:SubjectConfirmationData InResponseTo="${inResponseTo}" NotOnOrAfter="${subjectNotOnOrAfter}" Recipient="${recipient}"/>`
    + `</saml:SubjectConfirmation>`
    + `</saml:Subject>`
    + `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">`
    + `<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>`
    + `</saml:Conditions>`
    + `<saml:AttributeStatement>`
    + `<saml:Attribute Name="email"><saml:AttributeValue>${email}</saml:AttributeValue></saml:Attribute>`
    + `<saml:Attribute Name="displayName"><saml:AttributeValue>${displayName}</saml:AttributeValue></saml:Attribute>`
    + `</saml:AttributeStatement>`
    + `</saml:Assertion>`;
}

function buildResponseXml(assertionXml: string, overrides: {
  id?: string;
  destination?: string;
  inResponseTo?: string;
  issuer?: string;
  status?: string;
  extra?: string;
} = {}) {
  return `<samlp:Response xmlns:samlp="${SAML_PROTOCOL_NS}" xmlns:saml="${SAML_ASSERTION_NS}"`
    + ` ID="${overrides.id ?? "_resp_001"}" Version="2.0" IssueInstant="${new Date(NOW).toISOString()}"`
    + ` Destination="${overrides.destination ?? ACS_URL}" InResponseTo="${overrides.inResponseTo ?? REQ_ID}">`
    + `<saml:Issuer>${overrides.issuer ?? IDP_ENTITY}</saml:Issuer>`
    + `<samlp:Status><samlp:StatusCode Value="${overrides.status ?? SAML_STATUS_SUCCESS}"/></samlp:Status>`
    + (overrides.extra ?? "")
    + assertionXml
    + `</samlp:Response>`;
}

function assertSamlFailure(fn: () => unknown, reason: string) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SamlError, `expected SamlError(${reason}), got ${String(error)}`);
    assert.equal(error.reason, reason, `expected reason ${reason}, got ${error.reason}: ${error.message}`);
    return true;
  });
}

test("SP metadata and AuthnRequest HTTP-Redirect roundtrip", () => {
  const meta = buildSpMetadata({ spEntityId: SP_ENTITY, acsUrl: ACS_URL });
  const parsedMeta = parseXml(meta);
  assert.equal(parsedMeta.localName, "EntityDescriptor");
  assert.match(meta, new RegExp(ACS_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const { url } = buildAuthnRequestUrl({
    id: REQ_ID, spEntityId: SP_ENTITY, ssoUrl: "https://idp.acme.example/sso", acsUrl: ACS_URL, relayState: "state-xyz", now: NOW,
  });
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.searchParams.get("RelayState"), "state-xyz");
  const inflated = inflateRawSync(Buffer.from(parsedUrl.searchParams.get("SAMLRequest")!, "base64")).toString("utf8");
  const authn = parseXml(inflated);
  assert.equal(authn.localName, "AuthnRequest");
  assert.equal(authn.attributes.find((a) => a.localName === "ID")?.value, REQ_ID);
});

test("verifies valid RSA-SHA256 Assertion-signed and Response-signed SAML 2.0 responses, and ECDSA-SHA256", () => {
  const rsa = makeSelfSignedCert("rsa");
  const summary = validateCertificatePem(rsa.pem);
  assert.match(summary.fingerprint256, /^[0-9A-F:]+$/);

  // Assertion-signed (RSA-SHA256)
  const signedAssertion = signEnvelopedXml(buildAssertionXml(), rsa.privateKey, { algorithm: "rsa-sha256", certificateBody: rsa.body });
  const resp1 = buildResponseXml(signedAssertion);
  const ok1 = verifySamlResponse({
    xml: resp1, certificatePem: rsa.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW,
  });
  assert.deepEqual({ assertionId: ok1.assertionId, email: ok1.email, name: ok1.name, nameId: ok1.nameId }, {
    assertionId: "_assert_001", email: "ada@acme.example", name: "Ada Lovelace", nameId: "ada@acme.example",
  });

  // Response-signed (RSA-SHA256)
  const resp2 = signEnvelopedXml(buildResponseXml(buildAssertionXml({ id: "_assert_002" })), rsa.privateKey, { algorithm: "rsa-sha256" });
  const ok2 = verifySamlResponse({
    xml: resp2, certificatePem: rsa.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW,
  });
  assert.equal(ok2.assertionId, "_assert_002");

  // ECDSA-SHA256 Assertion-signed
  const ec = makeSelfSignedCert("ec");
  const signedEc = signEnvelopedXml(buildAssertionXml({ id: "_assert_ec" }), ec.privateKey, { algorithm: "ecdsa-sha256" });
  const ok3 = verifySamlResponse({
    xml: buildResponseXml(signedEc), certificatePem: ec.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW,
  });
  assert.equal(ok3.assertionId, "_assert_ec");
});

test("rejects XXE, DOCTYPE, custom entities, unsigned responses, tampered content, wrong cert, and embedded attacker KeyInfo", () => {
  const idp = makeSelfSignedCert("rsa");
  const attacker = makeSelfSignedCert("rsa", "evil.example");
  const base = { certificatePem: idp.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW };

  // XXE / DOCTYPE
  assertSamlFailure(() => verifySamlResponse({
    ...base,
    xml: `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${buildResponseXml(buildAssertionXml())}`,
  }), "xxe_rejected");

  // Unsigned
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(buildAssertionXml()) }), "invalid_signature");

  // Signed by attacker with attacker's own certificate embedded in KeyInfo (must NEVER be trusted)
  const attackerSigned = signEnvelopedXml(buildAssertionXml(), attacker.privateKey, { certificateBody: attacker.body });
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(attackerSigned) }), "invalid_signature");

  // Tampered email after signing
  const legitSigned = signEnvelopedXml(buildAssertionXml(), idp.privateKey);
  const tampered = legitSigned.replace("ada@acme.example", "admin@acme.example");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(tampered) }), "invalid_signature");

  // Weak SHA-1 SignatureMethod rejected
  const sha1Claimed = legitSigned.replace("xmldsig-more#rsa-sha256", "xmldsig#rsa-sha1");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(sha1Claimed) }), "invalid_signature");
});

test("defeats XML Signature Wrapping (XSW) attacks: unsigned sibling, nested signed assertion in Extensions, and duplicate IDs", () => {
  const idp = makeSelfSignedCert("rsa");
  const base = { certificatePem: idp.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW };

  const legitSigned = signEnvelopedXml(buildAssertionXml({ id: "_legit", email: "ada@acme.example", nameId: "ada@acme.example" }), idp.privateKey);
  const forgedUnsigned = buildAssertionXml({ id: "_evil", email: "boss@acme.example", nameId: "boss@acme.example" });

  // XSW: Unsigned evil sibling BEFORE signed assertion
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(forgedUnsigned + legitSigned) }), "xsw_rejected");

  // XSW: Unsigned evil sibling AFTER signed assertion
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(legitSigned + forgedUnsigned) }), "xsw_rejected");

  // XSW: Legit signed assertion hidden inside <samlp:Extensions>, forged top-level Assertion
  assertSamlFailure(() => verifySamlResponse({
    ...base,
    xml: buildResponseXml(forgedUnsigned, { extra: `<samlp:Extensions>${legitSigned}</samlp:Extensions>` }),
  }), "xsw_rejected");

  // XSW: Duplicate ID attribute anywhere in document
  assertSamlFailure(() => verifySamlResponse({
    ...base,
    xml: buildResponseXml(legitSigned, { extra: `<samlp:Extensions><fake ID="_legit"/></samlp:Extensions>` }),
  }), "xsw_rejected");
});

test("enforces Status, Destination, Recipient, InResponseTo, Issuer, Audience, NotBefore, and NotOnOrAfter", () => {
  const idp = makeSelfSignedCert("rsa");
  const base = { certificatePem: idp.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW };
  const signResp = (assertionOverrides: Parameters<typeof buildAssertionXml>[0] = {}, respOverrides: Parameters<typeof buildResponseXml>[1] = {}) =>
    buildResponseXml(signEnvelopedXml(buildAssertionXml(assertionOverrides), idp.privateKey), respOverrides);

  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({}, { status: "urn:oasis:names:tc:SAML:2.0:status:Responder" }) }), "invalid_status");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({}, { destination: "https://other.example/acs" }) }), "destination_mismatch");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({}, { inResponseTo: "_wrong_req" }) }), "in_response_to_mismatch");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({ inResponseTo: "_wrong_req" }) }), "in_response_to_mismatch");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({ recipient: "https://other.example/acs" }) }), "recipient_mismatch");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({ issuer: "https://other-idp.example" }) }), "issuer_mismatch");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({ audience: "https://other-sp.example" }) }), "audience_mismatch");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({ notOnOrAfter: new Date(NOW - 10 * 60_000).toISOString() }) }), "expired");
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: signResp({ notBefore: new Date(NOW + 10 * 60_000).toISOString() }) }), "not_yet_valid");
});

test("entity decoding is O(N) against repeated '&' ReDoS payloads and rejects malformed/control numeric references", () => {
  const assertXmlError = (xml: string, reason: "malformed_xml" | "xxe_rejected") => {
    assert.throws(() => parseXml(xml), (error: unknown) => {
      assert.ok(error instanceof XmlSecurityError, `expected XmlSecurityError(${reason}), got ${String(error)}`);
      assert.equal(error.reason, reason, `expected ${reason}, got ${error.reason}: ${error.message}`);
      return true;
    });
  };

  // ReDoS regression: 100 KB of repeated '&' in text or attribute must fail in milliseconds (linear time).
  for (const payload of [
    `<root>${"&".repeat(100_000)}</root>`,
    `<root>${"&a".repeat(50_000)};</root>`,
    `<root attr="${"&".repeat(100_000)}"/>`,
  ]) {
    const start = performance.now();
    assertXmlError(payload, "malformed_xml");
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 500, `entity parser took ${elapsedMs.toFixed(1)}ms on 100 KB '&' payload (expected linear time)`);
  }

  // Strict numeric character references & XML 1.0 legal code point checks.
  for (const bad of [
    "<r>a & b</r>",
    "<r>&;</r>",
    "<r>&#;</r>",
    "<r>&#x;</r>",
    "<r>&#x41xyz;</r>",
    "<r>&#65xyz;</r>",
    "<r>&#x0;</r>",
    "<r>&#0;</r>",
    "<r>&#x1;</r>",
    "<r>&#1;</r>",
    "<r>&#xB;</r>",
    "<r>&#31;</r>",
    "<r>&#xD800;</r>",
    "<r>&#x110000;</r>",
  ]) {
    assertXmlError(bad, "malformed_xml");
  }
  assertXmlError("<r>&custom;</r>", "xxe_rejected");

  // Valid predefined and numeric character references decode cleanly.
  const ok = parseXml("<r a=\"&quot;&#x41;&#66;&apos;\">&lt;&#x9;&#xA;&#xD;&amp;&gt;</r>");
  assert.equal(ok.attributes[0].value, "\"AB'");
  assert.equal(ok.children.map((c) => (c.kind === "text" ? c.value : "")).join(""), "<\t\n\r&>");
});

test("rejects duplicate CanonicalizationMethod, SignatureMethod, DigestMethod, or DigestValue elements", () => {
  const idp = makeSelfSignedCert("rsa");
  const base = { certificatePem: idp.pem, spEntityId: SP_ENTITY, idpEntityId: IDP_ENTITY, acsUrl: ACS_URL, expectedInResponseTo: REQ_ID, now: NOW };
  const signed = signEnvelopedXml(buildAssertionXml(), idp.privateKey);

  const dupC14n = signed.replace(
    "</ds:CanonicalizationMethod>",
    "</ds:CanonicalizationMethod><ds:CanonicalizationMethod Algorithm=\"http://www.w3.org/2001/10/xml-exc-c14n#\"/>",
  );
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(dupC14n) }), "invalid_signature");

  const dupSig = signed.replace(
    "</ds:SignatureMethod>",
    "</ds:SignatureMethod><ds:SignatureMethod Algorithm=\"http://www.w3.org/2001/04/xmldsig-more#rsa-sha256\"/>",
  );
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(dupSig) }), "invalid_signature");

  const dupDigestMethod = signed.replace(
    "</ds:DigestMethod>",
    "</ds:DigestMethod><ds:DigestMethod Algorithm=\"http://www.w3.org/2001/04/xmlenc#sha256\"/>",
  );
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(dupDigestMethod) }), "invalid_signature");

  const dupDigestVal = signed.replace(
    "</ds:DigestValue>",
    "</ds:DigestValue><ds:DigestValue>AAAA</ds:DigestValue>",
  );
  assertSamlFailure(() => verifySamlResponse({ ...base, xml: buildResponseXml(dupDigestVal) }), "invalid_signature");
});
