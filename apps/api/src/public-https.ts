import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { EnrollmentFormat } from "@open-workspace/server-core/tls/enrollment";
import type { PublicHttpsInput, publicHttps } from "@open-workspace/server-core/tls/public";

const text = { type: "string" };
const version = { type: "integer", minimum: 0 };
const port = { type: "integer", minimum: 1, maximum: 65535 };
const provider = { type: "string", enum: ["cloudflare", "alidns"] };
const action = { type: "string", enum: ["staging", "production"] };
const format = { type: "string", enum: ["cer", "crt", "mobileconfig", "ps1", "sh", "command"] };
const output: JsonSchema = { type: "object", required: ["supported", "version", "configured", "busy", "startupFailure"], properties: {
  supported: { type: "boolean" }, version, configured: { type: "boolean" }, busy: text, startupFailure: { type: "boolean" },
  domain: text, email: text, account: text, provider, port, credentialSet: { type: "boolean" },
  serving: { type: "object", properties: { domain: text, port, fingerprint: text, expiresAt: text, restartNeeded: { type: "boolean" } } },
  lan: { type: "object", properties: { ip: text, fingerprint: text } },
  report: { type: "object", properties: { operation: action, at: text, result: text } },
} };

export function certificateCapabilities(manager: ReturnType<typeof publicHttps>): Capability[] {
  const supported = manager.view().supported;
  function operation(id: string, description: string, properties: Record<string, JsonSchema>, required: string[],
    run: (input: Record<string, unknown>) => unknown, result: JsonSchema = output): Capability {
    const reading = id === "get" || id === "trust";
    const definition: CapabilityDefinition = { id: "workspace.https." + id, version: 1, module: "workspace", execution: "inline", openWorld: false,
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, kind: reading ? "query" : "command", effect: reading ? "none" : "write",
      idempotent: reading, requires: { scopes: [reading ? "read" : "write"] }, acts: [{ act: reading ? "read" : "edit", resource: "workspace.deployment" }],
      description, input: { type: "object", additionalProperties: false, properties, required }, output: result };
    return { definition, retainResult: false,
      availability: () => id === "get" || supported ? { state: "ready" }
        : { state: "not_enabled", reason: "Managed HTTPS requires an authenticated single-machine API and collaboration host on loopback with a fixed port." },
      run: async (input, context: ExecutionContext) => {
        if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only deployment administrators manage public HTTPS.");
        return run(input);
      },
    };
  }
  return [
    operation("get", "Read the deployment's public HTTPS settings, enrolled private LAN CA details, served fingerprint and latest DNS challenge status.", {}, [], () => manager.status()),
    operation("configure", "Save the DNS provider and sealed credential for this installation. Does not issue a certificate.", {
      domain: { ...text, maxLength: 253 }, email: { ...text, maxLength: 254 }, account: { ...text, maxLength: 256 }, credential: { ...text, minLength: 1, maxLength: 2048 },
      provider, port, version }, ["version", "domain", "email", "provider", "account", "port"], input => manager.save(input as unknown as PublicHttpsInput)),
    operation("issue", "Request a staging DNS challenge or issue and serve a production certificate with the configured provider. Read the status to see completion.",
      { version, action }, ["version", "action"], input => manager.run(input.version as number, input.action as "staging" | "production")),
    operation("enroll", "Create a five-minute, single-use LAN QR link to the enrolled public root, Apple profile or OS trust script, with its SHA-256 fingerprint.",
      { format }, ["format"], input => manager.enrollment(input.format as EnrollmentFormat),
      { type: "object", required: ["url", "fingerprint", "expiresAt"], properties: { url: text, fingerprint: text, expiresAt: text } }),
    operation("trust", "Download a one-click OS trust script, public root certificate or Apple profile for the enrolled local LAN HTTPS authority, with its SHA-256 fingerprint.",
      { format }, ["format"], input => manager.trustArtifact(input.format as EnrollmentFormat),
      { type: "object", required: ["ip", "format", "filename", "contentType", "encoding", "content", "fingerprint"],
        properties: { ip: text, format: text, filename: text, contentType: text, encoding: { type: "string", enum: ["utf8", "base64"] }, content: text, fingerprint: text } }),
    operation("disable", "Stop this managed public listener and automatic renewal and forget its saved DNS credential.", { version }, ["version"], input => manager.disable(input.version as number)),
  ];
}
