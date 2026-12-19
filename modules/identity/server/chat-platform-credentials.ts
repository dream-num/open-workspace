import { createHash } from "node:crypto";
import type { ChatPlatformConnector, PlatformCredentials } from "@open-workspace/core/chat-platform";
import type { InstallationCredential } from "@open-workspace/core/chat-platform-installations";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { usesSocket, type StoredInstallation } from "./chat-platform-repository.ts";

type Declared = Pick<ChatPlatformConnector, "credentials" | "sendsWith">;

/** The values of what the connector declared, read at the moment they are used. A connector is handed these and
 * nothing else an installation holds. One that was not entered, or whose secret no longer opens, is absent. */
export async function readCredentials(secrets: SecretStore, connector: Declared, row: StoredInstallation): Promise<PlatformCredentials> {
  const values: Record<string, string> = {};
  for (const { id } of connector.credentials) {
    const kept = row.credentials[id];
    const value = !kept ? undefined : "ref" in kept ? await secrets.read(kept.ref) : kept.value;
    if (value) values[id] = value;
  }
  return values;
}

/** Whether everything the connector declared is there. */
export const complete = (connector: Declared, row: StoredInstallation) => connector.credentials.every(({ id }) => row.credentials[id] !== undefined);
/** Whether what requests are sent with is there. */
export const sendable = (connector: Declared, row: StoredInstallation) => connector.sendsWith.every(id => row.credentials[id] !== undefined);

/**
 * What requests are sent with, as it is kept. Every secret that is written gets a reference of its own, so this
 * changes exactly when one of those credentials is replaced, and it holds no secret: it may be queued and compared.
 */
export function sendingMark(connector: Declared, row: StoredInstallation): string {
  return JSON.stringify(connector.sendsWith.map(id => {
    const kept = row.credentials[id];
    return !kept ? null : "ref" in kept ? kept.ref : "=" + kept.value;
  }));
}

/** What a view says of the credentials: which are set, and the value of one that is no secret. */
export function shownCredentials(connector: Declared, row: StoredInstallation): InstallationCredential[] {
  return connector.credentials.map(({ id, secret }) => {
    const kept = row.credentials[id];
    return { id, secret, set: kept !== undefined, ...(kept && "value" in kept && !secret ? { value: kept.value } : {}) };
  });
}

/** Forgets one credential, and what the secret store held for it. */
export async function forgetCredential(secrets: SecretStore, row: StoredInstallation, id: string) {
  const kept = row.credentials[id];
  if (kept && "ref" in kept) await secrets.write("", kept.ref);
  delete row.credentials[id];
}

/** A connection is another one when what requests are sent with, or a value that is no secret, changes: a new token
 * opens a new session, and the servers the installation answers in are read as the connection opens. */
export function keptKey(row: StoredInstallation, connector: Pick<ChatPlatformConnector, "credentials" | "sendsWith">) {
  const connected = usesSocket(row) ? { credentials: connector.credentials, sendsWith: connector.credentials.map(field => field.id) } : connector;
  const open = connector.credentials.filter(field => !field.secret).map(field => {
    const kept = row.credentials[field.id];
    return kept && "value" in kept ? kept.value : null;
  });
  return row.id + "." + createHash("sha256").update(JSON.stringify([sendingMark(connected, row), open, ...(row.privateChannelMessages ? [true] : [])])).digest("base64url").slice(0, 16);
}
