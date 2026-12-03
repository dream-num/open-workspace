import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig } from "../config.ts";
import { sealer } from "../config/sealer.ts";
import { certificate, newSerial } from "./certificate.ts";
import { publicHttps, publicOriginForStartup } from "./public.ts";

function testAuthority() {
  const issuer = { organization: "OWS test", common: "Local test issuer" };
  const ca = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const dates = { notBefore: new Date(Date.now() - 60_000), notAfter: new Date(Date.now() + 60 * 86_400_000) };
  const root = certificate({ ...dates, serial: newSerial(), subject: issuer, issuer, publicKey: ca.publicKey, issuerPublicKey: ca.publicKey, signer: ca.privateKey, authority: true });
  return { root, issue(name: string) {
    const leaf = generateKeyPairSync("ec", { namedCurve: "P-256" });
    return certificate({ ...dates, serial: newSerial(), subject: { organization: "OWS test", common: name }, issuer, publicKey: leaf.publicKey,
      issuerPublicKey: ca.publicKey, signer: ca.privateKey, authority: false, names: [name], serverOnly: true }) + root + leaf.privateKey.export({ type: "pkcs8", format: "pem" });
  } };
}
async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address === "object"); return address.port;
}
const close = (server: ReturnType<typeof createServer>) => new Promise<void>(resolve => server.close(() => resolve()));
async function waitForJob(manager: ReturnType<typeof publicHttps>) {
  for (let i = 0; manager.view().busy && i < 500; i++) await delay(10);
  assert.equal(manager.view().busy, "");
  return manager.view();
}
test("NIT-03: staging, atomic live renewal, failed renewal, persistent serving and disable", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-public-https-")), keys = sealer(randomBytes(32));
  t.after(() => rm(data, { recursive: true, force: true }));
  const dns = testAuthority(), domain = "work.example", backend = createServer((_req, res) => res.end("workspace"));
  const backendPort = await listen(backend); t.after(() => close(backend));
  const probe = createServer(); const port = await listen(probe); await close(probe);
  const config = readConfig({ WORKSPACE_AUTH: "accounts", WORKSPACE_DATA: data, PORT: String(backendPort) });
  const secret = randomBytes(32).toString("hex");
  let failure = false, issued = 0;
  const issuer: Parameters<typeof publicHttps>[2] = async (_dir, profile) => {
    assert.equal(profile.credential, secret); issued++;
    if (failure) throw new Error("challengeFailed");
    return dns.issue(profile.domain);
  };
  const connect = () => new Promise<string>((resolve, reject) => {
    const call = get({ host: "127.0.0.1", port, servername: domain, ca: dns.root, agent: false }, res => {
      let body = ""; res.setEncoding("utf8").on("data", data => { body += data; }); res.once("end", () => resolve(body));
    }); call.on("error", reject);
  });
  const manager = publicHttps(config, keys, issuer, [dns.root]); t.after(() => manager.close());
  await manager.start();
  const input = { domain, email: "operator@example.org", provider: "cloudflare" as const, account: "", port, credential: secret, version: 0 };
  const saved = await manager.save(input);
  assert.equal(saved.version, 1);
  assert.ok(!JSON.stringify(saved).includes(secret) && !(await readFile(join(data, "public-https", "profile"), "utf8")).includes(secret));
  await assert.rejects(manager.save(input), /changed/);
  await assert.rejects(manager.save({ ...input, domain: "changed.example", credential: undefined, version: 1 }), /credential/);
  manager.run(1, "staging"); assert.throws(() => manager.run(1, "production"), /in progress/);
  assert.equal((await waitForJob(manager)).report?.result, "ok"); assert.equal(manager.view().serving, undefined);
  await assert.rejects(connect());
  manager.run(1, "production"); const first = (await waitForJob(manager)).serving; assert.ok(first);
  assert.equal(await connect(), "workspace");
  manager.run(1, "production"); const renewed = (await waitForJob(manager)).serving; assert.ok(renewed);
  assert.notEqual(renewed.fingerprint, first.fingerprint);
  failure = true;
  manager.run(1, "production"); const failed = await waitForJob(manager);
  assert.equal(failed.report?.result, "challengeFailed"); assert.equal(failed.serving?.fingerprint, renewed.fingerprint);
  assert.equal(await connect(), "workspace"); await manager.close();
  const boot = await publicOriginForStartup(config, keys, [dns.root]);
  assert.equal(boot.url, "https://" + domain + ":" + port);
  assert.equal(boot.variables.WORKSPACE_URL, boot.url);
  assert.equal((await publicOriginForStartup({ ...config, url: "https://host-override.example" }, keys, [dns.root])).url, "https://host-override.example");
  const restarted = publicHttps(boot, keys, issuer, [dns.root]); t.after(() => restarted.close()); await restarted.start();
  assert.equal(restarted.view().serving?.fingerprint, renewed.fingerprint); assert.equal(await connect(), "workspace");
  failure = false; restarted.run(1, "production"); await waitForJob(restarted); await restarted.close();
  const secondBoot = await publicOriginForStartup(config, keys, [dns.root]);
  assert.equal(secondBoot.url, boot.url, "a renewal on the public origin retains the original host selection");
  const nearExpiry = publicHttps(secondBoot, keys, issuer, [dns.root], () => Date.now() + 40 * 86_400_000);
  t.after(() => nearExpiry.close()); await nearExpiry.start();
  const automatic = await waitForJob(nearExpiry);
  assert.equal(automatic.report?.result, "ok"); assert.notEqual(automatic.serving?.fingerprint, renewed.fingerprint);
  assert.equal(await connect(), "workspace");
  const disabled = await nearExpiry.disable(1); assert.equal(disabled.configured, false); assert.equal(disabled.serving, undefined);
  await assert.rejects(connect()); assert.equal(issued, 6);
});
