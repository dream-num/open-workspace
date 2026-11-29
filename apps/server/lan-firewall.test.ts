import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { firewalldLeases, lanInterface, listenerRules } from "./bin/lan-firewall.mjs";
import { pfLeases } from "./bin/firewall-pf.mjs";
import { selectFirewall } from "./bin/firewall-host.mjs";
import { nativeCommand, nativeLeases } from "./bin/firewall-leases.mjs";
import { localServiceSecret } from "./bin/local-service.mjs";

const ip = "192.168.64.23";
const address = { address: ip, cidr: ip + "/24", netmask: "255.255.255.0", internal: false };
const lan = { ip, name: "eth0", subnet: "192.168.64.0/24" };

test("LAN enrollment must identify exactly one private interface and its own subnet", () => {
  assert.deepEqual(lanInterface(ip, { eth0: [address] }), lan);
  assert.equal(lanInterface(ip, { eth0: [address], eth1: [address] }), undefined);
  assert.equal(lanInterface(ip, { eth0: [{ ...address, cidr: ip + "/8", netmask: "255.0.0.0" }] }), undefined);
  assert.equal(lanInterface(ip, { eth0: [{ ...address, internal: true }] }), undefined);
  assert.equal(lanInterface("203.0.113.2", { eth0: [address] }), undefined);
  assert.equal(lanInterface("127.0.0.1", { eth0: [address] }), undefined);
});

test("only the site's verified HTTPS port and its enrolled, reachable media UDP binding qualify", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-firewall-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  await mkdir(join(data, "lan-https"));
  await writeFile(join(data, "lan-https", "root.pem"), "fixture");
  const file = { privateKey: "local fixture", roles: ["media"], node: "local-media", address: "127.0.0.1:3030" };
  const network = { listenIp: "0.0.0.0", addresses: [ip], protocols: ["tcp", "udp"], ports: { first: 44000, last: 44003 } };
  const node = { nodeId: file.node, network };
  const selection = { data, port: 18443, readAddress: async () => ip, readNode: () => file,
    interfaces: { eth0: [address] }, ready: async () => true,
    describe: async (url: string, secret: string) => {
      assert.equal(url, "http://127.0.0.1:3030");
      assert.equal(secret, localServiceSecret(file, "media"));
      return node;
    } };
  const https = { ...lan, ports: "18443", protocol: "tcp" }, media = { ...lan, ports: "44000-44003", protocol: "udp" };
  assert.deepEqual(await listenerRules(selection), [https, media]);
  assert.deepEqual(await listenerRules({ ...selection, ready: async () => false }), [media]);
  assert.deepEqual(await listenerRules({ ...selection, readNode: () => undefined }), [https]);
  assert.deepEqual(await listenerRules({ ...selection, readNode: () => ({ ...file, address: "192.168.64.24:3030" }) }), [https]);
  assert.deepEqual(await listenerRules({ ...selection, describe: async () => ({ ...node, nodeId: "another" }) }), [https]);
  for (const change of [{ listenIp: undefined }, { listenIp: "127.0.0.1" }, { protocols: ["tcp"] }, { addresses: ["192.168.64.24"] }, { ports: { first: 22, last: 23 } }]) {
    assert.deepEqual(await listenerRules({ ...selection, describe: async () => ({ ...node, network: { ...network, ...change } }) }), [https]);
  }
});

test("firewalld renews only the acquired runtime rules, and preserves pre-existing and concurrently added rules", async () => {
  const tcp = { ...lan, ports: "18443", protocol: "tcp" };
  const udp = { ...lan, ports: "24018-24020", protocol: "udp" };
  let now = 0, priority = 17999, members = "eth0", fallback = "public", sources = "";
  const rules = new Set<string>(), removed: string[] = [];
  const permanent = 'rule priority="18000" family="ipv4" source address="192.168.64.0/24" destination address="' + ip + '" port port="18443" protocol="tcp" accept';
  rules.add(permanent);
  const concurrent = permanent.replace("18000", "18001");
  const leases = firewalldLeases({ now: () => now, priority: () => ++priority, async run(args: string[]) {
    const ok = { status: 0, stdout: "", stderr: "" };
    if (args[0] === "--get-zone-of-interface=eth0") return { ...ok, stdout: "internal" };
    if (args[0] === "--get-default-zone") return { ...ok, stdout: fallback };
    assert.equal(args[0], "--zone=internal");
    if (args[1] === "--list-interfaces") return { ...ok, stdout: members };
    if (args[1] === "--list-sources") return { ...ok, stdout: sources };
    const [action, ...rest] = args[1].split("=");
    const text = rest.join("=");
    if (action === "--query-rich-rule") return { ...ok, status: rules.has(text) ? 0 : 1 };
    if (action === "--add-rich-rule") {
      assert.equal(args[2], "--timeout=60s");
      assert.equal(rules.has(text), false);
      rules.add(text);
      return text === concurrent ? { ...ok, stderr: "Warning: ALREADY_ENABLED" } : ok;
    }
    assert.equal(action, "--remove-rich-rule");
    assert.ok(rules.delete(text));
    removed.push(text);
    return ok;
  } });
  await leases.sync([tcp, udp]);
  assert.equal(rules.size, 4);
  await leases.sync([tcp, udp]);
  assert.equal(rules.size, 4);
  now = 40_000;
  await leases.sync([tcp]);
  assert.equal(rules.size, 3);
  assert.equal(removed.length, 2);
  await leases.clear();
  assert.deepEqual([...rules], [permanent, concurrent]);
  members = "eth0 eth1";
  await assert.rejects(leases.sync([tcp]), /exclusive/);
  members = "eth0";
  fallback = "internal";
  await assert.rejects(leases.sync([tcp]), /exclusive/);
  fallback = "public";
  sources = "192.168.32.0/24";
  await assert.rejects(leases.sync([tcp]), /exclusive/);
  assert.deepEqual([...rules], [permanent, concurrent]);
});

