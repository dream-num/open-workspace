import { randomInt } from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { get } from "node:https";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { localServiceSecret } from "./local-service.mjs";

const exec = promisify(execFile);
const lifetime = 60;
const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535;

export function lanInterface(ip, interfaces = networkInterfaces()) {
  if (isIP(ip) !== 4) return;
  const octets = ip.split(".").map(Number);
  const privatePrefix = octets[0] === 10 ? 8 : octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 ? 12
    : octets[0] === 192 && octets[1] === 168 ? 16 : undefined;
  if (!privatePrefix) return;
  const found = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.internal || address.address !== ip || !address.cidr || isIP(address.netmask) !== 4) continue;
      const prefix = Number(address.cidr.split("/")[1]);
      if (!Number.isInteger(prefix) || prefix < privatePrefix || prefix > 32) continue;
      const mask = address.netmask.split(".").map(Number);
      found.push({ name, ip, subnet: octets.map((part, i) => part & mask[i]).join(".") + "/" + prefix });
    }
  }
  if (found.length === 1) return found[0];
}

function httpsReady(ip, port, ca) {
  return new Promise(resolve => {
    const request = get({ host: ip, port, path: "/workspace-api/health/ready", ca, agent: false,
      rejectUnauthorized: true, signal: AbortSignal.timeout(2_000) }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; if (text.length > 4096) request.destroy(); });
      response.on("error", () => resolve(false));
      response.on("end", () => {
        try { resolve(response.statusCode === 200 && JSON.parse(text).ready === true); }
        catch { resolve(false); }
      });
    });
    request.on("error", () => resolve(false));
  });
}

export async function listenerRules({ data, port, readAddress, readNode, describe, interfaces, ready = httpsReady }) {
  if (!validPort(port)) throw new Error("Supply the installed HTTPS listener's TCP port.");
  const lan = lanInterface(await readAddress(data), interfaces);
  if (!lan) return [];
  const rules = [];
  const ca = await readFile(join(data, "lan-https", "root.pem"));
  if (await ready(lan.ip, port, ca)) rules.push({ ...lan, protocol: "tcp", ports: String(port) });
  try {
    const file = readNode(join(data, "services", "media"));
    if (!file || file.roles?.length !== 1 || file.roles[0] !== "media" || !/^127\.0\.0\.1:[0-9]{1,5}$/.test(file.address)) return rules;
    const control = Number(file.address.split(":")[1]);
    if (!validPort(control)) return rules;
    const node = await describe("http://" + file.address, localServiceSecret(file, "media"));
    const network = node.network;
    if (node.nodeId !== file.node || !network || !["0.0.0.0", lan.ip].includes(network.listenIp)) return rules;
    if (!network.protocols.includes("udp") || !Array.isArray(network.addresses)) return rules;
    if (network.addresses.length && !network.addresses.includes(lan.ip)) return rules;
    const { first, last } = network.ports;
    if (!validPort(first) || first < 1024 || !validPort(last) || last < first) return rules;
    rules.push({ ...lan, protocol: "udp", ports: first === last ? String(first) : first + "-" + last });
  } catch { /* A removed, stopped or unverified local media service cannot admit traffic. */ }
  return rules;
}

async function firewall(args) {
  try {
    const result = await exec("/usr/bin/firewall-cmd", args, { timeout: 3000, maxBuffer: 16_384, env: { PATH: "/usr/sbin:/usr/bin", LC_ALL: "C" } });
    return { status: 0, stdout: result.stdout.trim(), stderr: result.stderr };
  } catch (error) {
    return { status: error.code, stdout: error.stdout?.trim() ?? "", stderr: error.stderr ?? "" };
  }
}

/** Renew by adding a replacement lease first. Only a rule this process actually added may be removed. */
export function firewalldLeases({ run = firewall, now = Date.now, priority = () => randomInt(16000, 32000) } = {}) {
  const held = new Map();
  async function command(args, absent = false) {
    const result = await run(args);
    if (result.status === 0 || (absent && result.status === 1)) return result;
    throw new Error("firewalld refused the scoped runtime operation.");
  }
  async function remove(rule) {
    const args = ["--zone=" + rule.zone];
    if (now() < rule.until && (await command([...args, "--query-rich-rule=" + rule.text], true)).status === 0) {
      await command([...args, "--remove-rich-rule=" + rule.text]);
    }
    held.delete(rule.text);
  }
  async function zoneOf(name) {
    const active = await run(["--get-zone-of-interface=" + name]);
    if (active.stdout === "no zone") throw new Error("The enrolled LAN needs an explicitly assigned firewalld zone.");
    if (active.status !== 0 || !/^[\w-]+$/.test(active.stdout)) throw new Error("Cannot identify the active firewalld zone.");
    const zone = active.stdout;
    const fallback = await command(["--get-default-zone"]);
    const interfaces = await command(["--zone=" + zone, "--list-interfaces"]);
    const sources = await command(["--zone=" + zone, "--list-sources"]);
    // Rich rules match a zone, not a NIC. Implicit interfaces and source-based zones may admit other ingress.
    if (fallback.stdout === zone || interfaces.stdout !== name || sources.stdout !== "") {
      throw new Error("The enrolled LAN needs an exclusive non-default firewalld zone without source bindings.");
    }
    return zone;
  }
  async function sync(endpoints) {
    const wanted = new Map(), zones = new Map();
    for (const endpoint of endpoints) {
      if (!zones.has(endpoint.name)) zones.set(endpoint.name, await zoneOf(endpoint.name));
      const zone = zones.get(endpoint.name);
      const selection = 'source address="' + endpoint.subnet + '" destination address="' + endpoint.ip +
        '" port port="' + endpoint.ports + '" protocol="' + endpoint.protocol + '" accept';
      wanted.set(zone + " " + selection, { zone, selection });
    }
    for (const old of [...held.values()]) if (!wanted.has(old.key)) await remove(old);
    for (const [key, { zone, selection }] of wanted) {
      const previous = [...held.values()].filter(entry => entry.key === key);
      let healthy = false;
      for (const entry of previous) {
        if (entry.until > now() + 25_000 &&
          (await command(["--zone=" + zone, "--query-rich-rule=" + entry.text], true)).status === 0) healthy = true;
      }
      if (healthy) continue;
      const prefix = "--zone=" + zone;
      let added = false;
      for (let i = 0; i < 8; i++) {
        const text = 'rule priority="' + priority() + '" family="ipv4" ' + selection;
        if ((await command([prefix, "--query-rich-rule=" + text], true)).status === 0) continue;
        const result = await command([prefix, "--add-rich-rule=" + text, "--timeout=" + lifetime + "s"]);
        if (result.stderr.includes("ALREADY_ENABLED")) continue;
        held.set(text, { key, text, zone, until: now() + lifetime * 1000 });
        added = true;
        break;
      }
      if (!added) throw new Error("Could not allocate a distinct temporary firewalld rule.");
      for (const old of previous) await remove(old);
    }
  }
  return { sync, clear: () => sync([]) };
}

export async function watchFirewall(getRules, signal, onFailure, leases = firewalldLeases()) {
  try {
    while (!signal.aborted) {
      try { await leases.sync(await getRules()); }
      catch (error) { await leases.clear().catch(() => {}); onFailure(error); }
      await wait(10_000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  } finally { await leases.clear(); }
}
