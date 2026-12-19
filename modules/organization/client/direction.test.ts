import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { physicalSides } from "@open-workspace/client-core/direction";

test("no stylesheet of Organization names a physical left or right", () => {
  const here = import.meta.dirname;
  const files = readdirSync(here).filter((name) => name.endsWith(".css")).sort();
  assert.deepEqual(files, ["group-spaces.css", "groups-app.css", "member-grants.css", "organization.css"]);
  const found = files.flatMap((file) => physicalSides(readFileSync(join(here, file), "utf8")).map((declaration) => `${file}: ${declaration}`));
  assert.deepEqual(found, []);
});
