import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadLicense, saveLicense } from "./bin/license.mjs";
import { manageService, serviceDefinition } from "./bin/service.mjs";

test("license set writes an owner-only complete pair, retains the original on bad input and respects deployment environment", async context => {
  const root = await mkdtemp(join(tmpdir(), "workspace-license-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await saveLicense(root, JSON.stringify({ license: "fixture-license", licenseKey: "fixture-key" }));
  const file = join(root, "license.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(saveLicense(root, '{"license":"private-fixture"}'), { message: "Supply JSON with nonempty license and licenseKey strings." });
  const environment = {};
  await loadLicense(root, environment);
  assert.deepEqual(environment, { UNIVER_LICENSE: "fixture-license", UNIVER_LICENSE_KEY: "fixture-key" });
  const provided = { UNIVER_LICENSE: "external" };
  await loadLicense(root, provided);
  assert.deepEqual(provided, { UNIVER_LICENSE: "external" });
});

for (const platform of ["linux", "darwin"]) test(platform + " service stages a package independent of npx, preserves data on upgrade and restores the previous release after a failed restart", async context => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-manager-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const calls: Array<[string, string[]]> = [];
  let failRestart = false;
  const host = { platform, directory: join(dir, "program"), definition: join(dir, "os", "unit"), user: "workspace", async run(command: string, args: string[]) {
    calls.push([command, args]);
    if (failRestart && (args.includes("restart") || args.includes("kickstart"))) {
      failRestart = false;
      throw new Error("Synthetic service restart failure");
    }
    return { stdout: "" };
  } };
  const data = join(dir, "data space & value");
  await mkdir(data);
  await writeFile(join(data, "keep"), "retained");
  await manageService("install", { package: "/temporary/npm/cache/package", data, envFile: "/etc/workspace/production.env", port: "3012" }, host);
  const def = await readFile(host.definition, "utf8");
  assert.ok(def.includes("current/node_modules/@open-workspace/server/bin/open-workspace.mjs"));
  assert.ok(!def.includes("/temporary/npm/cache"));
  assert.ok(def.includes("--env-file=/etc/workspace/production.env"));
  assert.match(def, platform === "linux" ? /WantedBy=multi-user.target/u : /<key>RunAtLoad<\/key><true\/>/u);
  assert.match(def, platform === "linux" ? /User=workspace/u : /<key>UserName<\/key><string>workspace/u);
  const first = await readlink(join(host.directory, "current"));
  await manageService("upgrade", { package: "@open-workspace/server@latest" }, host);
  const second = await readlink(join(host.directory, "current"));
  assert.notEqual(first, second);
  if (process.platform !== "win32") assert.equal((await stat(second)).mode & 0o777, 0o755);
  failRestart = true;
  await assert.rejects(manageService("upgrade", { package: "@open-workspace/server@latest" }, host), /Synthetic service restart failure/u);
  assert.equal(await readlink(join(host.directory, "current")), second);
  assert.equal(await readFile(join(data, "keep"), "utf8"), "retained");
  assert.equal(await readFile(host.definition, "utf8"), def);
  assert.ok(calls.some(([name, args]) => name === "npm" && args.includes("--install-links")));
});

test("a system service keeps argument boundaries and rejects control characters", () => {
  const args = ["/opt/node", '/a b/$name/%u/"quoted"', "--data", "/x & <y>"];
  const unit = serviceDefinition("linux", args, "workspace");
  assert.ok(unit.includes('$$name/%%u/\\"quoted\\"'));
  const plist = serviceDefinition("darwin", args, "workspace");
  assert.ok(plist.includes("/x &amp; &lt;y&gt;"));
  assert.throws(() => serviceDefinition("linux", ["/bad\npath"], "workspace"), /control character/u);
});
