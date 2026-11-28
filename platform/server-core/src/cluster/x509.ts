import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { certificate, newSerial } from "../tls/certificate.ts";

export { newSerial } from "../tls/certificate.ts";

/*
 * The cluster's certificate authority (N2, decision 0017, item 4): a self-signed certificate and the certificates it
 * signs for machines, each for server and client authentication, so that machines speak to each other over TLS with
 * certificates on both sides. Node.js reads and checks certificates (`X509Certificate`, `tls`) but does not make
 * them, and the rule on dependencies asks to use what the platform has: the few structures of RFC 5280 a certificate
 * needs are written here in DER, and every one made is read back by Node's own parser in the tests.
 *
 * Keys are ECDSA on P-256 with SHA-256, which every TLS stack accepts.
 */

export interface Authority {
  /** PEM. */
  certificate: string;
  /** PKCS #8 PEM. Kept sealed with the cluster's secret key. */
  privateKey: string;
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
