import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { openBlobStores } from "./index.ts";
import { localBlobStores } from "./local.ts";
import { moveBytes } from "./move.ts";

/* Moving a data directory's bytes into an object store (pnpm storage:move): every object, once, the source untouched. */

const standInPath = fileURLToPath(new URL("../../tests/support/s3-server.mjs", import.meta.url));
let endpoint: string;
let stop: () => void;
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  endpoint = `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`;
  stop = () => child.kill();
});
after(() => stop?.());

test("the bytes of the data directory move into the object store under the same keys, and a second run copies nothing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-move-"));
  try {
    const local = localBlobStores(directory);
    const blobs = local.area("blobs");
    for (const [key, text] of [["legacy-id", "kept before N1"], ["file.k1", "kept since"]]) {
      const pending = await blobs.begin(key);
      await pending.write([Buffer.from(text)], { final: true });
      await pending.commit();
    }
    // An upload under way is not an object yet, and stays behind.
    await (await blobs.begin("file.k2")).write([Buffer.from("half")]);
    const { stores } = openBlobStores({
      kind: "s3", s3: { endpoint, region: "us-east-1", bucket: "workspace", prefix: "moved", pathStyle: true, accessKeyId: "stand-in-key", secretAccessKey: "stand-in-secret" },
    }, directory);
    assert.deepEqual(await moveBytes(local, stores), [{ area: "blobs", copied: 2, kept: 0, bytes: 24 }]);
    const read = async (key: string) => { const chunks: Buffer[] = []; for await (const chunk of await stores.area("blobs").read(key)) chunks.push(chunk as Buffer); return Buffer.concat(chunks).toString(); };
    assert.equal(await read("legacy-id"), "kept before N1");
    assert.equal(await read("file.k1"), "kept since");
    assert.equal(await stores.area("blobs").stat("file.k2"), undefined);
    assert.deepEqual(await moveBytes(local, stores), [{ area: "blobs", copied: 0, kept: 2, bytes: 0 }]);
    assert.equal((await blobs.stat("legacy-id"))?.size, 14);
    await stores.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
