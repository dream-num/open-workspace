import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import {
  clearEnvLicense,
  formatHelp,
  parseLicenseArgs,
  parseLicenseInput,
  readLicenseSource,
  writeDataLicense,
  writeEnvLicense,
} from "./license.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./license.mjs", import.meta.url));

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.content, "utf8");
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + body.byteLength;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test("parseLicenseArgs parses set, status, clear, shorthand positional path, and flags", () => {
  const setPos = parseLicenseArgs(["set", "./license-univer.zip", "--build", "--json"]);
  assert.equal(setPos.command, "set");
  assert.equal(setPos.options.file, "./license-univer.zip");
  assert.equal(setPos.options.build, true);
  assert.equal(setPos.options.json, true);

  const shorthand = parseLicenseArgs(["./license-univer.zip"]);
  assert.equal(shorthand.command, "set");
  assert.equal(shorthand.options.file, "./license-univer.zip");

  const split = parseLicenseArgs(["set", "--license-file", "a.txt", "--key-file=b.txt", "--data", "./d", "--no-verify"]);
  assert.equal(split.options.licenseFile, "a.txt");
  assert.equal(split.options.keyFile, "b.txt");
  assert.equal(split.options.data, "./d");
  assert.equal(split.options.verify, false);

  assert.equal(parseLicenseArgs(["status"]).command, "status");
  assert.equal(parseLicenseArgs(["clear"]).command, "clear");
  assert.throws(() => parseLicenseArgs(["--bogus"]), /Unknown option/);
  assert.match(formatHelp(), /pnpm license:set/);
});

test("parseLicenseInput and readLicenseSource support ZIP, JSON, folder, split files, and reject unsafe inputs without echoing secrets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ows-license-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const zipBytes = makeZip([
    { name: "__MACOSX/._license.txt", content: "junk", method: 0 },
    { name: "bundle/license.txt", content: "SECRET-ZIP-LIC\n", method: 8 },
    { name: "bundle/licenseKey.txt", content: "SECRET-ZIP-KEY\n", method: 8 },
  ]);
  const zipPath = join(dir, "license-univer.zip");
  await writeFile(zipPath, zipBytes);
  assert.deepEqual(await readLicenseSource({ file: zipPath }), {
    license: "SECRET-ZIP-LIC",
    licenseKey: "SECRET-ZIP-KEY",
    browserLicense: "SECRET-ZIP-LIC",
  });

  const jsonPath = join(dir, "license.json");
  await writeFile(jsonPath, JSON.stringify({ license: "JSON-LIC", licenseKey: "JSON-KEY", browserLicense: "BROWSER-LIC" }));
  assert.deepEqual(await readLicenseSource({ file: jsonPath }), {
    license: "JSON-LIC",
    licenseKey: "JSON-KEY",
    browserLicense: "BROWSER-LIC",
  });

  const extracted = join(dir, "extracted");
  await mkdir(extracted);
  await writeFile(join(extracted, "license.txt"), "DIR-LIC\n");
  await writeFile(join(extracted, "licenseKey.txt"), "DIR-KEY\n");
  assert.deepEqual(await readLicenseSource({ file: extracted }), {
    license: "DIR-LIC",
    licenseKey: "DIR-KEY",
    browserLicense: "DIR-LIC",
  });

  assert.deepEqual(await readLicenseSource({ stdinBytes: zipBytes }), {
    license: "SECRET-ZIP-LIC",
    licenseKey: "SECRET-ZIP-KEY",
    browserLicense: "SECRET-ZIP-LIC",
  });

  // Security rejections must never echo secret input.
  const secretLeak = "DO-NOT-ECHO-THIS-SECRET";
  assert.throws(
    () => parseLicenseInput(`{"license":"${secretLeak}"}`),
    (err) => err instanceof Error && !err.message.includes(secretLeak),
  );
  assert.throws(() => parseLicenseInput(makeZip([
    { name: "../license.txt", content: secretLeak },
    { name: "licenseKey.txt", content: "key" },
  ])));
  assert.throws(() => parseLicenseInput(makeZip([
    { name: "license.txt", content: secretLeak, flags: 0x1 },
    { name: "licenseKey.txt", content: "key", flags: 0x1 },
  ])));
});

