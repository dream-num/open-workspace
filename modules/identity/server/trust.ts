import { trustDurationMs, trustDurations, type TrustDuration } from "@open-workspace/core/grant";
import type { JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ConfigReader } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { AppGrant, AppsRepository } from "./apps-repository.ts";

/*
 * A terminal its person trusts (K1; requirements-agent-permissions.md, section 11, item 23, the owner's answer of
 * 2026-11-27). The workspace's own command line is an outside app: it asks its person first for acts that leave the
 * workspace or cannot be undone. When the person confirms a device sign-in, a program in a terminal (RFC 8628), the
 * consent page offers "Trust this terminal for …": while it holds, a rule that says "ask first" counts as the person's
 * own asking for the calls through that grant (the pipeline, platform/server-core/src/capabilities.ts); a rule that
 * forbids still forbids, and nothing else changes. An app that signs in in a browser is never offered it.
 *
 * The grant keeps until when (`trustedUntil`, migration 262). My agents shows it with "Stop trusting"
 * (identity.app.trust.end); revoking the grant ends it too. The command line's `status` reads its own connection with
 * identity.connection.get.
 *
 * The figures: Google Workspace and Microsoft publish none for trusting a terminal to act without confirmation. The
 * owner's, 8 hours by default and 7 days at the longest, are those of AWS IAM Identity Center's interactive sessions,
 * which its command line signs in to: 8 hours by default, and 7 days the longest until September 2023, when it became 90
 * (docs.aws.amazon.com/singlesignon/latest/userguide/user-interactive-sessions.html). Both are settings.
 */

const setting = { scopes: ["organization"], version: 1, effect: "live" } satisfies Partial<ServerConfigDefinition>;
export const trustSettings: ServerConfigDefinition[] = [
  { ...setting, key: "identity.terminalTrustDefault", type: "enum", options: [...trustDurations], default: "PT8H", label: "Trusting a terminal: default",
    description: "The duration first offered when a person trusts a terminal they sign a program in from: PT1H, PT8H, P1D or P7D. While trusted, what asks first does not ask; what is forbidden stays forbidden." },
  { ...setting, key: "identity.terminalTrustMaximum", type: "enum", options: [...trustDurations], default: "P7D", label: "Trusting a terminal: longest",
    description: "The longest a person may trust a terminal for: PT1H, PT8H, P1D or P7D. A shorter longest also shortens the default." },
];

/** What the consent page offers for a device sign-in: the durations up to the organization's longest, and its default within them. */
export async function trustOffer(reader: ConfigReader | undefined, workspace: string): Promise<{ choices: TrustDuration[]; duration: TrustDuration }> {
  const read = async (key: string) => (await reader?.resolve(key, { organization: workspace }))?.value as TrustDuration | undefined;
  const longest = await read("identity.terminalTrustMaximum") ?? "P7D";
  const choices = trustDurations.filter((duration) => trustDurationMs[duration] <= trustDurationMs[longest]);
  const preferred = await read("identity.terminalTrustDefault") ?? "PT8H";
  return { choices, duration: choices.includes(preferred) ? preferred : choices[choices.length - 1] };
}

/** The person's answer, checked against the offer: a duration to trust for, or `undefined` for none. */
export function chosenTrust(offer: { choices: readonly TrustDuration[] } | undefined, answer: unknown): TrustDuration | undefined {
  if (answer === undefined || answer === null || answer === "") return undefined;
  if (!offer) throw new WorkspaceError("invalid_input", "Only a program signed in from a terminal, with a code, can be trusted.");
  if (!offer.choices.includes(answer as TrustDuration)) throw new WorkspaceError("forbidden", `A terminal can be trusted for ${offer.choices.join(", ")}.`);
  return answer as TrustDuration;
}

/** Until when a grant's terminal is trusted now, if it is. */
export const trustedNow = (grant: Pick<AppGrant, "trustedUntil">, now: number) => grant.trustedUntil !== undefined && grant.trustedUntil > now ? grant.trustedUntil : undefined;

const id = { type: "string", minLength: 1 } as const;
const trustEvent = (type: string, description: string, extra: Record<string, unknown> = {}): EventDefinition => ({
  type, version: 1, resource: "identity.grant", description,
  data: { type: "object", additionalProperties: false, required: ["grant", "app", ...Object.keys(extra)], properties: { grant: id, app: id, ...extra } },
});
export const trustEvents = {
  started: trustEvent("identity.app.trust.started", "A person trusted the terminal a program signed in from, for a while: until then a rule that says ask first does not ask for its calls.",
    { until: { type: "number", description: "When the trust ends, in milliseconds since 1970." } }),
  ended: trustEvent("identity.app.trust.ended", "A person stopped trusting the terminal a program signed in from, or signed it in again without trust: its calls ask first again where a rule says so."),
};

