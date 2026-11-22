import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { admin, base, matrix, passed, room } from "./http.mts";

const owner = await admin();
const fixtureFile = new URL("./restore-fixture.json", import.meta.url);
const fixture = JSON.parse(await readFile(fixtureFile, "utf8"));
const headers = { Authorization: "Bearer " + owner.access_token };
const content = "m1 synthetic backup fixture\n";
if (process.argv.includes("--before")) {
  const upload = await fetch(base + "/_matrix/media/v3/upload?filename=m1-fixture.txt", {
    method: "POST", headers: { ...headers, "Content-Type": "text/plain" }, body: content,
  });
  if (!upload.ok) throw new Error("Media upload status " + upload.status);
  const body = await upload.json();
  fixture.media = body.content_uri;
  await writeFile(fixtureFile, JSON.stringify(fixture), { mode: 0o600 });
}
const restored = passed(await matrix("GET", room(fixture.roomId) + "/event/" + encodeURIComponent(fixture.eventId), owner), "fetch saved event");
assert.equal(restored.content.body, fixture.body);
assert.equal(fixture.grantSetSize, 3);
const mediaPath = fixture.media.replace(/^mxc:\/\//, "");
const download = await fetch(base + "/_matrix/client/v1/media/download/" + mediaPath, { headers });
assert.equal(download.status, 200);
assert.equal(await download.text(), content);
console.log("workspace fixture, event and media verified " + (process.argv.includes("--before") ? "before backup" : "after restore"));