test("a PF lease whose expiration won cannot readmit the LAN during a delayed publication", async () => {
  const tcp = { ...lan, protocol: "tcp", ports: "18443" };
  let now = 1000, rules = false, captured = false, admitted = false;
  const leases = pfLeases({ staging: tmpdir(), now: () => now, unique: () => "private-lease", async run(path: string, args: string[], options?: { input: string }) {
    const ok = { status: 0, stdout: "", stderr: "" };
    if (args[0] === "-s") return { ...ok, stdout: "Status: Enabled" };
    if (args[0] === "-sr") return { ...ok, stdout: 'anchor "open-workspace/*" all' };
    if (args.includes("-sr")) return ok;
    if (args.includes("-f")) {
      assert.match(options!.input, /table <ows_lan> \{ \}/);
      assert.match(options!.input, /from <ows_lan>/);
      assert.ok(!options!.input.includes(lan.subnet));
      rules = true;
    } else if (path.endsWith("launchctl") && args[0] === "bootstrap") {
      assert.ok(rules);
      assert.equal(args[1], "system");
      const job = await readFile(args[2], "utf8");
      assert.match(job, /-F rules/);
      assert.match(job, /<key>UserName<\/key><string>root<\/string>/);
      captured = true;
    } else if (args.includes("add")) {
      assert.ok(captured);
      // The OS task fires while the publisher is suspended at the table operation.
      now += 61_000;
      rules = false;
      admitted = rules;
    } else if (args.includes("rules")) rules = false;
    return ok;
  } });
  await assert.rejects(leases.sync([tcp]), /in time/);
  assert.ok(captured);
  assert.equal(admitted, false);
  assert.equal(rules, false);
});

test("changed ports release the old lease before admitting their replacement", async () => {
  const log: string[] = [];
  let n = 0, now = 0;
  const leases = nativeLeases({
    async add(id: string) { log.push("add " + id); }, async remove(id: string) { log.push("remove " + id); },
  }, { unique: () => String(++n), now: () => now });
  const tcp = { ...lan, protocol: "tcp", ports: "18443" };
  const udp = { ...lan, protocol: "udp", ports: "12443" };
  await leases.sync([tcp, udp]);
  await leases.sync([tcp, udp]);
  now += 40_000;
  await leases.sync([tcp, udp]);
  await leases.sync([tcp]);
  await leases.clear();
  assert.deepEqual(log, ["add 1", "add 2", "remove 1", "remove 2", "add 3", "remove 3"]);
});

test("Windows withdrawal reconciles a timed-out process once using the same owned lease", async () => {
  const calls: { op: string; id: string }[] = [];
  let mode = "recover";
  const leases = await selectFirewall("windows", { platform: "win32", systemRoot: "C:\\Windows", async run(_path: string, _args: string[], options: {input: string}) {
    const request = JSON.parse(options.input);
    calls.push(request);
    const removals = calls.filter(call => call.op === "remove").length;
    if (mode === "timeout" || (request.op === "remove" && removals === 1)) return { status: "SIGTERM", timedOut: true };
    if (mode === "denied") return { status: 5 };
    return { status: 0 };
  } });
  const tcp = { ...lan, protocol: "tcp", ports: "18443" };
  await leases.sync([tcp]);
  await leases.clear();
  assert.deepEqual(calls.map(call => [call.op, call.id]), [["add", calls[0].id], ["remove", calls[0].id], ["remove", calls[0].id]]);
  await leases.sync([tcp]);
  mode = "timeout";
  await assert.rejects(leases.clear(), /remove failed \(native command timed out\)/);
  assert.equal(calls.length, 6);
  mode = "denied";
  await assert.rejects(leases.clear(), /remove failed \(native status 5\)/);
  assert.equal(calls.length, 7);
  mode = "recover";
  await leases.clear();
  mode = "denied";
  await assert.rejects(leases.sync([tcp]), /add failed \(native status 5\)/);
  assert.equal(calls.length, 9);
  mode = "timeout";
  await assert.rejects(leases.sync([tcp]), /add failed \(native command timed out\)/);
  assert.equal(calls.length, 10);
});

test("the native command distinguishes its own timeout from an ordinary nonzero exit", async () => {
  const expired = await nativeCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 50 });
  assert.ok(expired.timedOut);
  assert.notEqual(expired.status, 0);
  const refused = await nativeCommand(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(refused.status, 3);
  assert.equal(refused.timedOut, false);
});
