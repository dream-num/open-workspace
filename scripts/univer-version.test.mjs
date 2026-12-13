import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { UNIVER_RELEASE } from "../platform/core/src/files.ts";

test("the editors, collaboration service, covers and exported snapshots use the same installed SDK", () => {
  const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
  const version = JSON.parse(read("node_modules/@univerjs/core/package.json")).version;
  assert.equal(UNIVER_RELEASE, version);
  const pdf = "@univerjs-pro/exchange-pdf-node-binding";
  const exchange = JSON.parse(read("node_modules/@univerjs-pro/exchange-node/package.json"));
  for (const directory of ["", "services/covers/"]) {
    const manifest = JSON.parse(read(directory + "package.json"));
    for (const [name, pin] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
      if (!/^@(univerjs|univerjs-pro|univer-cli)\//.test(name)) continue;
      assert.equal(pin, name === pdf ? exchange.peerDependencies[pdf].replace(/^[~^]/, "") : version, name);
    }
  }
  const override = '"@univer-cli/headless-univer@' + version + '>@univer-cli/univer-render-runtime": "-"';
  assert.ok(read("pnpm-workspace.yaml").includes(override));
});
