import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyLinuxPackage } from "../linux/verify.mjs";

const pkg = "open-workspace-server";
const install = (file, run) => run("dpkg", ["--force-confold", "--install", file], { env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });

await verifyLinuxPackage({
  name: "Debian",
  check(archive, run) {
    assert.equal(run("dpkg-deb", ["-f", archive, "Package"]), pkg);
    assert.match(run("dpkg-deb", ["-f", archive, "Version"]), /-1$/u);
  },
  install,
  expectFailedUpgrade(file, run, message = /dpkg failed/u) { assert.throws(() => install(file, run), message); },
  remove(run) { run("dpkg", ["--remove", pkg]); },
  purge(run) { run("dpkg", ["--purge", pkg]); },
  async candidates(archive, work, run) {
    const baseVersion = run("dpkg-deb", ["-f", archive, "Version"]);
    const unpacked = join(work, "unpacked");
    run("dpkg-deb", ["--raw-extract", archive, unpacked]);
    const manifest = join(unpacked, "DEBIAN/control");
    const original = await readFile(manifest, "utf8");
    const candidate = async revision => {
      await writeFile(manifest, original.replace("Version: " + baseVersion, "Version: " + baseVersion.replace(/-1$/u, "-" + revision)));
      const path = join(work, "candidate-" + revision + ".deb");
      run("dpkg-deb", ["--root-owner-group", "-Zgzip", "-z1", "--build", unpacked, path]);
      return path;
    };
    const good = await candidate(2);
    await writeFile(join(unpacked, "usr/lib/open-workspace-server/payload/node_modules/@open-workspace/server/bin/open-workspace.mjs"), "#!/usr/bin/env node\nprocess.exit(19);\n");
    const bad = await candidate(3);
    return { good, bad };
  },
});
