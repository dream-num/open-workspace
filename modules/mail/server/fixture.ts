import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { createFakeDnsResolver, setTestDeliverabilityResolver, type FakeDnsFixture } from "./deliverability.ts";
import { testRemoteHosts } from "./remote.ts";
import { testEndpoints } from "./settings.ts";

/*
 * A module made for the tests alone (`testing: true`): the server has it only when it runs for them. It points the
 * addresses of Google's and Microsoft's services, which are the deployment's settings and so cannot be changed in
 * Admin, at the tests' stand-in (tests/support/mail-providers.mjs) until the server stops. E4: it also names the hosts on
 * this machine the workspace may fetch remote pictures from, standing for a sender's server (remote.ts).
 */

const MODULE = "mailfixture";
const keys = ["mail.google.authorizeEndpoint", "mail.google.tokenEndpoint", "mail.google.revokeEndpoint", "mail.google.apiEndpoint", "mail.microsoft.loginEndpoint", "mail.microsoft.graphEndpoint"];

const definition: CapabilityDefinition = {
  id: `${MODULE}.provider.point`, version: 1, module: MODULE, kind: "command", effect: "write", idempotent: true, execution: "inline",
  acts: [{ act: "edit", resource: "test.fixture" }],
  channels: ["http", "mcp", "cli", "automation"], openWorld: false, requires: { scopes: ["write"] },
  description: "Points Mail at the tests' stand-in for Google and Microsoft: the addresses given, by setting key such as mail.google.tokenEndpoint, replace the deployment's until the server stops; none given puts them back; remoteHosts names hosts on this machine remote pictures may be fetched from. A fixture of the tests.",
  input: { type: "object", required: ["endpoints"], additionalProperties: false, properties: {
    endpoints: { type: "object", description: "Addresses by setting key." },
    remoteHosts: { type: "array", items: { type: "string" }, description: "Hosts on this machine the workspace may fetch remote pictures from, standing for a sender's server; none given puts the rule back." },
    dns: { type: "object", description: "Fake DNS records (mx, txt, a, aaaa, ptr, mtaStsPolicies) for deterministic mail deliverability tests; pass { reset: true } to restore Node DNS." },
  } },
  output: { type: "object", required: ["pointed"], properties: { pointed: { type: "integer", description: "How many addresses were replaced." } } },
};

export const mailFixture: ServerModule = {
  manifest: { id: MODULE, version: "0.0.0", platform: PLATFORM_API, testing: true },
  start() {
    return {
      capabilities: [{
        definition,
        run(input) {
          const { endpoints, remoteHosts, dns } = input as { endpoints: Record<string, unknown>; remoteHosts?: unknown[]; dns?: FakeDnsFixture & { reset?: boolean } };
          testRemoteHosts.splice(0, testRemoteHosts.length, ...(remoteHosts ?? []).filter((host): host is string => typeof host === "string").map((host) => host.toLowerCase()));
          for (const key of Object.keys(testEndpoints)) delete testEndpoints[key];
          for (const [key, value] of Object.entries(endpoints)) if (keys.includes(key) && typeof value === "string") testEndpoints[key] = value;
          if (dns !== undefined) {
            setTestDeliverabilityResolver(dns.reset ? undefined : createFakeDnsResolver(dns));
          }
          return { pointed: Object.keys(testEndpoints).length };
        },
      }],
    };
  },
};
