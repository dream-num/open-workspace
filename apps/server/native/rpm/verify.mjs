import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyLinuxPackage } from "../linux/verify.mjs";
import { packRpm } from "./build.mjs";

const pkg = "open-workspace-server";
const install = (path, run) => run("rpm", ["--upgrade", "--replacepkgs", "--oldpackage", path]);

await verifyLinuxPackage({
  name: "RPM",
  check(archive, run) {
    assert.equal(run("rpm", ["-qp", "--queryformat", "%{NAME}-%{RELEASE}", archive]), pkg + "-1");
  },
  install,
  expectFailedUpgrade(file, _run, message = /did not become ready/u) {
    // rpm can register the candidate even when its post-install script refuses activation.
    // The active release and existing workspace are checked again before repairing the package.
    const result = spawnSync("rpm", ["--upgrade", "--replacepkgs", "--oldpackage", file], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.match(result.stderr + result.stdout, message);
  },
  remove(run) { run("rpm", ["--erase", pkg]); },
  purge(run) { run("rpm", ["--erase", pkg]); },
  async candidates(archive, work, run) {
    const version = run("rpm", ["-qp", "--queryformat", "%{VERSION}", archive]);
    const root = join(work, "unpacked");
    await mkdir(root);
    // Stream the large archive directly between the two RPM tools. The archive path is a positional argument.
    run("bash", ["-e", "-o", "pipefail", "-c", 'rpm2cpio "$1" | cpio --extract --make-directories --quiet --no-absolute-filenames', "extract", archive], { cwd: root });
    const good = await packRpm(root, work, version, "2");
    await writeFile(join(root, "usr/lib/open-workspace-server/payload/node_modules/@open-workspace/server/bin/open-workspace.mjs"), "#!/usr/bin/env node\nprocess.exit(19);\n");
    const bad = await packRpm(root, work, version, "3");
    return { good, bad };
  },
});
