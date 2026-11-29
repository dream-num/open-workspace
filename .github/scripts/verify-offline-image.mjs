import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const origin = "http://localhost:3010", api = origin + "/workspace-api/";
for (let attempt = 0; attempt < 60; attempt++) {
  if (await fetch(api + "health/ready").then(response => response.ok, () => false)) break;
  await wait(1000);
}
assert.equal((await fetch(api + "health/ready")).status, 200);
const page = await fetch(origin);
assert.equal(page.status, 200);
assert.match(await page.text(), /<title>Open Workspace<\/title>/);
async function invoke(name, input) {
  const response = await fetch(api + "capabilities/" + name, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(input),
  });
  assert.equal(response.status, 200, name);
  return response.json();
}
const name = "Private image installation";
const expected = process.argv[2];
if (!expected) {
  const { id } = await invoke("drive.folder.create", { name });
  assert.ok(typeof id === "string" && id.length > 0);
  console.log(id);
} else {
  const files = await invoke("drive.file.list", {});
  assert.equal(files.find(file => file.id === expected)?.name, name);
  console.log("The offline replacement retained the original Drive folder.");
}
