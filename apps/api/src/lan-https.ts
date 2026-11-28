import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { startGateway } from "@open-workspace/server-core/cluster/gateway";
import { readLanAddress } from "@open-workspace/server-core/tls/lan";
import type { Config } from "@open-workspace/server-core/config";

export async function prepareLanListener(config: Config, configuredUrl?: string) {
  if (config.node || config.worker === "only" || !config.roles.includes("api") || !config.roles.includes("collab")) {
    throw new Error("Start the API and collaboration together on a single machine for LAN HTTPS.");
  }
  if (config.auth !== "accounts" || config.host !== "127.0.0.1") {
    throw new Error("LAN HTTPS requires WORKSPACE_AUTH=accounts and a loopback backend at HOST=127.0.0.1.");
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error("LAN HTTPS needs a fixed TCP port between 1 and 65535.");
  const dir = join(config.data, "lan-https");
  const ip = await readLanAddress(config.data);
  const pem = join(dir, "server.pem");
  const cert = new X509Certificate(await readFile(pem));
  if (!cert.checkIP(ip)) throw new Error("The enrolled server certificate does not match the LAN IP address.");
  const origin = new URL(`https://${ip}:${config.port}`).origin;
  if (configuredUrl && new URL(configuredUrl).href !== origin + "/") throw new Error("WORKSPACE_URL must match the enrolled LAN HTTPS address.");
  const backend = { node: "local", name: "local", address: `127.0.0.1:${config.port}` };
  return {
    origin,
    // Bind the public listener only after this process owns the loopback backend.
    async listen() {
      const gateway = await startGateway({ routes: async () => ({ api: [backend], collab: [backend] }), tls: { certificate: pem, key: pem } });
      try { await gateway.listen(config.port, ip); } catch (error) { await gateway.close(0); throw error; }
      return gateway;
    },
  };
}
