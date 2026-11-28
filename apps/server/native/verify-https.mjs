import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

/** Trust the installed server's public issuer for these requests without enrolling the test machine. */
export async function enrollServiceHttps({ data, port, cli, credentials }) {
  const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(entry.address))?.address;
  assert.ok(address, "The disposable installation needs an assigned private IPv4 address");
  cli(["https", "init", "--ip", address, "--data", data]);
  const ca = await readFile(join(data, "lan-https", "root.pem"));
  const origin = `https://${address}:${port}`;
  async function call(path, body, session) {
    const response = await new Promise((resolve, reject) => {
      const req = request(origin + "/workspace-api/" + path, {
        method: body ? "POST" : "GET", ca, agent: false, signal: AbortSignal.timeout(5000),
        headers: { origin, ...(body && { "content-type": "application/json" }), ...(session && { cookie: session }) },
      }, resolve);
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
    assert.equal(response.statusCode, 200, path);
    let text = "";
    for await (const chunk of response) text += chunk;
    return { body: JSON.parse(text), cookies: response.headers["set-cookie"] ?? [] };
  }
  await assert.rejects(call("session"), { code: "ECONNREFUSED" });
  let cookie;
  return async id => {
    assert.equal((await call("session")).body.principal, null);
    if (!cookie) {
      const login = await call("account/sign-in/password", credentials);
      cookie = login.cookies.map(line => line.split(";")[0]).find(value => value.startsWith("__Host-ow_session="));
      assert.ok(cookie, "The installed account signs in on its new HTTPS origin");
    }
    // A restart, rollback or reinstall must preserve this exact signed-in session and the original document.
    return (await call("capabilities/office.doc.read", { id }, cookie)).body;
  };
}
