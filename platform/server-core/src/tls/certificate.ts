import { createHash, randomBytes, sign, type KeyObject } from "node:crypto";
import { isIP } from "node:net";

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
  /** Browser trust is confined to a single IPv4 installation. Cluster authorities leave this unset. */
  permittedIp?: string;
  /** Additional IPv4/IPv6 addresses allowed by NameConstraints alongside permittedIp. */
  permittedIps?: string[];
  /** Optional local DNS hostnames allowed by NameConstraints alongside permittedIp. */
  permittedDns?: string[];
  pathLength?: number;
  serverOnly?: boolean;
  /** Host names and addresses the certificate is good for. */
  names?: string[];
}

export function certificate(issue: Issue): string {
  const subjectKey = keyIdentifier(issue.publicKey);
  const constrainedIps = issue.permittedIp ? [issue.permittedIp, ...(issue.permittedIps ?? [])] : (issue.permittedIps ?? []);
  const hasConstraints = constrainedIps.length > 0 || Boolean(issue.permittedDns?.length);
  const extensions = issue.authority ? [
    extension("2.5.29.19", sequence(yes, ...(issue.pathLength === undefined ? [] : [integer(Buffer.from([issue.pathLength]))])), true),
    // keyCertSign and cRLSign: bits 5 and 6.
    extension("2.5.29.15", bits(Buffer.from([0x06]), 1), true),
    extension("2.5.29.14", octets(subjectKey)),
    ...(hasConstraints ? [nameConstraints(constrainedIps, issue.permittedDns ?? []), extension("2.5.29.37", sequence(oid("1.3.6.1.5.5.7.3.1")))] : []),
  ] : [
    extension("2.5.29.19", sequence(), true),
    // digitalSignature: bit 0.
    extension("2.5.29.15", bits(Buffer.from([0x80]), 7), true),
    extension("2.5.29.37", sequence(oid("1.3.6.1.5.5.7.3.1"), ...(issue.serverOnly ? [] : [oid("1.3.6.1.5.5.7.3.2")]))),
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

/** Confine browser trust to the named IP /32 or /128 addresses and any explicitly permitted DNS names. */
function nameConstraints(ips: string[], dnsNames: string[]) {
  const permitted: Buffer[] = [];
  const excluded: Buffer[] = [];
  let hasIpv4 = false;
  let hasIpv6 = false;
  for (const ip of ips) {
    const kind = isIP(ip);
    if (kind === 4) {
      hasIpv4 = true;
      permitted.push(sequence(tlv(0x87, Buffer.from(ip.split(".").map(Number)), Buffer.alloc(4, 0xff))));
    } else if (kind === 6) {
      hasIpv6 = true;
      permitted.push(sequence(tlv(0x87, ipv6(ip), Buffer.alloc(16, 0xff))));
    } else {
      throw new Error("A valid IPv4 or IPv6 address is required.");
    }
  }
  if (dnsNames.length) {
    for (const host of dnsNames) {
      if (!host || host.length > 253 || isIP(host) !== 0 ||
          !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)) {
        throw new Error("A valid ASCII DNS name is required for NameConstraints.");
      }
      permitted.push(sequence(tlv(0x82, Buffer.from(host, "ascii"))));
    }
  } else {
    // An empty DNS intersection prevents an issuer from certifying any DNS name.
    const dns = sequence(tlv(0x82, Buffer.from("invalid", "ascii")));
    permitted.push(dns);
    excluded.push(dns);
  }
  if (!hasIpv4) excluded.push(sequence(tlv(0x87, Buffer.alloc(8))));
  if (!hasIpv6) excluded.push(sequence(tlv(0x87, Buffer.alloc(32))));
  return extension("2.5.29.30", sequence(tlv(0xa0, ...permitted), ...(excluded.length ? [tlv(0xa1, ...excluded)] : [])), true);
}

function ipv6(address: string): Buffer {
  if (address.includes(".") || isIP(address) !== 6) {
    throw new Error("A standard hex IPv6 address without dotted-quad notation is required.");
  }
  const halves = address.split("::");
  if (halves.length > 2) throw new Error("Invalid IPv6 address.");
  const parts = (text: string) => text ? text.split(":") : [];
  const before = parts(halves[0]!);
  const after = halves.length === 2 ? parts(halves[1]!) : [];
  const missing = halves.length === 2 ? 8 - before.length - after.length : 0;
  if (missing < 0) throw new Error("Invalid IPv6 address.");
  const groups = halves.length === 2 ? [...before, ...Array(missing).fill("0"), ...after] : before;
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-fA-F]{1,4}$/.test(group))) {
    throw new Error("Invalid IPv6 address.");
  }
  return Buffer.from(groups.flatMap((group) => { const value = parseInt(group, 16); return [value >> 8, value & 0xff]; }));
}
