import { X509Certificate } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import {
  attrValue, childElements, findAllElements, parseXml, textContent, verifyEnvelopedSignature, XmlSecurityError,
  type XmlElement,
} from "./saml-xml.ts";

/*
 * Lightweight SAML 2.0 Service Provider (SP) built strictly on Node's `node:crypto` + `node:zlib` (BP18, ADP-060).
 *
 * Supported bindings & profiles:
 *  - SP Metadata XML (urn:oasis:names:tc:SAML:2.0:metadata)
 *  - SP-initiated Web Browser SSO AuthnRequest over HTTP-Redirect binding (Deflate + base64)
 *  - Assertion Consumer Service (ACS) over HTTP-POST binding
 *
 * Security checks performed on every SAMLResponse:
 *  1. Strict XML parsing with XXE / DOCTYPE / ENTITY / size refusal.
 *  2. Root must be `<samlp:Response>` with StatusCode = Success, matching `Destination` and `InResponseTo`.
 *  3. Document must contain strictly ONE `<saml:Assertion>` as a direct child of `<samlp:Response>` (defeats XSW).
 *  4. Valid XMLDSig signature (SHA-256/384/512 RSA or ECDSA) verified strictly with the configured IdP X.509
 *     certificate on the root `<samlp:Response>` or on that sole direct-child `<saml:Assertion>` (and if both are
 *     signed, both MUST verify!).
 *  5. Strict `Issuer`, `SubjectConfirmationData` (`Method="...bearer"`, `Recipient`, `InResponseTo`, `NotOnOrAfter`),
 *     `Conditions` (`NotBefore`, `NotOnOrAfter`, `AudienceRestriction`), and single-use `Assertion/@ID` returned for
 *     atomic replay persistence.
 *  6. All identity attributes (`NameID`, `email`, `name`) are extracted exclusively from the verified Assertion node.
 */

export const SAML_PROTOCOL_NS = "urn:oasis:names:tc:SAML:2.0:protocol";
export const SAML_ASSERTION_NS = "urn:oasis:names:tc:SAML:2.0:assertion";
export const SAML_METADATA_NS = "urn:oasis:names:tc:SAML:2.0:metadata";
export const SAML_STATUS_SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
export const SAML_BEARER_METHOD = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
export const SAML_POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";
export const SAML_REDIRECT_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
export const SAML_EMAIL_NAMEID_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";

/** Allowed clock skew between IdP and SP (2 minutes). */
export const SAML_CLOCK_SKEW_MS = 2 * 60 * 1000;

export class SamlError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface CertificateSummary {
  pem: string;
  fingerprint256: string;
  validTo?: number;
}

