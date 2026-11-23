import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

function parse(text) {
  let value;
  try { value = JSON.parse(text); } catch { /* Use one message without echoing input. */ }
  if (!value || typeof value.license !== "string" || !value.license.trim() ||
      typeof value.licenseKey !== "string" || !value.licenseKey.trim()) {
    throw new Error("Supply JSON with nonempty license and licenseKey strings.");
  }
  return { license: value.license.trim(), licenseKey: value.licenseKey.trim() };
}

export async function saveLicense(data, text) {
  const pair = parse(text);
  await mkdir(data, { recursive: true, mode: 0o700 });
  const temporary = join(data, ".license-" + randomUUID());
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(pair) + "\n");
    await file.sync();
    await file.close();
    await rename(temporary, join(data, "license.json"));
  } finally {
    await file.close();
    await rm(temporary, { force: true });
  }
}

export async function loadLicense(data, env) {
  if (env.UNIVER_LICENSE || env.UNIVER_LICENSE_KEY) return;
  let text;
  try { text = await readFile(join(data, "license.json"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  const { license, licenseKey } = parse(text);
  env.UNIVER_LICENSE = license;
  env.UNIVER_LICENSE_KEY = licenseKey;
}
