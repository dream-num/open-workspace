import { createHash, createHmac } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceDatabase } from "@open-workspace/database/open";
import type { Config } from "@open-workspace/server-core/config";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { sealedSecrets, secretKey } from "@open-workspace/server-core/config/secrets";
import { installed } from "./modules.ts";

/** A homeserver's identity and data survive renewal of its cluster certificate. */
export function chatInstance(data: string, organization: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(organization)) throw new Error("Select an existing organization with --organization ID.");
  const tag = createHash("sha256").update(organization).digest("hex").slice(0, 32);
  return { name: "local-chat-" + tag, directory: join(data, "services", "chat", "organizations", organization), serverName: "chat-" + tag + ".internal" };
}

export async function localChatOrganizations(data: string) {
  try {
    const entries = await readdir(join(data, "services", "chat", "organizations"), { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9_-]{1,128}$/.test(entry.name)).map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Only this organization's host operator installs the local settings. Admin may switch to a different provider. */
export async function localChatBinding(config: Config, database: WorkspaceDatabase, organization: string, port: number) {
  const instance = chatInstance(config.data, organization);
  const definitions = installed.find(module => module.manifest.id === "chat")?.manifest.configuration;
  if (!definitions || (config.modules && !config.modules.includes("chat"))) throw new Error("Install the Chat feature for this workspace first.");
  if (!await database.organization.organization(organization)) throw new Error("This deployment has no organization with that ID.");
  const urlKey = "chat.matrix.url";
  const secretName = "chat.matrix.jwtKey";
  // Only Chat's definitions are loaded for this host command. Other modules own the other deployment-file keys.
  const deploymentFile = Object.fromEntries(Object.entries(config.deploymentFile ?? {}).filter(([key]) => definitions.some(definition => definition.key === key)));
  const hostKey = secretKey(config.secretKey, join(config.data, "secret.key"));
  const configuration = createConfiguration({ definitions, deployment: loadDeployment(definitions, config.variables, deploymentFile),
    repository: database.config, secrets: sealedSecrets(database.config, hostKey) });
  const scope = { organization };
  const url = "http://127.0.0.1:" + port;
  const jwtKey = createHmac("sha256", hostKey).update("Open Workspace local Matrix JWT\0" + organization).digest("base64url");
  const read = async () => {
    const snapshot = await configuration.snapshot(scope);
    const [endpoint, secret, issuer, audience] = await Promise.all([snapshot.resolve(urlKey, scope), snapshot.resolve(secretName, scope),
      snapshot.resolve("chat.matrix.jwtIssuer", scope), snapshot.resolve("chat.matrix.jwtAudience", scope)]);
    return { endpoint, secret, issuer: String(issuer.value), audience: String(audience.value) };
  };
  const current = await read();
  const matches = async () => {
    const selected = await read();
    return selected.endpoint.source === "organization" && selected.endpoint.value === url && selected.secret.source === "organization" &&
      selected.issuer === current.issuer && selected.audience === current.audience && await configuration.secret(secretName, scope) === jwtKey;
  };
  return {
    ...instance, url, jwtKey, issuer: current.issuer, audience: current.audience, matches,
    async prepare() {
      await mkdir(instance.directory, { recursive: true, mode: 0o700 });
      if (await matches()) return async () => {};
      if (current.endpoint.value || current.secret.set) throw new Error("This organization already has a different Chat connection. Its settings were kept.");
      const [endpoint, key] = await Promise.all([configuration.stored(urlKey, "organization", scope), configuration.stored(secretName, "organization", scope)]);
      // CAS against the originally observed absence, including an administrator changing either setting meanwhile.
      if (endpoint.value || key.set) throw new Error("The organization's Chat connection changed. Retry after checking it in Admin.");
      return async (actor: string) => {
        await configuration.changeMany("organization", scope, [
          { key: urlKey, value: url, expectedVersion: endpoint.version, actor },
          { key: secretName, value: jwtKey, expectedVersion: key.version, actor },
        ]);
      };
    },
  };
}
