import { nativeCommand, nativeLeases } from "./firewall-leases.mjs";

const chain = "ufw-user-input", iptables = "/usr/sbin/iptables";
export const activeUfw = async (run = nativeCommand) =>
  (await run("/usr/sbin/ufw", ["status"])).stdout.split("\n")[0] === "Status: active";

export function ufwLeases({ run = nativeCommand, now = Date.now, unique } = {}) {
  function rule(id, endpoint, expires) {
    return ["-i", endpoint.name, "-s", endpoint.subnet, "-d", endpoint.ip, "-p", endpoint.protocol,
      "--dport", endpoint.ports.replace("-", ":"), "-m", "time", "--datestop", new Date(expires).toISOString().slice(0, 19),
      "-m", "comment", "--comment", "ows-lan-" + id, "-j", "ACCEPT"];
  }
  const timer = (id, endpoint) => "ows-lan-" + id + "-" + endpoint.protocol;
  const apply = (operation, args) => run(iptables, ["--wait", "2", operation, chain, ...args]);
  async function remove(id, endpoints, expires) {
    for (const endpoint of endpoints) {
      const args = rule(id, endpoint, expires);
      const query = await apply("-C", args);
      if (query.status !== 1 && (query.status !== 0 || (await apply("-D", args)).status !== 0)) throw new Error("Could not release the temporary UFW rule.");
      await run("/usr/bin/systemctl", ["stop", timer(id, endpoint) + ".timer"]);
    }
  }
  return nativeLeases({
    async add(id, endpoints, expires) {
      if (!await activeUfw(run)) throw new Error("UFW is inactive.");
      const claimed = [];
      try {
        for (const endpoint of endpoints) {
          if (!/^[\w.:-]{1,15}$/u.test(endpoint.name)) throw new Error("Invalid UFW interface name.");
          const args = rule(id, endpoint, expires);
          if ((await apply("-C", args)).status !== 1) throw new Error("The temporary UFW rule is unavailable.");
          // The kernel date bound stops admission immediately. The independent timer also removes inert entries after a crash.
          const booked = await run("/usr/bin/systemd-run", ["--quiet", "--collect", "--unit=" + timer(id, endpoint),
            "--on-active=60s", "--timer-property=AccuracySec=1s", "--", iptables, "--wait", "2", "-D", chain, ...args]);
          if (booked.status !== 0) throw new Error("Could not reserve native UFW lease expiry.");
          claimed.push(endpoint);
          if ((await apply("-A", args)).status !== 0) throw new Error("UFW refused the bounded runtime rule.");
        }
      } catch (error) { await remove(id, claimed, expires); throw error; }
    },
    remove,
  }, { now, unique });
}
