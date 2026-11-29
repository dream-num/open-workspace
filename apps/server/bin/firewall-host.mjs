import { fileURLToPath } from "node:url";
import { win32 } from "node:path";
import { firewalldLeases } from "./lan-firewall.mjs";
import { activeUfw, ufwLeases } from "./firewall-ufw.mjs";
import { pfLeases } from "./firewall-pf.mjs";
import { nativeCommand, nativeLeases } from "./firewall-leases.mjs";

function windowsLeases(run, systemRoot) {
  const script = fileURLToPath(new URL("./firewall-windows.ps1", import.meta.url));
  const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  async function call(op, id, endpoints, expires) {
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", script];
    const options = { input: JSON.stringify({ op, id, endpoints, expires }), timeout: 50_000 };
    let result = await run(powershell, args, options);
    // A timed-out withdrawal can already have removed some objects. Reconcile the same lease once.
    if (op === "remove" && result.timedOut) result = await run(powershell, args, options);
    if (result.status !== 0) {
      const reason = result.timedOut ? "native command timed out" : "native status " + result.status;
      throw new Error(`Windows firewall lease ${op} failed (${reason}).`);
    }
  }
  return nativeLeases({ add: (id, endpoints, expires) => call("add", id, endpoints, expires), remove: id => call("remove", id) });
}

export async function selectFirewall(preferred = "auto", { platform = process.platform, run = nativeCommand, pfHook, systemRoot = process.env.SystemRoot } = {}) {
  if (pfHook !== undefined && (platform !== "darwin" || !["open-workspace", "system"].includes(pfHook))) throw new Error("--pf-hook applies only to macOS PF (open-workspace or system).");
  if (platform === "win32" && ["auto", "windows"].includes(preferred)) return windowsLeases(run, systemRoot);
  if (platform === "darwin" && ["auto", "pf"].includes(preferred)) return pfLeases({ run, hook: pfHook });
  if (platform === "linux" && ["auto", "firewalld", "ufw"].includes(preferred)) {
    if (preferred === "ufw") return ufwLeases({ run });
    if (preferred === "firewalld") return firewalldLeases({ run: args => run("/usr/bin/firewall-cmd", args) });
    const firewall = await run("/usr/bin/firewall-cmd", ["--state"]);
    const active = firewall.status === 0 && firewall.stdout === "running";
    const ufw = await activeUfw(run);
    if (active && ufw) throw new Error("Both Linux firewalls are active. Select --backend firewalld or --backend ufw.");
    if (active) return firewalldLeases({ run: args => run("/usr/bin/firewall-cmd", args) });
    if (ufw) return ufwLeases({ run });
    throw new Error("Start the host's configured firewalld or UFW before watching private listeners.");
  }
  throw new Error("Choose a firewall supported on this host: firewalld, ufw, pf, or windows.");
}
