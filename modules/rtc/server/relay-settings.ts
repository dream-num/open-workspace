import { CALL_DEFAULTS } from "@open-workspace/core/call";
import { administrationLeftOut, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { iceUrlSafetyProblem, parseIceUrl } from "./turn.ts";

// All API and media signaling nodes read the same installation profile. Old deployments inherit their host settings.
export const relayInstallation = { installation: "rtc.relay" };
const keys = { urls: "rtc.turnUrls", secret: "rtc.turnSecret", lifetime: "rtc.turnCredentialSeconds" };
const version = { type: "integer", minimum: 0 } as const;
const versions: JsonSchema = { type: "object", additionalProperties: false, required: ["urls", "secret", "lifetime"],
  properties: { urls: version, secret: version, lifetime: version } };
const urls: JsonSchema = { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 512 } };
const lifetime: JsonSchema = { type: "integer", minimum: 60, maximum: 86400 };
const output: JsonSchema = { type: "object", required: ["urls", "lifetime", "secretSet", "managed", "versions"],
  properties: { urls: { type: "array", items: { type: "string" } }, lifetime, secretSet: { type: "boolean" }, managed: { type: "boolean" }, versions } };
const common = { module: "rtc", version: 1, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, openWorld: false, execution: "inline" } as const;

/** The URL and lifetime are immutable in the snapshot. A sealed key may rotate beneath its reference. */
export async function currentRelays(configuration: Pick<ConfigurationService, "snapshot" | "secret" | "stored">) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = await configuration.snapshot(relayInstallation);
    const [addresses, ttl, revision] = await Promise.all([snapshot.resolve(keys.urls, relayInstallation), snapshot.resolve(keys.lifetime, relayInstallation),
      snapshot.stored(keys.secret, "installation", relayInstallation)]);
    const urls = (addresses.value ?? []) as string[], lifetime = Number(ttl.value ?? CALL_DEFAULTS.turnCredentialSeconds);
    if (!urls.some(url => parseIceUrl(url)?.relay)) return { urls, lifetime, secret: undefined };
    const secret = await configuration.secret(keys.secret, relayInstallation);
    const current = await configuration.stored(keys.secret, "installation", relayInstallation);
    if (current.version === revision.version) return { urls, lifetime, secret };
  }
  throw new WorkspaceError("conflict", "The relay key is being rotated. Retry with the current relay settings.");
}

function administrator(context: ExecutionContext) {
  if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only deployment administrators configure the installation's call relays.");
}

export function relayCapabilities(configuration: ConfigurationService): Capability[] {
  async function read(context: ExecutionContext) {
    administrator(context);
    const view = await configuration.snapshot(relayInstallation);
    const [addresses, key, ttl, ownUrls, ownKey, ownTtl] = await Promise.all([
      view.resolve(keys.urls, relayInstallation), view.resolve(keys.secret, relayInstallation), view.resolve(keys.lifetime, relayInstallation),
      view.stored(keys.urls, "installation", relayInstallation), view.stored(keys.secret, "installation", relayInstallation), view.stored(keys.lifetime, "installation", relayInstallation),
    ]);
    return { urls: (addresses.value ?? []) as string[], lifetime: Number(ttl.value), secretSet: Boolean(key.set),
      managed: addresses.source === "installation" || key.source === "installation" || ttl.source === "installation",
      versions: { urls: ownUrls.version, secret: ownKey.version, lifetime: ownTtl.version } };
  }
  type Input = { versions: { urls: number; secret: number; lifetime: number }; inherit?: boolean; urls?: string[]; lifetime?: number; secret?: string };
  const update: Capability<Input> = {
    definition: { ...common, id: "rtc.relay.update", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "workspace.deployment" }], description: "Set installation STUN and TURN addresses, lifetime and optional write-only shared key together against their saved versions. Inherit removes the installation profile and restores the host configuration.",
      input: { type: "object", additionalProperties: false, required: ["versions"], properties: { versions, inherit: { type: "boolean" }, urls, lifetime, secret: { type: "string", minLength: 1, maxLength: 4096 } } }, output },
    retainResult: false,
    async run(input, context) {
      const current = await read(context);
      const { inherit, secret, lifetime: seconds } = input;
      const addresses = input.urls?.map(url => url.trim());
      if (inherit ? addresses !== undefined || seconds !== undefined || secret !== undefined : !addresses || seconds === undefined) {
        throw new WorkspaceError("invalid_input", "Supply the relay addresses and lifetime, or choose to inherit the host settings.");
      }
      const parsed = (addresses ?? []).map(parseIceUrl);
      if (parsed.some(item => !item) || new Set(addresses).size !== parsed.length) throw new WorkspaceError("invalid_input", "Use distinct STUN or TURN URLs.");
      for (const address of addresses ?? []) {
        const problem = iceUrlSafetyProblem(address, { allowLoopback: true });
        if (problem) throw new WorkspaceError("invalid_input", problem);
      }
      const knownHosts = new Set(current.urls.map(parseIceUrl).filter(item => item?.relay).map(item => item!.host.toLowerCase()));
      if (parsed.some(item => item?.relay && (!current.secretSet || !knownHosts.has(item.host.toLowerCase()))) && !secret) {
        throw new WorkspaceError("invalid_input", "Supply a shared secret when setting a new TURN host.");
      }
      const change = (key: keyof typeof keys, value?: unknown) => ({ key: keys[key], expectedVersion: input.versions[key], value, actor: context.actor.id });
      const changes = [change("urls", addresses), change("lifetime", seconds)];
      if (inherit || secret !== undefined) changes.push(change("secret", secret));
      await configuration.changeMany("installation", relayInstallation, changes, context);
      return read(context);
    },
  };
  return [{ definition: { ...common, id: "rtc.relay.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.deployment" }], description: "Read the installation's call relay addresses, lifetime, saved versions and whether a shared secret is set.",
    input: { type: "object", properties: {}, additionalProperties: false }, output }, run: (_input, context) => read(context) }, update];
}
