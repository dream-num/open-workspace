import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("a Windows process that stops its embedded PostgreSQL fixture exits on its own", { skip: process.platform !== "win32" }, () => {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { startTestPostgres } from ${JSON.stringify(import.meta.resolve("./postgres.ts"))};
    const fixture = await startTestPostgres("");
    try { await fixture.database(); } finally { await fixture.stop(); }
  `], { timeout: 90_000, windowsHide: true });
});
