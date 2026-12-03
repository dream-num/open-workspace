import { randomUUID, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";

/** Export the installation's public anchor for review in the device's native enrollment UI. */
export async function publicLanEnrollment(data: string, ip: string, suffix: string) {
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

export async function exportLanRoot(data: string, ip: string, out: string) {
  const { fingerprint, bytes } = await publicLanEnrollment(data, ip, extname(out).toLowerCase());
  // Exclusive creation also prevents an export from overwriting the installation's own files.
  await writeFile(out, bytes, { flag: "wx", mode: 0o644 });
  return fingerprint;
}

const types = { cer: "application/pkix-cert", mobileconfig: "application/x-apple-aspen-config" };

export function isEnrollmentHost(host: string | undefined, ip: string, port: number) {
  return host === ip + ":" + port || (port === 80 && host === ip);
}

export async function openLanEnrollment(data: string, ip: string, format: "cer" | "mobileconfig" = "cer", port = 0) {
  if (!Object.hasOwn(types, format)) throw new Error("Choose the cer or mobileconfig enrollment format.");
  const { bytes, fingerprint } = await publicLanEnrollment(data, ip, "." + format);
  const file = "open-workspace." + format, path = "/" + randomUUID() + "/" + file;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Choose a valid enrollment port.");
  let claimed = false, bound = 0;
  const server = createServer((request, response) => {
    response.setHeader("connection", "close");
    if (claimed || request.url !== path || !isEnrollmentHost(request.headers.host, ip, bound) ||
        (request.method !== "GET" && request.method !== "HEAD")) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": types[format], "content-length": Buffer.byteLength(bytes), "content-disposition": 'attachment; filename="' + file + '"',
      "cache-control": "no-store", "x-content-type-options": "nosniff",
    });
    if (request.method === "HEAD") { response.end(); return; }
    claimed = true;
    response.once("finish", () => server.close());
    response.once("close", () => { if (!response.writableFinished) claimed = false; });
    response.end(bytes);
  });
  server.listen(port, ip);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") { server.close(); throw new Error("The enrollment listener needs a TCP port."); }
  bound = address.port;
  const url = new URL(path, "http://" + ip + ":" + bound).href;
  return { url, fingerprint, server };
}
