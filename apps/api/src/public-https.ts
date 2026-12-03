import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { PublicHttpsInput, publicHttps } from "@open-workspace/server-core/tls/public";

const text = { type: "string" };
const version = { type: "integer", minimum: 0 };
const port = { type: "integer", minimum: 1, maximum: 65535 };
const provider = { type: "string", enum: ["cloudflare", "alidns"] };
const action = { type: "string", enum: ["staging", "production"] };
const output: JsonSchema = { type: "object", required: ["supported", "version", "configured", "busy", "startupFailure"], properties: {
  supported: { type: "boolean" }, version, configured: { type: "boolean" }, busy: text, startupFailure: { type: "boolean" },
  domain: text, email: text, account: text, provider, port, credentialSet: { type: "boolean" },
  serving: { type: "object", properties: { domain: text, port, fingerprint: text, expiresAt: text, restartNeeded: { type: "boolean" } } },
  report: { type: "object", properties: { operation: action, at: text, result: text } },
} };

export function certificateCapabilities(manager: ReturnType<typeof publicHttps>): Capability[] {
  const supported = manager.view().supported;
  function operation(id: string, description: string, properties: Record<string, JsonSchema>, required: string[],
    run: (input: Record<string, unknown>) => unknown, result: JsonSchema = output): Capability {
    const reading = id === "get";
    const definition: CapabilityDefinition = { id: "workspace.https." + id, version: 1, module: "workspace", execution: "inline", openWorld: false,
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, kind: reading ? "query" : "command", effect: reading ? "none" : "write",
      idempotent: reading, requires: { scopes: [reading ? "read" : "write"] }, acts: [{ act: reading ? "read" : "edit", resource: "workspace.deployment" }],
      description, input: { type: "object", additionalProperties: false, properties, required }, output: result };
    return { definition, retainResult: false,
      availability: () => reading || supported ? { state: "ready" }
        : { state: "not_enabled", reason: "Managed HTTPS requires an authenticated single-machine API and collaboration host on loopback with a fixed port." },
      run: async (input, context: ExecutionContext) => {
        if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only deployment administrators manage public HTTPS.");
        return run(input);
      },
    };
  }
  return [
    operation("get", "Read the deployment's public HTTPS settings, served fingerprint and latest DNS challenge status.", {}, [], () => manager.view()),
    operation("configure", "Save the DNS provider and sealed credential for this installation. Does not issue a certificate.", {
      domain: { ...text, maxLength: 253 }, email: { ...text, maxLength: 254 }, account: { ...text, maxLength: 256 }, credential: { ...text, minLength: 1, maxLength: 2048 },
      provider, port, version }, ["version", "domain", "email", "provider", "account", "port"], input => manager.save(input as unknown as PublicHttpsInput)),
    operation("issue", "Request a staging DNS challenge or issue and serve a production certificate with the configured provider. Read the status to see completion.",
      { version, action }, ["version", "action"], input => manager.run(input.version as number, input.action as "staging" | "production")),
    operation("enroll", "Create a five-minute, single-use LAN QR link to the enrolled public root or Apple profile, with its SHA-256 fingerprint.",
      { format: { type: "string", enum: ["cer", "mobileconfig"] } }, ["format"], input => manager.enrollment(input.format as "cer" | "mobileconfig"),
      { type: "object", required: ["url", "fingerprint", "expiresAt"], properties: { url: text, fingerprint: text, expiresAt: text } }),
    operation("disable", "Stop this managed public listener and automatic renewal and forget its saved DNS credential.", { version }, ["version"], input => manager.disable(input.version as number)),
  ];
}
