import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { physicalSides } from "@open-workspace/client-core/direction";

/*
 * Drive's stylesheets turn with the reading direction (G5; GLB-044; GAT-23): none names a physical left or right,
 * apart from declarations marked as physical on purpose.
 */

test("GAT-23: no stylesheet of Drive names a physical left or right", () => {
  const here = import.meta.dirname;
  const files = readdirSync(here).filter((name) => name.endsWith(".css"));
  assert.deepEqual(files.sort(), ["access-form.css", "admin-files.css", "admin-labels.css", "drive.css", "public-file.css", "team-drive.css"]);
  const found = files.flatMap((file) => physicalSides(readFileSync(join(here, file), "utf8")).map((declaration) => `${file}: ${declaration}`));
  assert.deepEqual(found, []);
});
