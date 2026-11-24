import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import { isIP } from "node:net";

/*
 * The cluster's certificate authority (N2, decision 0017, item 4): a self-signed certificate and the certificates it
 * signs for machines, each for server and client authentication, so that machines speak to each other over TLS with
 * certificates on both sides. Node.js reads and checks certificates (`X509Certificate`, `tls`) but does not make
 * them, and the rule on dependencies asks to use what the platform has: the few structures of RFC 5280 a certificate
 * needs are written here in DER, and every one made is read back by Node's own parser in the tests.
 *
 * Keys are ECDSA on P-256 with SHA-256, which every TLS stack accepts.
 */

/* DER, as much of it as a certificate needs. */
function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const sequence = (...items: Buffer[]) => tlv(0x30, ...items);
const set = (...items: Buffer[]) => tlv(0x31, ...items);
const integer = (bytes: Buffer) => tlv(0x02, bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const octets = (bytes: Buffer) => tlv(0x04, bytes);
const bits = (bytes: Buffer, unused = 0) => tlv(0x03, Buffer.from([unused]), bytes);
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, "utf8"));
const yes = tlv(0x01, Buffer.from([0xff]));
const explicit = (number: number, content: Buffer) => tlv(0xa0 | number, content);
function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const groups: number[] = [];
    for (let value = part; ; value = Math.floor(value / 128)) {
      groups.unshift(value % 128);
      if (value < 128) break;
    }
    bytes.push(...groups.map((group, at) => at < groups.length - 1 ? group | 0x80 : group));
  }
  return tlv(0x06, Buffer.from(bytes));
}
function time(at: Date): Buffer {
  const iso = at.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  // RFC 5280, 4.1.2.5: UTCTime through 2049, GeneralizedTime after.
  return at.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${iso}Z`));
}
const name = (common: string, organization: string) => sequence(
  set(sequence(oid("2.5.4.10"), utf8(organization))),
  set(sequence(oid("2.5.4.3"), utf8(common))),
);
const extension = (id: string, value: Buffer, critical = false) => sequence(oid(id), ...(critical ? [yes] : []), octets(value));
const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

/** The subject public key's bits, for the key identifiers (RFC 5280, 4.2.1.2, method 1). */
function keyIdentifier(publicKey: KeyObject) {
  const spki = publicKey.export({ type: "spki", format: "der" });
  // The SPKI's last element is the BIT STRING of the key; for P-256 it is the last 65 bytes.
  return createHash("sha1").update(spki.subarray(spki.length - 65)).digest();
}

export interface Authority {
  /** PEM. */
  certificate: string;
  /** PKCS #8 PEM. Kept sealed with the cluster's secret key. */
  privateKey: string;
}

/** A serial: 16 random bytes, positive (RFC 5280, 4.1.2.2), as upper-case hex the way Node reports it. */
export const newSerial = () => {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return bytes.toString("hex").toUpperCase();
};

interface Issue {
  serial: string;
  subject: { common: string; organization: string };
  issuer: { common: string; organization: string };
  publicKey: KeyObject;
  issuerPublicKey: KeyObject;
  signer: KeyObject;
  notBefore: Date;
  notAfter: Date;
  authority: boolean;
  /** Host names and addresses the certificate is good for. */
  names?: string[];
}

function certificate(issue: Issue): string {
  const subjectKey = keyIdentifier(issue.publicKey);
  const extensions = issue.authority ? [
    extension("2.5.29.19", sequence(yes), true),
    // keyCertSign and cRLSign: bits 5 and 6.
    extension("2.5.29.15", bits(Buffer.from([0x06]), 1), true),
    extension("2.5.29.14", octets(subjectKey)),
  ] : [
    extension("2.5.29.19", sequence(), true),
    // digitalSignature: bit 0.
    extension("2.5.29.15", bits(Buffer.from([0x80]), 7), true),
    extension("2.5.29.37", sequence(oid("1.3.6.1.5.5.7.3.1"), oid("1.3.6.1.5.5.7.3.2"))),
    extension("2.5.29.14", octets(subjectKey)),
    extension("2.5.29.35", sequence(tlv(0x80, keyIdentifier(issue.issuerPublicKey)))),
    ...(issue.names?.length ? [extension("2.5.29.17", sequence(...issue.names.map((entry) => {
      const kind = isIP(entry);
      if (kind === 4) return tlv(0x87, Buffer.from(entry.split(".").map(Number)));
      if (kind === 6) return tlv(0x87, ipv6(entry));
      return tlv(0x82, Buffer.from(entry, "ascii"));
    })))] : []),
  ];
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(Buffer.from(issue.serial, "hex")),
    ECDSA_SHA256,
    name(issue.issuer.common, issue.issuer.organization),
    sequence(time(issue.notBefore), time(issue.notAfter)),
    name(issue.subject.common, issue.subject.organization),
    issue.publicKey.export({ type: "spki", format: "der" }),
    explicit(3, sequence(...extensions)),
  );
  const signature = sign("sha256", tbs, issue.signer);
  const der = sequence(tbs, ECDSA_SHA256, bits(signature));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function ipv6(address: string): Buffer {
  const [head, tail = ""] = address.split("::");
  const parts = (text: string) => text ? text.split(":") : [];
  const before = parts(head);
  const after = parts(tail);
  const groups = address.includes("::") ? [...before, ...Array(8 - before.length - after.length).fill("0"), ...after] : before;
  return Buffer.from(groups.flatMap((group) => { const value = parseInt(group, 16); return [value >> 8, value & 0xff]; }));
}

const DAY = 24 * 60 * 60 * 1000;
const ORGANIZATION = "Open Workspace cluster";

/** Makes a cluster's authority: a key pair and a self-signed certificate good for ten years. */
export function makeAuthority(cluster: string, now = Date.now()): Authority {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const who = { common: `Open Workspace cluster ${cluster}`, organization: ORGANIZATION };
  return {
    certificate: certificate({
      serial: newSerial(), subject: who, issuer: who, publicKey, issuerPublicKey: publicKey, signer: privateKey,
      notBefore: new Date(now - 60_000), notAfter: new Date(now + 3650 * DAY), authority: true,
    }),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}

/** A machine's key pair, made on the machine itself: the private half never leaves it. */
export function makeNodeKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { publicKey: publicKey.export({ type: "spki", format: "pem" }) as string, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

/** Signs a machine's certificate: its id as the common name, good for a year, for servers and clients alike. */
export function issueCertificate(authority: Authority, request: { node: string; publicKey: string; names?: string[]; serial?: string; days?: number }, now = Date.now()) {
  const ca = new X509Certificate(authority.certificate);
  const serial = request.serial ?? newSerial();
  const publicKey = createPublicKey(request.publicKey);
  if (publicKey.asymmetricKeyType !== "ec" || publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("A machine's key must be ECDSA on P-256.");
  }
  const notAfter = new Date(now + (request.days ?? 365) * DAY);
  return {
    serial,
    expiresAt: notAfter.getTime(),
    certificate: certificate({
      serial, subject: { common: request.node, organization: ORGANIZATION }, issuer: { common: commonName(ca.subject), organization: ORGANIZATION },
      publicKey, issuerPublicKey: ca.publicKey, signer: createPrivateKey(authority.privateKey),
      notBefore: new Date(now - 60_000), notAfter, authority: false, names: request.names,
    }),
  };
}

const commonName = (subject: string) => subject.split("\n").find((line) => line.startsWith("CN="))!.slice(3);

/** The SHA-256 of a certificate's DER, base64url: what a token carries to name the cluster's authority. */
export const fingerprintOf = (pem: string) => createHash("sha256").update(new X509Certificate(pem).raw).digest("base64url");

/** Whether `pem` was signed by the authority and holds now; answers its serial and common name. */
export function verifyIssued(authority: string, pem: string, now = Date.now()) {
  const ca = new X509Certificate(authority);
  const issued = new X509Certificate(pem);
  if (!issued.verify(ca.publicKey) || !issued.checkIssued(ca)) return undefined;
  if (Date.parse(issued.validFrom) > now || Date.parse(issued.validTo) < now) return undefined;
  return { serial: issued.serialNumber.toUpperCase(), node: commonName(issued.subject), publicKey: issued.publicKey };
}
