import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { win32 } from "node:path";

export async function nativeFirewallProbe(lans, run) {
  const lan = lans.find(a => /^(eth|en)\d+$/i.test(a.name)) ?? lans[0];
  const marker = "ows-native-proof-" + randomUUID();
  if (process.platform === "linux") {
    const ufw = (...args) => run("/usr/sbin/ufw", args);
    const inactive = (await ufw("status")).startsWith("Status: inactive");
    if (inactive) await ufw("--force", "enable");
    const iptables = (...args) => run("/usr/sbin/iptables", ["--wait", "2", ...args]);
    const sentinel = ["ufw-user-input", "-s", "192.0.2.1/32", "-p", "tcp", "--dport", "28001", "-m", "comment", "--comment", marker, "-j", "DROP"];
    const configuration = await readFile("/etc/ufw/user.rules");
    await iptables("-A", ...sentinel);
    return { backend: "ufw", lan, async ports(expected) {
      const rows = (await iptables("-S", "ufw-user-input")).split("\n").filter(row => row.includes("ows-lan-"));
      return rows.map(row => {
        assert.ok(row.includes("-i " + lan.name + " "));
        assert.ok(row.includes("-s " + lan.subnet + " "));
        assert.ok(row.includes("-d " + lan.ip + "/32 "));
        assert.ok(row.includes("--datestop ") && row.endsWith("-j ACCEPT"));
        const protocol = row.includes("-p udp ") ? "udp" : "tcp";
        assert.ok(row.includes("--dport " + (protocol === "tcp" ? expected : "24018:24020") + " "));
        return protocol;
      }).sort();
    }, async preserved() {
      await iptables("-C", ...sentinel);
      assert.deepEqual(await readFile("/etc/ufw/user.rules"), configuration);
    }, async close() {
      try { await iptables("-D", ...sentinel); } finally { if (inactive) await ufw("--force", "disable"); }
    } };
  }
  if (process.platform === "darwin") {
    const pfctl = (...args) => run("/sbin/pfctl", args);
    let token;
    if (!/^Status: Enabled\b/m.test(await pfctl("-s", "info"))) {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const enabled = await promisify(execFile)("/sbin/pfctl", ["-E"]);
      token = /Token\s*:\s*(\d+)/.exec(enabled.stdout + enabled.stderr)?.[1];
      assert.ok(token, "PF returned the disposable test's enable reference");
    }
    const original = await pfctl("-sr");
    assert.match(original, /anchor "com\.apple\/\*"/);
    // An adjacent anchor carries a harmless documentation-only source in this disposable machine.
    const sibling = "com.apple/" + marker;
    const apply = async args => {
      const { execFile } = await import("node:child_process");
      await new Promise((resolve, reject) => {
        const child = execFile("/sbin/pfctl", args, error => error ? reject(error) : resolve());
        child.stdin.end("block in inet proto tcp from 192.0.2.1 to " + lan.ip + " port 28001\n");
      });
    };
    await apply(["-a", sibling, "-f", "-"]);
    const siblingRules = await pfctl("-a", sibling, "-sr");
    assert.ok(siblingRules);
    return { backend: "pf", hook: "system", lan, async ports(expected) {
      const names = (await pfctl("-a", "com.apple", "-s", "Anchors")).split("\n").map(n => n.trim().split("/").at(-1)).filter(n => n.startsWith("ows-lan-"));
      const protocols = [];
      for (const n of names) {
        const anchor = "com.apple/" + n;
        const lines = (await pfctl("-a", anchor, "-sr")).split("\n").filter(Boolean);
        if (!lines.length) continue;
        const source = await pfctl("-a", anchor, "-t", "ows_lan", "-T", "show");
        if (!source) continue;
        assert.equal(source, lan.subnet);
        for (const row of lines) {
          assert.ok(row.includes(" on " + lan.name + " ") && row.includes("from <ows_lan> to " + lan.ip + " "));
          const proto = row.includes("proto udp ") ? "udp" : "tcp";
          assert.match(row, proto === "tcp" ? RegExp("port (?:= )?" + expected + "\\b") : /port (?:= )?24018(?::| >< )24020\b/);
          protocols.push(proto);
        }
      }
      return protocols.sort();
    }, async preserved() {
      assert.equal(await pfctl("-sr"), original);
      assert.equal(await pfctl("-a", sibling, "-sr"), siblingRules);
    }, async close() {
      try { await pfctl("-a", sibling, "-F", "rules"); } finally { if (token) await pfctl("-X", token); }
    } };
  }
  assert.equal(process.platform, "win32");
  const powershell = win32.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const ps = (command, extra = {}) => run(powershell, ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + command], { env: { ...process.env, OWS_PROOF_IP: lan.ip, OWS_PROOF_MARKER: marker, ...extra } });
  const profile = "$p=Get-NetConnectionProfile -InterfaceIndex (Get-NetIPAddress -AddressFamily IPv4 -IPAddress $env:OWS_PROOF_IP).InterfaceIndex; ";
  const category = await ps(profile + "$p.NetworkCategory.ToString()");
  if (category === "Public") await ps(profile + "$p | Set-NetConnectionProfile -NetworkCategory Private");
  const activeProfile = category === "DomainAuthenticated" ? "Domain" : "Private";
  const profileEnv = { OWS_PROOF_PROFILE: activeProfile };
  const policy = await ps("(Get-NetFirewallProfile -PolicyStore PersistentStore -Name $env:OWS_PROOF_PROFILE).Enabled.ToString()", profileEnv);
  const enable = await ps("(Get-NetFirewallProfile -PolicyStore ActiveStore -Name $env:OWS_PROOF_PROFILE).Enabled.ToString()", profileEnv) !== "True";
  if (enable) await ps("Set-NetFirewallProfile -PolicyStore PersistentStore -Name $env:OWS_PROOF_PROFILE -Enabled True", profileEnv);
  const sentinel = "New-NetFirewallRule -Name $env:OWS_PROOF_MARKER -DisplayName $env:OWS_PROOF_MARKER -Direction Inbound -Action Block -Protocol TCP -LocalPort 28001 -RemoteAddress 192.0.2.1 -Enabled True | Out-Null";
  await ps(sentinel);
  return { backend: "windows", lan, async ports(expected) {
    const snapshot = [
      "$rows = @(Get-NetFirewallRule -Name 'OpenWorkspace-LAN-*' -PolicyStore ActiveStore -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' } | ForEach-Object {",
      "$addr = $_ | Get-NetFirewallAddressFilter; $port = $_ | Get-NetFirewallPortFilter; $nic = $_ | Get-NetFirewallInterfaceFilter;",
      "[pscustomobject]@{local=@($addr.LocalAddress); remote=@($addr.RemoteAddress); port=@($port.LocalPort); protocol=$port.Protocol; iface=@($nic.InterfaceAlias); profile=$_.Profile.ToString(); action=$_.Action.ToString(); direction=$_.Direction.ToString()}});",
      "ConvertTo-Json -InputObject $rows -Compress",
    ].join(" ");
    const rows = JSON.parse(await ps(snapshot).catch(error => {
      // An expiring lease can disappear between enumerating a rule and reading its filters.
      // Read the complete snapshot again so a missing filter never counts as an absent rule.
      if (!/MI RESULT 6,Get-NetFirewall(?:Address|Port|Interface)Filter\b/.test(error.stderr)) throw error;
      return ps(snapshot);
    }));
    return rows.map(row => {
      assert.equal(row.action, "Allow"); assert.equal(row.direction, "Inbound");
      assert.deepEqual(row.iface, [lan.name]); assert.deepEqual(row.local, [lan.ip]);
      const [base, prefix] = lan.subnet.split("/");
      const dotted = [0, 8, 16, 24].map(offset => 256 - 2 ** (8 - Math.max(0, Math.min(8, Number(prefix) - offset)))).join(".");
      // NetSecurity's address filter serializes a native subnet using its dotted IPv4 mask.
      assert.equal(row.remote.length, 1);
      assert.ok([lan.subnet, base + "/" + dotted].includes(row.remote[0]), "The exact enrolled source subnet must be retained");
      assert.deepEqual(row.profile.split(/,\s*/).sort(), ["Domain", "Private"]);
      const protocol = row.protocol.toLowerCase();
      assert.deepEqual(row.port, [protocol === "tcp" ? expected : "24018-24020"]);
      return protocol;
    }).sort();
  }, async preserved() {
    assert.equal(await ps("(Get-NetFirewallRule -Name $env:OWS_PROOF_MARKER -PolicyStore ActiveStore).Action.ToString()"), "Block");
  }, async close() {
    try { await ps("Remove-NetFirewallRule -Name $env:OWS_PROOF_MARKER"); }
    finally {
      try { if (enable) await ps("Set-NetFirewallProfile -PolicyStore PersistentStore -Name $env:OWS_PROOF_PROFILE -Enabled $env:OWS_PROOF_SETTING", { ...profileEnv, OWS_PROOF_SETTING: policy }); }
      finally { if (category === "Public") await ps(profile + "$p | Set-NetConnectionProfile -NetworkCategory Public"); }
    }
  } };
}
