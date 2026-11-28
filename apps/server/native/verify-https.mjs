import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

/** Enroll the installed command on its own disposable machine and trust the public issuer for one request only. */
export async function enrollServiceHttps(data, port, cli) {
  const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(entry.address))?.address;
  assert.ok(address, "The disposable installation needs an assigned private IPv4 address");
  cli(["https", "init", "--ip", address, "--data", data]);
  const ca = await readFile(join(data, "lan-https", "root.pem"));
  const session = () => new Promise((resolve, reject) => {
    const req = get({ host: address, port, path: "/workspace-api/session", ca, agent: false, timeout: 5000 }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: res.statusCode, text })).on("error", reject);
    });
    req.on("error", reject).on("timeout", () => req.destroy(new Error("The installed HTTPS service did not respond.")));
  });
  await assert.rejects(session(), { code: "ECONNREFUSED" });
  return async () => {
    const { status, text } = await session();
    assert.equal(status, 200);
    assert.equal(JSON.parse(text).principal, null);
  };
}
