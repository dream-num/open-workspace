import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nativeCommand, nativeLeases } from "./firewall-leases.mjs";

const pfctl = "/sbin/pfctl", launchctl = "/bin/launchctl";
const cleanup = 'delay=$(( $3 - $(/bin/date +%s) )); if [ "$delay" -gt 0 ]; then /bin/sleep "$delay"; fi; /sbin/pfctl -a "$1" -F rules && /sbin/pfctl -a "$1" -F Tables && /bin/launchctl bootout "system/$2"';
const job = id => "org.open-workspace.firewall." + id;

async function reserveExpiry(anchor, label, expires, run, staging) {
  // A privileged shell can still be in a GUI bootstrap domain. Only system launchd should revoke packet filters.
  const directory = await mkdtemp(join(staging, "ows-lan-expiry-"));
  try {
    const path = join(directory, "expiry.plist");
    const args = ["/bin/sh", "-c", cleanup, "ows-expire", anchor, label, String(Math.ceil(expires / 1000))];
    const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    await writeFile(path, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
      '<key>Label</key><string>' + xml(label) + '</string><key>UserName</key><string>root</string>' +
      '<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>' +
      '<key>ProgramArguments</key><array>' + args.map(arg => '<string>' + xml(arg) + '</string>').join("") +
      '</array></dict></plist>', { mode: 0o600 });
    return await run(launchctl, ["bootstrap", "system", path]);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export function pfLeases({ run = nativeCommand, now = Date.now, unique, hook = "open-workspace", staging = "/private/tmp" } = {}) {
  const parent = hook === "system" ? "com.apple" : "open-workspace";
  const leaf = id => parent + "/ows-lan-" + id;
  async function add(id, endpoints, expires) {
    const info = await run(pfctl, ["-s", "info"]);
    if (info.status !== 0 || !/^Status: Enabled\b/m.test(info.stdout)) throw new Error("PF must already be active.");
    const rules = await run(pfctl, ["-sr"]);
    if (rules.status !== 0 || !rules.stdout.split("\n").some(line => ['anchor "' + parent + '/*" all', 'anchor "' + parent + '/*" inet all'].includes(line.trim()))) {
      throw new Error("The selected wildcard filtering anchor is missing from the active PF ruleset.");
    }
    const anchor = leaf(id), label = job(id);
    const before = await run(pfctl, ["-a", anchor, "-sr"]);
    if (before.status !== 0 || before.stdout) throw new Error("The private PF anchor is unavailable.");
    const lines = endpoints.map(e => {
      if (!/^[a-zA-Z0-9][\w.-]{0,14}$/.test(e.name)) throw new Error("Invalid PF interface name.");
      const port = e.ports.replace("-", ":");
      if (e.subnet !== endpoints[0].subnet) throw new Error("A PF lease must use one enrolled subnet.");
      return "pass in on " + e.name + " inet proto " + e.protocol + " from <ows_lan> to " + e.ip + " port " + port + " no state";
    });
    // A late publication can only fill a table. It can never recreate rules that launchd has already removed.
    const load = await run(pfctl, ["-a", anchor, "-f", "-"], { input: ["table <ows_lan> { }", ...lines, ""].join("\n") });
    if (load.status !== 0) throw new Error("PF refused the inactive private listener rules.");
    try {
      const expiry = await reserveExpiry(anchor, label, expires, run, staging);
      if (expiry.status !== 0 || expires <= now()) throw new Error("Could not reserve PF lease expiration.");
      const publish = await run(pfctl, ["-a", anchor, "-t", "ows_lan", "-T", "add", endpoints[0].subnet]);
      if (publish.status !== 0 || expires <= now()) throw new Error("The PF lease could not be activated in time.");
    } catch (error) { await remove(id); throw error; }
  }
  async function remove(id) {
    if ((await run(pfctl, ["-a", leaf(id), "-F", "rules"])).status !== 0) throw new Error("Could not release the private PF anchor.");
    if ((await run(pfctl, ["-a", leaf(id), "-F", "Tables"])).status !== 0) throw new Error("Could not release the private PF table.");
    // The cleanup job may have already completed at its deadline.
    await run(launchctl, ["bootout", "system/" + job(id)]);
  }
  return nativeLeases({ add, remove }, { now, unique });
}