/** Validates a public X.509 certificate PEM and returns normalized PEM + SHA-256 fingerprint. */
export function validateCertificatePem(input: string): CertificateSummary {
  const trimmed = input.trim();
  if (!trimmed.includes("BEGIN CERTIFICATE") || !trimmed.includes("END CERTIFICATE")) {
    throw new SamlError("invalid_certificate", "Provide a valid X.509 certificate in PEM format (BEGIN CERTIFICATE).");
  }
  try {
    const cert = new X509Certificate(trimmed);
    const validTo = Date.parse(cert.validTo);
    return {
      pem: cert.toString().trim(),
      fingerprint256: cert.fingerprint256,
      ...(Number.isFinite(validTo) ? { validTo } : {}),
    };
  } catch {
    throw new SamlError("invalid_certificate", "The X.509 signing certificate could not be parsed.");
  }
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Generates standards-compliant SAML 2.0 Service Provider Metadata XML. */
export function buildSpMetadata(options: { spEntityId: string; acsUrl: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<md:EntityDescriptor xmlns:md="${SAML_METADATA_NS}" entityID="${escapeXmlAttr(options.spEntityId)}">`
    + `<md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="${SAML_PROTOCOL_NS}">`
    + `<md:NameIDFormat>${SAML_EMAIL_NAMEID_FORMAT}</md:NameIDFormat>`
    + `<md:AssertionConsumerService Binding="${SAML_POST_BINDING}" Location="${escapeXmlAttr(options.acsUrl)}" index="0" isDefault="true"/>`
    + `</md:SPSSODescriptor>`
    + `</md:EntityDescriptor>`;
}

/** Builds a SAML 2.0 AuthnRequest HTTP-Redirect URL (Deflate + base64 `SAMLRequest` + `RelayState`). */
export function buildAuthnRequestUrl(options: {
  id: string;
  spEntityId: string;
  ssoUrl: string;
  acsUrl: string;
  relayState: string;
  now?: number;
}): { url: string; xml: string } {
  const issueInstant = new Date(options.now ?? Date.now()).toISOString();
  const xml = `<samlp:AuthnRequest xmlns:samlp="${SAML_PROTOCOL_NS}" xmlns:saml="${SAML_ASSERTION_NS}"`
    + ` ID="${escapeXmlAttr(options.id)}" Version="2.0" IssueInstant="${issueInstant}"`
    + ` Destination="${escapeXmlAttr(options.ssoUrl)}" ProtocolBinding="${SAML_POST_BINDING}"`
    + ` AssertionConsumerServiceURL="${escapeXmlAttr(options.acsUrl)}">`
    + `<saml:Issuer>${escapeXmlText(options.spEntityId)}</saml:Issuer>`
    + `<samlp:NameIDPolicy Format="${SAML_EMAIL_NAMEID_FORMAT}" AllowCreate="true"/>`
    + `</samlp:AuthnRequest>`;
  const encoded = deflateRawSync(Buffer.from(xml, "utf8")).toString("base64");
  const target = new URL(options.ssoUrl);
  target.searchParams.set("SAMLRequest", encoded);
  target.searchParams.set("RelayState", options.relayState);
  return { url: target.href, xml };
}

function parseSamlTimestamp(value: string | undefined, field: string): number {
  if (!value) throw new SamlError("malformed_xml", `Missing SAML timestamp ${field}.`);
  // Require strict ISO 8601 UTC/offset date-time format per SAML 2.0 Core 1.3.3.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value.trim())) {
    throw new SamlError("malformed_xml", `Invalid SAML timestamp format for ${field}.`);
  }
  const parsed = Date.parse(value.trim());
  if (!Number.isFinite(parsed)) throw new SamlError("malformed_xml", `Unparseable SAML timestamp ${field}.`);
  return parsed;
}

const EMAIL_ATTR_NAMES = new Set([
  "email",
  "mail",
  "emailaddress",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
]);
const NAME_ATTR_NAMES = new Set([
  "name",
  "displayname",
  "cn",
  "fullname",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
  "http://schemas.microsoft.com/identity/claims/displayname",
  "urn:oid:2.16.840.1.113730.3.1.241",
  "urn:oid:2.5.4.3",
]);
const GIVEN_NAME_ATTRS = new Set(["givenname", "firstname", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname", "urn:oid:2.5.4.42"]);
const SURNAME_ATTRS = new Set(["surname", "sn", "lastname", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname", "urn:oid:2.5.4.4"]);

function extractAttributes(assertion: XmlElement): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const stmt of childElements(assertion, "AttributeStatement", SAML_ASSERTION_NS)) {
    for (const attr of childElements(stmt, "Attribute", SAML_ASSERTION_NS)) {
      const name = attrValue(attr, "Name")?.trim().toLowerCase();
      if (!name) continue;
      const values = childElements(attr, "AttributeValue", SAML_ASSERTION_NS)
        .map((node) => textContent(node).trim())
        .filter(Boolean);
      if (values.length) map.set(name, [...(map.get(name) ?? []), ...values]);
    }
  }
  return map;
}

const firstOf = (attrs: Map<string, string[]>, names: Set<string>) => {
  for (const name of names) {
    const found = attrs.get(name)?.[0];
    if (found) return found;
  }
  return undefined;
};

export interface VerifiedSamlAssertion {
  assertionId: string;
  issuer: string;
  nameId: string;
  email: string;
  name: string;
  notOnOrAfter: number;
}

export interface VerifySamlOptions {
  /** Raw UTF-8 XML of the SAMLResponse (already base64-decoded by the caller). */
  xml: string;
  /** Configured IdP public X.509 signing certificate in PEM format. */
  certificatePem: string;
  /** Expected SP Entity ID (AudienceRestriction). */
  spEntityId: string;
  /** Expected IdP Entity ID (Issuer). */
  idpEntityId: string;
  /** Expected ACS URL (Destination & SubjectConfirmationData/@Recipient). */
  acsUrl: string;
  /** Expected server-generated AuthnRequest ID (InResponseTo). */
  expectedInResponseTo: string;
  /** Current timestamp in epoch ms (defaults to Date.now()). */
  now?: number;
}

/**
 * Verifies a SAML 2.0 Response XML strictly against the configured IdP certificate, SP endpoints,
 * expected `InResponseTo`, clock bounds, audience, and XSW invariants.
 */
export function verifySamlResponse(options: VerifySamlOptions): VerifiedSamlAssertion {
  const now = options.now ?? Date.now();
  let root: XmlElement;
  try {
    root = parseXml(options.xml);
  } catch (error) {
    if (error instanceof XmlSecurityError) throw new SamlError(error.reason, error.message);
    throw new SamlError("malformed_xml", "SAML response XML could not be parsed.");
  }

  if (root.localName !== "Response" || root.namespaceUri !== SAML_PROTOCOL_NS) {
    throw new SamlError("malformed_xml", "Root element must be a SAML 2.0 Response.");
  }

  // Verify Destination & InResponseTo on Response.
  const destination = attrValue(root, "Destination");
  if (!destination || destination !== options.acsUrl) {
    throw new SamlError("destination_mismatch", "SAML Response Destination does not match this Assertion Consumer Service URL.");
  }
  const responseInResponseTo = attrValue(root, "InResponseTo");
  if (!responseInResponseTo || responseInResponseTo !== options.expectedInResponseTo) {
    throw new SamlError("in_response_to_mismatch", "SAML Response InResponseTo does not match the pending sign-in request.");
  }

  // Verify Response Issuer if present.
  const responseIssuers = childElements(root, "Issuer", SAML_ASSERTION_NS);
  if (responseIssuers.length > 1) {
    throw new SamlError("issuer_mismatch", "SAML Response contains multiple Issuer elements.");
  }
  if (responseIssuers.length === 1 && textContent(responseIssuers[0]).trim() !== options.idpEntityId) {
    throw new SamlError("issuer_mismatch", "SAML Response Issuer does not match the configured Identity Provider.");
  }

  // Verify Status = Success.
  const statuses = childElements(root, "Status", SAML_PROTOCOL_NS);
  const statusCode = statuses.length === 1 ? childElements(statuses[0], "StatusCode", SAML_PROTOCOL_NS)[0] : undefined;
  if (!statusCode || attrValue(statusCode, "Value") !== SAML_STATUS_SUCCESS) {
    throw new SamlError("invalid_status", "SAML Response status is not Success.");
  }

  // XSW Defense: Reject any document that contains zero or more than one <saml:Assertion> anywhere,
  // or whose sole Assertion is not a direct child of the root <samlp:Response>.
  const allAssertions = findAllElements(root, (node) => node.localName === "Assertion" && node.namespaceUri === SAML_ASSERTION_NS);
  const directAssertions = childElements(root, "Assertion", SAML_ASSERTION_NS);
  if (allAssertions.length !== 1 || directAssertions.length !== 1 || allAssertions[0] !== directAssertions[0]) {
    throw new SamlError("xsw_rejected", "SAML Response must contain exactly one top-level Assertion.");
  }
  const assertion = directAssertions[0];

  // Parse configured IdP public certificate.
  let publicKey;
  try {
    publicKey = new X509Certificate(options.certificatePem).publicKey;
  } catch {
    throw new SamlError("invalid_certificate", "Configured IdP signing certificate is invalid.");
  }

  // Cryptographic signature verification:
  // Either the root Response, the sole direct-child Assertion, or BOTH must be signed by the configured IdP cert.
  // If both carry a signature, BOTH must verify!
  let responseSigned = false;
  let assertionSigned = false;
  try {
    responseSigned = verifyEnvelopedSignature(root, root, publicKey);
    assertionSigned = verifyEnvelopedSignature(root, assertion, publicKey);
  } catch (error) {
    if (error instanceof XmlSecurityError) throw new SamlError(error.reason, error.message);
    throw new SamlError("invalid_signature", "SAML XML signature verification failed.");
  }
  if (!responseSigned && !assertionSigned) {
    throw new SamlError("invalid_signature", "SAML Response or Assertion must carry a valid XML signature.");
  }

  // From here onward, extract ONLY from the verified `assertion` node.
  const assertionId = attrValue(assertion, "ID")?.trim();
  if (!assertionId) {
    throw new SamlError("malformed_xml", "SAML Assertion is missing an ID attribute.");
  }

  const assertionIssuers = childElements(assertion, "Issuer", SAML_ASSERTION_NS);
  if (assertionIssuers.length !== 1 || textContent(assertionIssuers[0]).trim() !== options.idpEntityId) {
    throw new SamlError("issuer_mismatch", "SAML Assertion Issuer does not match the configured Identity Provider.");
  }

  // Verify Subject, NameID, and Bearer SubjectConfirmationData.
  const subjects = childElements(assertion, "Subject", SAML_ASSERTION_NS);
  if (subjects.length !== 1) {
    throw new SamlError("missing_subject", "SAML Assertion must contain exactly one Subject.");
  }
  const subject = subjects[0];
  const nameIds = childElements(subject, "NameID", SAML_ASSERTION_NS);
  const nameId = nameIds.length === 1 ? textContent(nameIds[0]).trim() : "";
  if (!nameId) {
    throw new SamlError("missing_subject", "SAML Assertion Subject is missing a NameID.");
  }

  const confirmations = childElements(subject, "SubjectConfirmation", SAML_ASSERTION_NS)
    .filter((entry) => attrValue(entry, "Method") === SAML_BEARER_METHOD);
  let validConfirmation = false;
  let confirmationFailure: SamlError | undefined;
  for (const confirmation of confirmations) {
    const data = childElements(confirmation, "SubjectConfirmationData", SAML_ASSERTION_NS)[0];
    if (!data) continue;
    const recipient = attrValue(data, "Recipient");
    if (recipient !== options.acsUrl) {
      confirmationFailure = new SamlError("recipient_mismatch", "SAML SubjectConfirmationData Recipient does not match ACS URL.");
      continue;
    }
    const inResponseTo = attrValue(data, "InResponseTo");
    if (inResponseTo !== options.expectedInResponseTo) {
      confirmationFailure = new SamlError("in_response_to_mismatch", "SAML SubjectConfirmationData InResponseTo does not match.");
      continue;
    }
    const notOnOrAfter = parseSamlTimestamp(attrValue(data, "NotOnOrAfter"), "SubjectConfirmationData/@NotOnOrAfter");
    if (now >= notOnOrAfter + SAML_CLOCK_SKEW_MS) {
      confirmationFailure = new SamlError("expired", "SAML SubjectConfirmationData has expired.");
      continue;
    }
    validConfirmation = true;
    break;
  }
  if (!validConfirmation) {
    throw confirmationFailure ?? new SamlError("recipient_mismatch", "SAML Assertion lacks a valid bearer SubjectConfirmationData.");
  }

  // Verify Conditions: NotBefore, NotOnOrAfter, AudienceRestriction.
  const conditionsList = childElements(assertion, "Conditions", SAML_ASSERTION_NS);
  if (conditionsList.length !== 1) {
    throw new SamlError("malformed_xml", "SAML Assertion must contain a Conditions element.");
  }
  const conditions = conditionsList[0];
  const notBeforeAttr = attrValue(conditions, "NotBefore");
  if (notBeforeAttr !== undefined) {
    const notBefore = parseSamlTimestamp(notBeforeAttr, "Conditions/@NotBefore");
    if (now + SAML_CLOCK_SKEW_MS < notBefore) {
      throw new SamlError("not_yet_valid", "SAML Assertion is not yet valid (NotBefore is in the future).");
    }
  }
  const notOnOrAfter = parseSamlTimestamp(attrValue(conditions, "NotOnOrAfter"), "Conditions/@NotOnOrAfter");
  if (now - SAML_CLOCK_SKEW_MS >= notOnOrAfter) {
    throw new SamlError("expired", "SAML Assertion has expired (NotOnOrAfter has passed).");
  }

  const audienceRestrictions = childElements(conditions, "AudienceRestriction", SAML_ASSERTION_NS);
  if (audienceRestrictions.length === 0) {
    throw new SamlError("audience_mismatch", "SAML Assertion is missing AudienceRestriction.");
  }
  const audienceMatched = audienceRestrictions.every((restriction) =>
    childElements(restriction, "Audience", SAML_ASSERTION_NS)
      .some((audience) => textContent(audience).trim() === options.spEntityId));
  if (!audienceMatched) {
    throw new SamlError("audience_mismatch", "SAML Assertion AudienceRestriction does not match this Service Provider.");
  }

  // Extract email & display name from attributes or NameID (strict single bare address).
  const attrs = extractAttributes(assertion);
  const rawEmail = firstOf(attrs, EMAIL_ATTR_NAMES) ?? (nameId.includes("@") ? nameId : undefined);
  const email = rawEmail?.trim().toLowerCase();
  if (!email || email.length > 320 || /[\s<>",;\\()[\]\u0000-\u001f\u007f]/.test(email) || email.split("@").length !== 2) {
    throw new SamlError("missing_email", "SAML Assertion did not provide a valid email address.");
  }
  const given = firstOf(attrs, GIVEN_NAME_ATTRS);
  const surname = firstOf(attrs, SURNAME_ATTRS);
  const combined = [given, surname].filter(Boolean).join(" ").trim();
  const name = firstOf(attrs, NAME_ATTR_NAMES) ?? (combined || email.split("@")[0]);

  return { assertionId, issuer: options.idpEntityId, nameId, email, name, notOnOrAfter };
}
