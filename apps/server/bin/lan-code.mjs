import { writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { renderSVG } from "uqr";

export async function shareLanEnrollment(data, ip, { out, format = "cer", port }, open) {
  if (!out || extname(out).toLowerCase() !== ".svg") throw new Error("Supply --out FILE.svg for the enrollment QR code.");
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) throw new Error("Choose a port between 1 and 65535.");
  const transfer = await open(data, ip, format, Number(port ?? 0));
  try {
    await writeFile(out, renderSVG(transfer.url, { border: 4 }), { flag: "wx", mode: 0o600 });
  } catch (error) { transfer.server.close(); throw error; }
  return transfer;
}
