import { mailAbilities, mailModes, mailProviderKinds } from "@open-workspace/mail-contracts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Mail } from "./service.ts";

/*
 * Mail's capabilities in E1. What a person does in Mail a program does too: each is served over HTTP, to MCP clients,
 * on the command line and to flows, by the implementation the page calls (AGF-001). Administration is served over HTTP
 * and the command line, and over MCP where an organization opens it (decision 0024). Connecting an instance is changing
 * Mail's settings, which Admin's own capabilities do with their history and audit (admin.setting.change).
 */

type Input = Record<string, unknown>;
const base = { version: 1, module: "mail", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const empty = { type: "object" as const, additionalProperties: false, properties: {} };

const abilities: JsonSchema = {
  type: "array", description: "What the provider can do, each with why not where it cannot (MAIL-001).",
  items: { type: "object", required: ["ability", "available"], properties: { ability: { type: "string", enum: [...mailAbilities] }, available: { type: "boolean" }, reason: { type: "string" } } },
};
const statusProperties: Record<string, JsonSchema> = {
  selfHosted: { type: "boolean", description: "Whether this deployment offers self-hosted mail at all." },
  mode: { type: "string", enum: [...mailModes], description: "off; test, the local test on the workspace's machine; or connected, an instance of the organization's own." },
  configured: { type: "boolean" }, ready: { type: "boolean", description: "Whether the instance answers now." },
  reason: { type: "string", description: "What is missing and who can put it right, when it is not ready." },
  provider: { type: "string", enum: [...mailProviderKinds] }, abilities,
};
const mailbox: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "kind", "rights"],
  properties: {
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailProviderKinds] },
    kind: { type: "string", enum: ["personal", "shared", "delegated"] },
    rights: { type: "object", properties: { read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } } },
  },
};

export function mailCapabilities(mail: Mail): Capability[] {
  const administrative = (definition: Omit<CapabilityDefinition, Exclude<keyof typeof base, "openWorld"> | "requires" | "channels" | "leftOut" | "administrative">, run: (input: Input, context: ExecutionContext) => unknown): Capability<Input> => ({
    definition: { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, requires: { scopes: ["read"] }, ...definition },
    run: (input, context) => {
      // MAIL-004 and MAT-01: who is not an administrator of the organization reaches none of Mail's administration.
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators manage Mail.");
      return run(input, context);
    },
  });

  return [
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.status.get",
        description: "Says whether Mail works in the caller's organization: whether the deployment offers self-hosted mail, its mode (off, the local test, or a connected instance), whether the instance answers now, what the provider can do, and what to do when it does not.",
        input: empty, output: { type: "object", required: ["selfHosted", "mode", "configured", "ready", "abilities"], properties: statusProperties },
      },
      run: (_input: Input, context: ExecutionContext) => mail.status(context),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.mailbox.list",
        description: "Lists the mailboxes the caller may use, with each one's full address, its provider and the caller's rights there, in the order the menu of mailboxes shows them. With the local test, its administrators have Alice and Bob, Alice first; mailboxes bound to people come with Web Mail.",
        input: empty, output: { type: "object", required: ["mailboxes"], properties: { mailboxes: { type: "array", items: mailbox } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({ mailboxes: await mail.mailboxes(context) }),
    },
    administrative({
      id: "mail.admin.overview.get", kind: "query", effect: "none", idempotent: true, audited: true,
      description: "For the organization's administrators: how its mail stands, as Admin › Apps › Mail shows it: the mode, whether the instance answers, its address (never its credentials), its domains and how many accounts it holds, the local test's mailboxes, and the command that sets the local test up.",
      input: empty,
      output: {
        type: "object", required: ["selfHosted", "mode", "configured", "ready", "abilities", "domains", "accounts", "testMailboxes", "testCommand"],
        properties: {
          ...statusProperties, address: { type: "string", description: "Where the workspace's server reaches the instance." },
          domains: { type: "array", items: { type: "string" } }, accounts: { type: "integer", description: "How many people's accounts the instance holds." },
          testMailboxes: { type: "array", items: { type: "object", required: ["address", "name"], properties: { address: { type: "string" }, name: { type: "string" } } } },
          testCommand: { type: "string", description: "The command, run on the workspace's machine, that sets the local test up or repairs it." },
        },
      },
    }, (_input, context) => mail.overview(context)),
    administrative({
      id: "mail.admin.connection.test", kind: "command", effect: "external", idempotent: false, openWorld: true,
      description: "For the organization's administrators: tests the organization's mail instance now. It signs in and reads the domains; in test mode it also sends a message from Alice to Bob, waits for it in Bob's inbox, and checks that mail outside the demonstration domain is refused. Answers each check with how it went, and publishes mail.connection.tested.",
      input: empty,
      output: {
        type: "object", required: ["ok", "mode", "checks"],
        properties: {
          ok: { type: "boolean" }, mode: { type: "string", enum: [...mailModes] },
          checks: { type: "array", items: { type: "object", required: ["step", "ok"], properties: {
            step: { type: "string", enum: ["session", "domains", "send", "receive", "outside"] }, ok: { type: "boolean" }, detail: { type: "string" },
          } } },
        },
      },
    }, (_input, context) => mail.testConnection(context)),
  ];
}
