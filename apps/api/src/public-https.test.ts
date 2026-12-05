import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { initializeLanHttps } from "@open-workspace/server-core/tls/lan";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": only the deployment operator can configure HTTPS or download LAN trust artifacts; reading never reveals secrets", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) t.after(() => postgres.stop());
  const app = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin", WORKSPACE_AUTH: "accounts", PORT: "3010",
    ...(postgres && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() }) });
  await app.database.accounts.addAdministrator("olga@example.com", Date.now());
  const admin = await app.person("olga", "admin"); await app.database.accounts.claimAdministrator("olga@example.com", "olga");
  const owner = await app.person("own", "owner"), member = await app.person("bob", "member");
  const get = () => app.capability("workspace.https.get", {}, admin);
  const first = await get(); assert.equal(first.status, 200); assert.equal(first.body.version, 0);
  const secret = randomBytes(32).toString("hex"), input = { version: 0, domain: "workspace.example.org", email: "it@example.org", port: 8443, provider: "cloudflare", account: "", credential: secret };
  for (const who of [owner, member]) for (const [id, fields] of [["get", {}], ["configure", input], ["issue", { version: 0, action: "staging" }], ["enroll", { format: "cer" }], ["trust", { format: "ps1" }]] as const) {
    assert.equal((await app.capability("workspace.https." + id, fields, who)).status, 403);
  }
  assert.equal((await app.capability("workspace.https.configure", input, admin)).status, 200);
  const saved = await get(); assert.equal(saved.body.version, 1); assert.equal(saved.body.credentialSet, true); assert.ok(!JSON.stringify(saved.body).includes(secret));
  assert.equal((await app.capability("workspace.https.configure", input, admin)).status, 409);
  const disabled = await app.capability("workspace.https.disable", { version: 1 }, admin);
  assert.equal(disabled.status, 200); assert.equal(disabled.body.configured, false); assert.equal(disabled.body.version, 2);

  // Local LAN CA status and one-click OS trust downloads (OPS-AT-02).
  const { fingerprint } = await initializeLanHttps(app.data, "192.168.55.10");
  const withLan = await get();
  assert.equal(withLan.status, 200);
  assert.deepEqual(withLan.body.lan, { ip: "192.168.55.10", fingerprint });
  for (const [format, marker] of [["mobileconfig", "com.apple.security.root"], ["command", "System.keychain"], ["ps1", "certutil.exe"], ["sh", "update-ca-certificates"]] as const) {
    const res = await app.capability("workspace.https.trust", { format }, admin);
    assert.equal(res.status, 200);
    assert.equal(res.body.fingerprint, fingerprint);
    assert.equal(res.body.ip, "192.168.55.10");
    assert.ok(res.body.content.includes(marker));
    assert.ok(!res.body.content.includes("PRIVATE KEY"));
  }
});
