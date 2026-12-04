import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  ENCRYPTED_CONNECTION_REQUIRED, transportCapabilities, transportSettingKeys, type TransportPosture,
} from "@open-workspace/core/transport";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { parseTrustedProxies, principalTransport, requestTransport, type RequestTransport, type TransportRequest, type WithTransport } from "@open-workspace/server-core/transport";

/*
 * Encrypted connections policy (BP18; ADP-030): refuses sign-ins and API calls that did not arrive over TLS when an
 * organization requires encrypted connections. Behind a reverse proxy, X-Forwarded-Proto counts only when the peer
 * socket address matches WORKSPACE_TRUSTED_PROXIES. Fails closed when the policy cannot be read.
 */

export const transportSettings: ConfigDefinition[] = [{
  key: transportSettingKeys.requireEncrypted,
  version: 1, type: "boolean",
  label: "Require encrypted connections (HTTPS)",
  description: "When on, sign-ins and API calls that did not arrive over TLS are refused with the reason. Behind a reverse proxy, X-Forwarded-Proto counts only when the proxy's address is listed in WORKSPACE_TRUSTED_PROXIES.",
  default: false, scopes: ["organization"], effect: "live",
}];

export interface TransportPolicy {
  of(request: TransportRequest | undefined): RequestTransport;
  required(workspace: string): Promise<boolean>;
  check(workspace: string, request: TransportRequest | undefined): Promise<void>;
  trustedProxies: string[];
}

export function createTransportPolicy(configuration: ConfigurationService | undefined, trustedProxies: readonly string[] = []): TransportPolicy {
  const isTrusted = parseTrustedProxies(trustedProxies);
  const proxies = [...trustedProxies];
  const of = (request: TransportRequest | undefined) => requestTransport(request, isTrusted);
  async function required(workspace: string): Promise<boolean> {
    if (!configuration) return false;
    try {
      return await configuration.value<boolean>(transportSettingKeys.requireEncrypted, { organization: workspace }) === true;
    } catch {
      // Fail closed (BP18): where the workspace cannot tell whether encrypted connections are required, refuse.
      throw new WorkspaceError("unavailable", "The organization's encrypted connection policy could not be checked right now. Try again.");
    }
  }
  async function check(workspace: string, request: TransportRequest | undefined): Promise<void> {
    if (!request) return;
    if (!await required(workspace)) return;
    if (!of(request).encrypted) throw new WorkspaceError("forbidden", ENCRYPTED_CONNECTION_REQUIRED);
  }
  return { of, required, check, trustedProxies: proxies };
}

export function transportCapabilityList(policy: TransportPolicy): Capability[] {
  return [{
    definition: transportCapabilities.get,
    async run(_input, context): Promise<TransportPosture> {
      if (!administers(context.role) && !context.scopes.includes("admin")) {
        throw new WorkspaceError("forbidden", "Only the organization's owners and administrators can view the encrypted connections posture.");
      }
      const required = await policy.required(context.workspace);
      const currentRequest = (context as WithTransport)[principalTransport] ?? { encrypted: false, via: "none" };
      return { required, currentRequest, trustedProxies: [...policy.trustedProxies] };
    },
  }];
}
