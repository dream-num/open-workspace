import { createPrivateKey, generateKeyPairSync, randomUUID, X509Certificate, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { certificate, newSerial } from "./certificate.ts";

const day = 86_400_000;
const organization = "Open Workspace local HTTPS";
const who = (common: string) => ({ common, organization });
const keys = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();

function localAddress(ip: string) {
  const [first, second] = ip.split(".").map(Number);
  if (isIP(ip) !== 4 || !(first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31)) {
    throw new Error("Supply a single private IPv4 address from 10/8, 172.16/12 or 192.168/16.");
  }
}

export async function readLanAddress(data: string) {
  const ip = await readFile(join(data, "lan-https", "ip"), "utf8");
  localAddress(ip);
  return ip;
}

function serverPem(ip: string, issuer: string, signer: KeyObject, now: number) {
  const ca = new X509Certificate(issuer);
  if (ca.subject !== `O=${organization}\nCN=OWS issuer ${ip}`) throw new Error("The local HTTPS issuer does not match the enrolled address.");
  if (!ca.checkPrivateKey(signer)) throw new Error("The local HTTPS issuer and key do not match.");
  const end = Math.min(now + 90 * day, Date.parse(ca.validTo));
  if (end <= now || now < Date.parse(ca.validFrom)) throw new Error("The local HTTPS issuer is outside its validity period.");
  const leaf = keys();
  const signed = certificate({
    serial: newSerial(), subject: who("Open Workspace LAN server"), issuer: who(`OWS issuer ${ip}`), publicKey: leaf.publicKey, issuerPublicKey: ca.publicKey, signer,
    authority: false, names: [ip], serverOnly: true, notBefore: new Date(now - 60_000), notAfter: new Date(end),
  });
  return signed + issuer + pem(leaf.privateKey);
}

/** Only the public anchor leaves the installation. Its signing key is discarded once the restricted issuer exists. */
export async function initializeLanHttps(data: string, ip: string, now = Date.now()) {
  localAddress(ip);
  const directory = join(data, "lan-https");
  const root = keys(), issuer = keys();
  const start = new Date(now - 60_000), end = new Date(now + 3650 * day);
  const rootName = who(`OWS local HTTPS ${ip}`);
  const anchor = certificate({
    serial: newSerial(), subject: rootName, issuer: rootName, publicKey: root.publicKey, issuerPublicKey: root.publicKey, signer: root.privateKey,
    authority: true, pathLength: 1, permittedIp: ip, notBefore: start, notAfter: end,
  });
  const ca = certificate({
    serial: newSerial(), subject: who(`OWS issuer ${ip}`), issuer: rootName, publicKey: issuer.publicKey, issuerPublicKey: root.publicKey, signer: root.privateKey,
    authority: true, pathLength: 0, permittedIp: ip, notBefore: start, notAfter: end,
  });
  await mkdir(data, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(data, ".lan-https-"));
  try {
    for (const [name, value] of Object.entries({
      "root.pem": anchor, "issuer.pem": ca, "issuer-key.pem": pem(issuer.privateKey), "ip": ip,
      "server.pem": serverPem(ip, ca, issuer.privateKey, now),
    })) await writeFile(join(stage, name), value, { mode: 0o600 });
    // Publishing the entire directory also makes concurrent first starts leave one installation identity.
    try { await rename(stage, directory); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && !(process.platform === "win32" && code === "EPERM")) throw error;
      if (await readFile(join(directory, "ip"), "utf8") !== ip) throw new Error("This installation already has a different HTTPS address.");
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { directory, fingerprint: new X509Certificate(await readFile(join(directory, "root.pem"))).fingerprint256 };
}

/** Publish a fresh leaf and key together. Readers either open the old bundle or the complete replacement. */
export async function renewLanHttps(data: string, now = Date.now(), expectedIssuer?: string) {
  const dir = join(data, "lan-https");
  const ip = await readLanAddress(data);
  const issuer = await readFile(join(dir, "issuer.pem"), "utf8");
  const ca = new X509Certificate(issuer);
  const root = new X509Certificate(await readFile(join(dir, "root.pem")));
  if (!ca.checkIssued(root) || !ca.verify(root.publicKey) || (expectedIssuer && ca.fingerprint256 !== expectedIssuer)) {
    throw new Error("The local HTTPS issuer does not match the enrolled authority.");
  }
  const signer = createPrivateKey(await readFile(join(dir, "issuer-key.pem")));
  const updated = serverPem(ip, issuer, signer, now);
  const next = join(dir, `.server-${randomUUID()}`);
  try {
    await writeFile(next, updated, { flag: "wx", mode: 0o600 });
    await rename(next, join(dir, "server.pem"));
  } finally {
    await rm(next, { force: true });
  }
}
