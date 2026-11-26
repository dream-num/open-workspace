import { A2A_VERSION } from "@open-workspace/automation-contracts/agents";
import type { AgentCard } from "@open-workspace/automation-contracts/connectors";
import { WorkspaceError } from "@open-workspace/core/errors";
import { send, Unreachable, type OutsideTransport } from "./outside.ts";

/** Public discovery takes no credentials and may only reach the public internet, even on a test deployment. */
export const agentCardRules = { privateNetworks: false, loopback: false } as const;

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");
const invalid = () => new WorkspaceError("not_configured", "The service did not return a public A2A 1.0 agent card.");

/** Use the connector's existing name and description limits for all labels and descriptions. */
function text(value: unknown, limit: number): string {
  if (typeof value !== "string") throw invalid();
  return Array.from(value).slice(0, limit).join("");
}

function readCard(value: unknown, fetchedAt: number): AgentCard {
  if (!object(value) || !object(value.capabilities) || !Array.isArray(value.skills) ||
    !strings(value.defaultInputModes) || !strings(value.defaultOutputModes) || typeof value.version !== "string") throw invalid();
  const interfaces = value.supportedInterfaces;
  if (!Array.isArray(interfaces) || !interfaces.every((entry) => object(entry) && typeof entry.url === "string" &&
    typeof entry.protocolBinding === "string" && typeof entry.protocolVersion === "string") ||
    !interfaces.some((entry) => entry.protocolVersion === A2A_VERSION)) throw invalid();
  if (value.provider !== undefined && (!object(value.provider) || typeof value.provider.url !== "string")) throw invalid();
  if (typeof value.name !== "string" || !value.name.trim()) throw invalid();
  const iconUrl = typeof value.iconUrl === "string" && value.iconUrl.length <= 2048 ? URL.parse(value.iconUrl) : null;
  return {
    name: text(value.name, 80), description: text(value.description, 500), version: text(value.version, 80),
    ...(iconUrl?.protocol === "https:" && iconUrl.href.length <= 2048 ? { iconUrl: iconUrl.href } : {}),
    ...(value.provider ? { provider: text(value.provider.organization, 80) } : {}),
    skills: value.skills.map((skill: unknown) => {
      if (!object(skill) || typeof skill.id !== "string" || !skill.id || !strings(skill.tags)) throw invalid();
      return { id: text(skill.id, 80), name: text(skill.name, 80), description: text(skill.description, 500) };
    }),
    fetchedAt,
  };
}

export async function fetchAgentCard(address: string, now: () => number, transport: OutsideTransport = send): Promise<AgentCard> {
  const url = new URL("/.well-known/agent-card.json", address);
  const answer = await transport({
    method: "GET", url: url.href, headers: { accept: "application/json" }, rules: agentCardRules, timeoutMs: 30_000,
  }).catch((error: unknown) => {
    throw new WorkspaceError("not_configured", error instanceof Unreachable ? error.message : "The public agent card could not be reached.");
  });
  if (answer.status !== 200 || answer.truncated) throw invalid();
  let value: unknown;
  try { value = JSON.parse(answer.text); } catch { throw invalid(); }
  return readCard(value, now());
}