test("writeEnvLicense, writeDataLicense and clearEnvLicense preserve unrelated settings, enforce 0600, and protect .env.example", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ows-license-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, ".env.local");
  const dataDir = join(dir, "data");

  await writeFile(envFile, "# Existing config\nWORKSPACE_AUTH=accounts\nPORT=3010\n");
  await writeEnvLicense(envFile, { license: "lic-v1", licenseKey: "key-v1", browserLicense: "lic-v1" });
  if (process.platform !== "win32") assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  const v1 = await readFile(envFile, "utf8");
  assert.match(v1, /WORKSPACE_AUTH=accounts/);
  assert.match(v1, /PORT=3010/);
  assert.match(v1, /UNIVER_LICENSE=lic-v1/);

  // Updating replaces previous values in place without duplicating entries.
  await writeEnvLicense(envFile, { license: "lic-v2", licenseKey: "key-v2", browserLicense: "browser-v2" });
  const v2 = await readFile(envFile, "utf8");
  assert.equal(v2.match(/^UNIVER_LICENSE=/gm)?.length, 1);
  assert.match(v2, /VITE_UNIVER_LICENSE=browser-v2/);
  assert.match(v2, /UNIVER_LICENSE=lic-v2/);
  assert.match(v2, /UNIVER_LICENSE_KEY=key-v2/);
  assert.match(v2, /WORKSPACE_AUTH=accounts/);

  // Data dir license.json write.
  const dataFile = await writeDataLicense(dataDir, { license: "lic-v2", licenseKey: "key-v2", browserLicense: "browser-v2" });
  if (process.platform !== "win32") assert.equal((await stat(dataFile)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(dataFile, "utf8")), { license: "lic-v2", licenseKey: "key-v2" });

  // Clearing removes only license variables and keeps other settings.
  const cleared = await clearEnvLicense(envFile);
  assert.deepEqual(cleared, { changed: true, removedFile: false });
  const afterClear = await readFile(envFile, "utf8");
  assert.match(afterClear, /WORKSPACE_AUTH=accounts/);
  assert.doesNotMatch(afterClear, /UNIVER_LICENSE/);

  // Clearing a license-only file removes it cleanly.
  const onlyLicense = join(dir, ".env.only");
  await writeEnvLicense(onlyLicense, { license: "a", licenseKey: "b", browserLicense: "a" });
  assert.deepEqual(await clearEnvLicense(onlyLicense), { changed: true, removedFile: true });
  assert.equal(existsSync(onlyLicense), false);

  // Refuses .env.example.
  await assert.rejects(() => writeEnvLicense(join(dir, ".env.example"), { license: "a", licenseKey: "b", browserLicense: "a" }), /\.env\.example/);
});

test("CLI status, set (with SDK rejection check and --no-verify), and clear work end to end without printing secrets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ows-license-e2e-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, ".env.local");
  const dataDir = join(dir, "data");

  // Default status against bundled dev license.
  const devStatus = spawnSync(process.execPath, [SCRIPT, "status", "--target", envFile, "--json"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(devStatus.status, 0, devStatus.stderr);
  const parsedStatus = JSON.parse(devStatus.stdout);
  assert.equal(parsedStatus.source, "development");
  assert.equal(parsedStatus.valid, true);
  assert.equal(parsedStatus.nodesLimit, 1);
  assert.equal(parsedStatus.browser.localValid, true);
  assert.equal(parsedStatus.browser.lanValid, false);

  // Invalid pair is rejected by live SDK verification without writing .env.local.
  const badSecret = "INVALID-SECRET-LICENSE-NEVER-PRINT";
  const badKey = "INVALID-SECRET-KEY-NEVER-PRINT";
  const badZip = join(dir, "bad.zip");
  await writeFile(badZip, makeZip([
    { name: "license.txt", content: badSecret },
    { name: "licenseKey.txt", content: badKey },
  ]));
  const rejected = spawnSync(process.execPath, [SCRIPT, "set", badZip, "--target", envFile], { cwd: ROOT, encoding: "utf8" });
  assert.notEqual(rejected.status, 0);
  assert.equal(existsSync(envFile), false);
  const combinedRejected = `${rejected.stdout}\n${rejected.stderr}`;
  assert.equal(combinedRejected.includes(badSecret), false);
  assert.equal(combinedRejected.includes(badKey), false);

  // --no-verify writes .env.local and --data/license.json, never echoing secrets, and clear reverts cleanly.
  const saved = spawnSync(process.execPath, [SCRIPT, "set", badZip, "--target", envFile, "--data", dataDir, "--no-verify", "--json"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout.includes(badSecret), false);
  assert.equal(saved.stdout.includes(badKey), false);
  assert.equal(JSON.parse(saved.stdout).saved, true);
  assert.equal(existsSync(envFile), true);
  assert.equal(existsSync(join(dataDir, "license.json")), true);

  const cleared = spawnSync(process.execPath, [SCRIPT, "clear", "--target", envFile, "--data", dataDir, "--json"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).cleared, true);
  assert.equal(existsSync(envFile), false);
  assert.equal(existsSync(join(dataDir, "license.json")), false);
});