/** Records the person's answer on the grant, in the consent's transaction: a new trust, or none. */
export async function answerTrust(store: AppsRepository, events: Events | undefined, context: ExecutionContext, grant: AppGrant, duration: TrustDuration | undefined, now: number) {
  const before = trustedNow(grant, now);
  const until = duration ? now + trustDurationMs[duration] : undefined;
  await store.trustGrant(grant.id, until);
  if (until !== undefined) await events?.publish(context, trustEvents.started.type, { grant: grant.id, app: grant.clientId, until }, { subject: grant.id });
  else if (before !== undefined) await events?.publish(context, trustEvents.ended.type, { grant: grant.id, app: grant.clientId }, { subject: grant.id });
}

const connectionSchema: JsonSchema = {
  type: "object", required: ["app", "name", "grant", "person", "workspace", "scopes"],
  properties: {
    app: { ...id, description: "The app's client id." }, name: { ...id, description: "The app's name, as it registered." }, grant: id,
    person: { type: "object", required: ["id", "name"], properties: { id, name: id, email: { type: "string" } } },
    workspace: { type: "object", required: ["id"], properties: { id, name: { type: "string" } } },
    scopes: { type: "array", items: { type: "string" } },
    trustedUntil: { type: "number", description: "Until when the person trusts this terminal: a rule that says ask first does not ask meanwhile. Absent when it is not trusted." },
  },
};

export function trustCapabilities(repository: AppsRepository, memberships: Memberships | undefined, events?: Events, now: () => number = Date.now): Capability[] {
  const base = { version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli"] } as const;
  return [{
    definition: {
      ...base, id: "identity.connection.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      leftOut: { automation: "A flow has no connection of its own to describe: it is for the app or program that calls." },
      acts: [{ act: "read", resource: "identity.grant" }],
      description: "Describes the connection the calling app or program signed in with: the app, its grant, the person it acts for, the organization and the scopes, and until when the person trusts this terminal (a device sign-in), during which a rule that says ask first does not ask. The command line's status shows it. Refused for a caller that is not an app acting for a person.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: connectionSchema,
    },
    async run(_input, context) {
      const delegation = context.delegation;
      if (!delegation || context.actor.kind !== "person" || delegation.task) throw new WorkspaceError("unsupported", "Only an app signed in for a person has a connection to describe.");
      const grant = await repository.grant(delegation.grant);
      if (!grant || grant.revokedAt !== undefined) throw new WorkspaceError("unauthenticated", "This connection was taken back. Sign in again.", { detail: { resolution: "sign_in" } });
      const organization = (await memberships?.of(context.actor.id))?.find((entry) => entry.id === grant.workspace);
      const until = trustedNow(grant, now());
      return {
        app: delegation.client, name: delegation.name, grant: grant.id, person: { id: context.actor.id, name: context.actor.name },
        workspace: { id: grant.workspace, ...(organization ? { name: organization.name } : {}) }, scopes: grant.scopes, ...(until ? { trustedUntil: until } : {}),
      };
    },
  }, {
    definition: {
      ...base, id: "identity.app.trust.end", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      leftOut: { automation: "A person decides this themselves, in My agents or through a program they use at that moment; a flow that runs later does not decide it for them." },
      acts: [{ act: "revoke", resource: "identity.grant" }],
      description: "Stops trusting the terminal an app of the caller's signed in from (Stop trusting in My agents): from its next call a rule that says ask first asks again. The app stays connected with what it was given. Give the grant as identity.agent.list shows it. Answers whether a trust was ended, and publishes identity.app.trust.ended.",
      input: { type: "object", additionalProperties: false, required: ["grant"], properties: { grant: { ...id, description: "The app's grant, as identity.agent.list gives it." } } },
      output: { type: "object", required: ["ended"], properties: { ended: { type: "boolean", description: "False when the terminal was not trusted." } } },
    },
    run: (input, context) => {
      // Trusting a terminal is the person's own to undo, as it was theirs to give: never an app's for them.
      if (context.delegation || context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", "Only a person themselves can stop trusting a terminal of theirs.", { detail: { resolution: "sign_in" } });
      return repository.atomically(async (store) => {
        const grant = await store.grant(String(input.grant));
        if (!grant || grant.userId !== context.actor.id || grant.revokedAt !== undefined) throw new WorkspaceError("not_found", "There is no such app with access to your account.");
        if (trustedNow(grant, now()) === undefined) {
          if (grant.trustedUntil !== undefined) await store.trustGrant(grant.id, undefined);
          return { ended: false };
        }
        await store.trustGrant(grant.id, undefined);
        await events?.publish({ ...context, workspace: grant.workspace }, trustEvents.ended.type, { grant: grant.id, app: grant.clientId }, { subject: grant.id });
        return { ended: true };
      });
    },
  }];
}
