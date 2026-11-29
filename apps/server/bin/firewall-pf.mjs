import { nativeCommand, nativeLeases } from "./firewall-leases.mjs";

const pfctl = "/sbin/pfctl", launchctl = "/bin/launchctl";
const cleanup = 'delay=$(( $3 - $(/bin/date +%s) )); if [ "$delay" -gt 0 ]; then /bin/sleep "$delay"; fi; /sbin/pfctl -a "$1" -F rules && /bin/launchctl remove "$2"';
const job = id => "org.open-workspace.firewall." + id;

export function pfLeases({ run = nativeCommand, now = Date.now, unique, hook = "open-workspace" } = {}) {
  const parent = hook === "system" ? "com.apple" : "open-workspace";
  const leaf = id => parent + "/open-workspace-lease-" + id;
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
    // launchd keeps the revoker alive independently of the operator's process. No user paths or code enter the job.
    const expiry = await run(launchctl, ["submit", "-l", label, "--", "/bin/sh", "-c", cleanup, "ows-expire", anchor, label, String(Math.ceil(expires / 1000))]);
    if (expiry.status !== 0) throw new Error("Could not reserve PF lease expiration.");
    const lines = endpoints.map(e => {
      if (!/^[a-zA-Z0-9][\w.-]{0,14}$/.test(e.name)) throw new Error("Invalid PF interface name.");
      const port = e.ports.replace("-", ":");
      return "pass in on " + e.name + " inet proto " + e.protocol + " from " + e.subnet + " to " + e.ip + " port " + port + " no state";
    });
    const load = await run(pfctl, ["-a", anchor, "-f", "-"], { input: lines.join("\n") + "\n" });
    if (load.status !== 0) throw new Error("PF refused the private listener rules.");
  }
  async function remove(id) {
    if ((await run(pfctl, ["-a", leaf(id), "-F", "rules"])).status !== 0) throw new Error("Could not release the private PF anchor.");
    // The cleanup job may have already completed at its deadline.
    await run(launchctl, ["remove", job(id)]);
  }
  return nativeLeases({ add, remove }, { now, unique });
}
