import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";

const site = new Map([["/", await readFile("dist/index.html")]]);
for (const name of await readdir("dist/assets")) {
  site.set("/assets/" + name, await readFile(join("dist", "assets", name)));
}
const manifest = JSON.parse(await readFile("dist/.vite/manifest.json", "utf8"));
const entry = manifest["index.html"];
const entryPath = "/" + entry.file;
assert.equal(entry.imports, undefined);
assert.equal(entry.dynamicImports.length, 1);
const chatChunk = manifest[entry.dynamicImports[0]];
assert.equal(chatChunk.name, "chat");
assert.equal(chatChunk.isDynamicEntry, true);
const bytes = (pathname) => site.get(pathname).length;
const gzipBytes = (pathname) => gzipSync(site.get(pathname)).length;
assert.ok(gzipBytes(entryPath) <= 100 * 1024);

const server = createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  const body = site.get(path);
  if (!body) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": path.endsWith(".js") ? "text/javascript" : "text/html" }).end(body);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage();
  const loaded = [];
  const errors = [];
  page.on("response", (reply) => {
    const path = new URL(reply.url()).pathname;
    if (path.startsWith("/assets/")) {
      assert.equal(reply.status(), 200);
      loaded.push(path);
    }
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const url = "http://127.0.0.1:" + server.address().port;
  await page.goto(url, { waitUntil: "networkidle" });
  assert.deepEqual(loaded, [entryPath]);
  assert.equal(await page.locator("output").textContent(), "Workspace");
  await page.getByRole("link", { name: "Chat" }).click();
  await page.getByText("Chat SDK ready", { exact: true }).waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual(errors, []);
  const lazy = [...new Set(loaded.slice(1))];
  assert.deepEqual(lazy, ["/" + chatChunk.file]);
  const footprint = (path) => ({ path, bytes: bytes(path), gzipBytes: gzipBytes(path) });
  console.log(JSON.stringify({
    initial: footprint(entryPath),
    lazy: lazy.map(footprint),
    lazyFiles: lazy.length,
    lazyGzipBytes: lazy.reduce((sum, path) => sum + gzipBytes(path), 0),
    unusedAssets: [...site.keys()].filter((path) => path !== "/" && !loaded.includes(path)).map(footprint),
  }, null, 2));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
