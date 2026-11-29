import { randomUUID, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

/** Export the installation's public anchor for review in the device's native enrollment UI. */
export async function publicLanEnrollment(data, ip, suffix) {
  const root = new X509Certificate(await readFile(join(data, "lan-https", "root.pem")));
  const issuer = new X509Certificate(await readFile(join(data, "lan-https", "issuer.pem")));
  if (!root.ca || root.subject !== "O=Open Workspace local HTTPS\nCN=OWS local HTTPS " + ip ||
      !root.verify(root.publicKey) || !issuer.checkIssued(root) || !issuer.verify(root.publicKey)) {
    throw new Error("The public root and issuer do not match the enrolled LAN address.");
  }
  const fingerprint = root.fingerprint256;
  let bytes;
  if (suffix === ".cer") bytes = root.raw;
  else if (suffix === ".crt") bytes = root.toString();
  else if (suffix === ".mobileconfig") {
    const id = "org.open-workspace.lan." + fingerprint.replaceAll(":", "").toLowerCase();
    const title = "Open Workspace at " + ip;
    bytes = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>PayloadType</key><string>Configuration</string>
<key>PayloadScope</key><string>System</string>
<key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>${id}</string>
<key>PayloadUUID</key><string>${randomUUID()}</string>
<key>PayloadDisplayName</key><string>${title}</string>
<key>PayloadDescription</key><string>Compare this public certificate with the installation. SHA-256 ${fingerprint}</string>
<key>PayloadContent</key><array><dict>
<key>PayloadType</key><string>com.apple.security.root</string>
<key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>${id}.root</string>
<key>PayloadUUID</key><string>${randomUUID()}</string>
<key>PayloadDisplayName</key><string>${title}</string>
<key>PayloadContent</key><data>${root.raw.toString("base64")}</data>
</dict></array></dict></plist>
`;
  } else throw new Error("Choose a .cer, .crt or .mobileconfig enrollment file.");
  return { fingerprint, bytes };
}

export async function exportLanRoot(data, ip, out) {
  const { fingerprint, bytes } = await publicLanEnrollment(data, ip, extname(out).toLowerCase());
  // Exclusive creation also prevents an export from overwriting the installation's own files.
  await writeFile(out, bytes, { flag: "wx", mode: 0o644 });
  return fingerprint;
}
