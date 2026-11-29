import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { renderSVG } from "uqr";
import { publicLanEnrollment } from "./lan-enrollment.mjs";

const types = { cer: "application/pkix-cert", mobileconfig: "application/x-apple-aspen-config" };

export function isEnrollmentHost(host, ip, port) {
  return host === ip + ":" + port || (port === 80 && host === ip);
}

export async function shareLanEnrollment(data, ip, { out, format = "cer", port }) {
  if (!out || extname(out).toLowerCase() !== ".svg") throw new Error("Supply --out FILE.svg for the enrollment QR code.");
  if (!Object.hasOwn(types, format)) throw new Error("Choose the cer or mobileconfig enrollment format.");
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) throw new Error("Choose a port between 1 and 65535.");
  const { bytes, fingerprint } = await publicLanEnrollment(data, ip, "." + format);
  const file = "open-workspace." + format, path = "/" + randomUUID() + "/" + file;
  let claimed = false;
  const server = createServer((request, response) => {
    response.setHeader("connection", "close");
    if (claimed || request.url !== path || !isEnrollmentHost(request.headers.host, ip, server.address().port) ||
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
  server.listen(Number(port ?? 0), ip);
  await once(server, "listening");
  const url = new URL(path, "http://" + ip + ":" + server.address().port).href;
  try {
    await writeFile(out, renderSVG(url, { border: 4 }), { flag: "wx", mode: 0o600 });
  } catch (error) { server.close(); throw error; }
  return { url, fingerprint, server };
}
