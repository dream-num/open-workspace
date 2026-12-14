import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

// Only a fixed local CONNECT listener is eligible for automatic discovery.
// Never evaluate PAC, accept a network-supplied host or load keychain credentials.
export function localHttpsProxy(settings: string) {
  const fields = new Map<string, string>();
  for (const line of settings.split("\n")) {
    const pair = /^  (\w+) : (.*)$/.exec(line);
    if (pair) fields.set(pair[1], pair[2].trim());
  }
  if (fields.get("ProxyAutoConfigEnable") === "1" || fields.get("ProxyAutoDiscoveryEnable") === "1") return;
  if (fields.get("HTTPSEnable") !== "1") return;
  const host = fields.get("HTTPSProxy");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return;
  const port = fields.get("HTTPSPort");
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return;
  return "http://" + (host === "::1" ? "[::1]" : "127.0.0.1") + ":" + port;
}

async function readProxy() {
  try {
    const { stdout } = await run("/usr/sbin/scutil", ["--proxy"], { env: {}, timeout: 1000 });
    return localHttpsProxy(stdout);
  } catch {
    return undefined;
  }
}

export const macProxy = process.platform === "darwin" ? readProxy : undefined;
