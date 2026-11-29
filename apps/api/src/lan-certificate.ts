import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { renewLanHttps } from "@open-workspace/server-core/tls/lan";

/** Keep the original LAN issuer and IP across every handshake, including an operator-initiated renewal. */
export async function localCertificates(data: string, ip: string) {
  const dir = join(data, "lan-https"), pem = join(dir, "server.pem");
  const issuer = new X509Certificate(await readFile(join(dir, "issuer.pem")));
  const publicRoot = new X509Certificate(await readFile(join(dir, "root.pem")));
  if (!issuer.checkIssued(publicRoot) || !issuer.verify(publicRoot.publicKey)) throw new Error("The local HTTPS issuer does not match the enrolled root.");
  async function load() {
    const bytes = await readFile(pem);
    const cert = new X509Certificate(bytes);
    const key = createPrivateKey(bytes);
    if (!cert.checkIP(ip) || !cert.checkIssued(issuer) || !cert.verify(issuer.publicKey) || !cert.checkPrivateKey(key)) {
      throw new Error("The server certificate and key do not match the enrolled LAN identity.");
    }
    // Always send the enrolled intermediate, even when the on-disk bundle omits it.
    return { bytes: Buffer.from(cert.toString() + issuer.toString() + key.export({ type: "pkcs8", format: "pem" })), cert };
  }
  return {
    dir,
    async current(now = Date.now()) {
      const current = await load();
      const start = Date.parse(current.cert.validFrom), end = Date.parse(current.cert.validTo);
      if (now < start) throw new Error("The LAN HTTPS certificate is not yet valid. Check the system clock.");
      // Rotate at two thirds of the leaf lifetime, unless the issuer itself expires at the same time.
      if (now >= start + (end - start) * 2 / 3 && end < Date.parse(issuer.validTo)) {
        try {
          await renewLanHttps(data, now, issuer.fingerprint256);
          const renewed = await load();
          if (now < Date.parse(renewed.cert.validFrom) || now >= Date.parse(renewed.cert.validTo)) throw new Error("The renewed LAN certificate is outside its validity period.");
          return renewed;
        } catch {
          if (now >= end) throw new Error("The expired LAN HTTPS certificate could not be renewed. Check the enrolled issuer and key.");
          return { ...current, warning: "LAN HTTPS renewal failed. The current certificate remains valid until " + current.cert.validTo + "." };
        }
      }
      if (now >= end) throw new Error("The LAN HTTPS issuer has expired. Enroll a new installation identity.");
      return current;
    },
  };
}
