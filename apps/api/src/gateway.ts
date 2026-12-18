import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { routes } from "@open-workspace/core/api";
import { storeRoles } from "@open-workspace/core/cluster";
import type { NodeIdentity } from "@open-workspace/server-core/cluster/control";
import { callNode, startAgent } from "@open-workspace/server-core/cluster/control";
import { startGateway, type Gateway } from "@open-workspace/server-core/cluster/gateway";
import type { Routes } from "@open-workspace/server-core/cluster";
import type { Config } from "@open-workspace/server-core/config";
import { SettingError } from "@open-workspace/server-core/module";
import { createMetrics, gatewayMetrics, processMetrics, serveMetrics } from "./metrics.ts";

/*
 * A process that runs the `gateway` role (N5; docs/design/cluster.md, section 9): `ows start --roles gateway`
 * on a machine that joined for it. It has no database: it keeps its row in the roster through a control listener of the
 * machines that hold the stores, as the optional services do, reads the routes from the same listeners every few
 * seconds and at once when they tell it the roster changed, and sends people's requests on
 * (server-core/src/cluster/gateway.ts). Where WORKSPACE_METRICS says, it has a metrics listener of its own, as every
 * process has (N7): what it sent where and how it was answered.
 */

const writes = new Set(["chat.message.send", "chat.read.mark", "chat.unread.mark"].map(routes.capability));

/** A routing hint only. The selected API still validates and authorizes the original bytes. */
export function conversationAffinity(request: Pick<IncomingMessage, "url" | "method" | "headers">, body: Buffer) {
  if (request.method !== "POST" || !writes.has((request.url ?? "").split("?", 1)[0])
    || request.headers["content-encoding"] || request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return;
  try {
    const id = JSON.parse(body.toString("utf8"))?.conversation;
    if (typeof id === "string" && id) return id;
  } catch { /* Forward malformed input unchanged to the usual error handler. */ }
}

/** The release, from the workspace's package as server.ts reads it, without loading the server. */
const release = () => (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;

/**
 * The routes, from the first control listener that answers: those the heartbeat names, and those of the machines that
 * hold the stores in the last roster read, so that a gateway follows machines that join and leave between heartbeats.
 */
export function rosterRoutes(identity: NodeIdentity, control: () => string[]) {
  let learned: string[] = [];
  return async (): Promise<Routes> => {
    let last: unknown;
    for (const address of new Set([...control(), ...learned])) {
      try {
        const answer = await callNode<{ routes?: Routes; nodes?: Record<string, { address: string }[]>; message?: string }>(identity, address, "/cluster/roster", undefined, { timeoutMs: 3_000 });
        if (answer.status === 200 && answer.body.routes) {
          learned = [...new Set(storeRoles.flatMap((role) => answer.body.nodes?.[role]?.map((node) => node.address) ?? []))];
          return answer.body.routes;
        }
        last = new Error(answer.body.message ?? `The control listener at ${address} answered ${answer.status}.`);
      } catch (error) {
        last = error;
      }
    }
    throw last ?? new Error("This machine knows no control listener of its cluster.");
  };
}

export async function startGatewayProcess(config: Config, log: { error(error: unknown): void; warn(message: string): void } = console): Promise<{ gateway: Gateway; port: number; metricsPort?: number; close(): Promise<void> }> {
  const node = config.node;
  if (!node || !node.roles.includes("gateway")) {
    throw new SettingError("The gateway sends requests where its cluster's roster says: join this machine with a token for the gateway role first (ows join <address> --token owj_… --roles gateway).");
  }
  if (!node.control.length) throw new SettingError("This machine's node file names no control listener of its cluster to read the roster from. Join it again.");
  const at = node.address.lastIndexOf(":");
  let gateway: Gateway | undefined;
  // The agent follows the roster's changes through the control listeners, which hear them on the bus (N3).
  const changes = new Set<() => void>();
  const agent = await startAgent({
    identity: node, listen: { host: node.address.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(node.address.slice(at + 1)) }, handlers: {},
    removed() {
      log.warn("This machine was removed from the cluster: the gateway stopped.");
      void gateway?.close(0);
    },
    changed() { for (const changed of changes) changed(); },
  });
  const metrics = createMetrics();
  const measured = gatewayMetrics(metrics, { version: release(), node: node.node }, () => gateway!.stats());
  const processGauges = processMetrics(metrics);
  let scraped: Awaited<ReturnType<typeof serveMetrics>> | undefined;
  try {
    gateway = await startGateway({
      liveDedicated: config.liveDedicated,
      apiAffinity: config.chatWriters ? conversationAffinity : undefined, affinityLimit: config.chatWriters, affinityNode: config.chatWriterNode,
      routes: rosterRoutes(node, () => agent.control()), tls: config.gatewayTls, onError: (error) => log.error(error), onAnswered: measured.answered,
      watch(changed) {
        changes.add(changed);
        return () => { changes.delete(changed); };
      },
    });
    scraped = config.metrics ? await serveMetrics(config.metrics, metrics).catch((error: unknown) => {
      throw new SettingError(`The metrics listener could not start at ${config.metrics!.host}:${config.metrics!.port} (WORKSPACE_METRICS): ${error instanceof Error ? error.message : String(error)}`);
    }) : undefined;
    const port = await gateway.listen(config.port, config.host);
    return {
      gateway, port, ...(scraped ? { metricsPort: scraped.port } : {}),
      async close() {
        await gateway!.close(config.drainMs);
        await scraped?.close();
        processGauges.stop();
        await agent.close();
      },
    };
  } catch (error) {
    await gateway?.close(0).catch(() => {});
    await scraped?.close();
    processGauges.stop();
    await agent.close();
    throw error;
  }
}
