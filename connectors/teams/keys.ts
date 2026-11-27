import type { PlatformKeyStep, PlatformResponse } from "@open-workspace/core/chat-platform";
import { botFrameworkIssuer, botFrameworkKeysHost, botFrameworkMetadata, keysKeepFor } from "./hosts.ts";
import { id, parsed, record } from "./json.ts";

/** What `verify` is handed: the issuer and algorithm the metadata names, and each RSA key with the channels it endorses. */
export interface TeamsKeys {
  issuer: string;
  algorithms: string[];
  keys: { kid: string; n: string; e: string; endorsements: string[] }[];
}

const answered = ({ status, body }: PlatformResponse) => status === 200 && typeof body === "string" ? parsed(body) : undefined;

/** The metadata's own description of the keys document, or nothing when it is not the Bot Connector service's. */
function metadata(answer: PlatformResponse) {
  const value = answered(answer);
  if (!value || value.issuer !== botFrameworkIssuer || !id(value.jwks_uri)) return undefined;
  const algorithms = value.id_token_signing_alg_values_supported;
  if (!Array.isArray(algorithms) || !algorithms.includes("RS256")) return undefined;
  const keys = URL.parse(value.jwks_uri);
  // The document may name where the keys are, and only on the Bot Framework's own sign-in host.
  if (!keys || keys.protocol !== "https:" || keys.hostname !== botFrameworkKeysHost || keys.username || keys.password || keys.port) return undefined;
  return { issuer: value.issuer, keys: keys.href };
}

/**
 * Bot Framework's two documents, read in turn: the OpenID metadata at its fixed address, then the keys it names.
 * Each key keeps its `endorsements`, the channels it may sign for. Microsoft asks for the keys to be read again at
 * least once a day, so they are kept that long.
 */
export function teamsSigningKeys(answers: readonly PlatformResponse[]): PlatformKeyStep {
  if (answers.length === 0) return { read: botFrameworkMetadata };
  const described = metadata(answers[0]);
  if (!described) return { failed: "unknown" };
  if (answers.length === 1) return { read: described.keys };
  const document = answered(answers[1]);
  if (!document || !Array.isArray(document.keys) || answers.length > 2) return { failed: "unknown" };
  const keys: TeamsKeys["keys"] = [];
  for (const key of document.keys) {
    if (!record(key) || key.kty !== "RSA" || !id(key.kid) || !id(key.n) || !id(key.e)) continue;
    if (key.use !== undefined && key.use !== "sig") continue;
    const endorsements = Array.isArray(key.endorsements) ? key.endorsements.filter(id) : [];
    keys.push({ kid: key.kid, n: key.n, e: key.e, endorsements });
  }
  if (!keys.length) return { failed: "unknown" };
  const kept: TeamsKeys = { issuer: described.issuer, algorithms: ["RS256"], keys };
  return { keys: JSON.stringify(kept), keepFor: keysKeepFor };
}

export function readKeys(text: string | undefined): TeamsKeys | undefined {
  const value = typeof text === "string" ? parsed(text) : undefined;
  if (!value || value.issuer !== botFrameworkIssuer || !Array.isArray(value.algorithms) || !Array.isArray(value.keys)) return undefined;
  return value as unknown as TeamsKeys;
}
