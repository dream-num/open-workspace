import { randomUUID } from "node:crypto";
import { trustDurationMs, trustDurations, trustMaximums, type TrustDuration, type TrustMaximum } from "@open-workspace/core/grant";
import type { JsonSchema } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import type { ConfigReader, ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { AppClient, AppGrant, AppsRepository, TerminalTrust } from "./apps-repository.ts";

/*
 * A terminal its person trusts (K1; requirements-agent-permissions.md, section 11, item 23, the owner's answer of
 * 2026-11-27). The workspace's own command line is an outside app: it asks its person first for acts that leave the
 * workspace or cannot be undone. When the person confirms a device sign-in, a program in a terminal (RFC 8628), the
 * consent page offers "Trust this terminal for …": while it holds, a rule that says "ask first" counts as the person's
 * own asking for the calls made with that sign-in's tokens (the pipeline, platform/server-core/src/capabilities.ts);
 * a rule that forbids still forbids, and nothing else changes.
 *
 * The trust is the terminal's, not the grant's: one row of `oauth_trusts` (migration 262) made for that one device
 * sign-in, carried by the tokens issued for it and by their refreshes (`oauth_tokens.trust_id`), and read from the
 * token a call holds. Another token of the same grant, one signed in through a browser, a mention task's credential,
 * never has it. It is offered only to an app that has no address to come back to, which can sign in with a device
 * code alone. Work queued by a trusted call keeps the trust's id and reads it again at each step.
 *
 * It holds until the end the person chose, cut at each call to its start plus the organization's longest as it is
 * then: an administrator who shortens the longest shortens every trust from its next call. Turning it off ends every
 * trust of the organization as the change is kept (`endTrustsWhenOff`), so that turning it on again revives none.
 * Another device sign-in of the same app ends the trust that stood, with or without a new one; so do "Stop trusting"
 * (identity.app.trust.end) and revoking the grant. Starting and ending are events and audit records.
 *
 * The figures: Google Workspace and Microsoft publish none for trusting a terminal to act without confirmation. The
 * owner's, 8 hours by default and 7 days at the longest, are those of AWS IAM Identity Center's interactive sessions,
 * which its command line signs in to: 8 hours by default, and 7 days the longest until September 2023, when it became 90
 * (docs.aws.amazon.com/singlesignon/latest/userguide/user-interactive-sessions.html). Both are settings.
 */

const setting = { scopes: ["organization"], version: 1, effect: "live" } satisfies Partial<ServerConfigDefinition>;
const DEFAULT_KEY = "identity.terminalTrustDefault";
const MAXIMUM_KEY = "identity.terminalTrustMaximum";
export const trustSettings: ServerConfigDefinition[] = [
  { ...setting, key: DEFAULT_KEY, type: "enum", options: [...trustDurations], default: "PT8H", label: "Trusting a terminal: default",
    description: "The duration first offered when a person trusts a terminal they sign a program in from: PT1H, PT8H, P1D or P7D. While trusted, what asks first does not ask; what is forbidden stays forbidden." },
  { ...setting, key: MAXIMUM_KEY, type: "enum", options: [...trustMaximums], default: "P7D", label: "Trusting a terminal: longest",
    description: "The longest a person may trust a terminal for, counted from when they trusted it: PT1H, PT8H, P1D or P7D, or off to offer none. Shortened, it shortens the trusts that stand from their next call; off ends them all. A shorter longest also shortens the default." },
];

/** The audit's name for a person trusting a terminal on its device sign-in, which no capability does. */
export const TRUST_START_AUDIT = "identity.app.trust.start";
const TRUST_END = "identity.app.trust.end";

/** The organization's longest trust now. */
export async function trustLongest(reader: ConfigReader | undefined, workspace: string): Promise<TrustMaximum> {
  return (await reader?.resolve(MAXIMUM_KEY, { organization: workspace }))?.value as TrustMaximum | undefined ?? "P7D";
}

/** Until when a trust holds now: the person's choice cut to its start plus the organization's longest, if that is later than now. */
export function heldUntil(trust: TerminalTrust | undefined, longest: TrustMaximum, now: number): number | undefined {
  if (!trust || trust.endedAt !== undefined || longest === "off") return undefined;
  const until = Math.min(trust.until, trust.startedAt + trustDurationMs[longest]);
  return until > now ? until : undefined;
}

/** Only an app with no address to come back to, which signs in with a device code alone, is a terminal that may be trusted. */
export const mayBeTrusted = (client: Pick<AppClient, "redirectUris">) => client.redirectUris.length === 0;

/** What the consent page offers for a device sign-in: the durations up to the organization's longest, and its default within them; none when it is off. */
export async function trustOffer(reader: ConfigReader | undefined, workspace: string): Promise<{ choices: TrustDuration[]; duration: TrustDuration } | undefined> {
  const longest = await trustLongest(reader, workspace);
  if (longest === "off") return undefined;
  const choices = trustDurations.filter((duration) => trustDurationMs[duration] <= trustDurationMs[longest]);
  const preferred = (await reader?.resolve(DEFAULT_KEY, { organization: workspace }))?.value as TrustDuration | undefined ?? "PT8H";
  return { choices, duration: choices.includes(preferred) ? preferred : choices[choices.length - 1] };
}

/** The person's answer, checked against the offer: a duration to trust for, or `undefined` for none. */
export function chosenTrust(offer: { choices: readonly TrustDuration[] } | undefined, answer: unknown): TrustDuration | undefined {
  if (answer === undefined || answer === null || answer === "") return undefined;
  if (!offer) throw new WorkspaceError("invalid_input", "Only a program signed in from a terminal, with a code, can be trusted, where the organization allows it.");
  if (!offer.choices.includes(answer as TrustDuration)) throw new WorkspaceError("forbidden", `A terminal can be trusted for ${offer.choices.join(", ")}.`);
  return answer as TrustDuration;
}

const id = { type: "string", minLength: 1 } as const;
const trustEvent = (type: string, description: string, extra: Record<string, unknown> = {}): EventDefinition => ({
  type, version: 1, resource: "identity.grant", description,
  data: { type: "object", additionalProperties: false, required: ["grant", "app", ...Object.keys(extra)], properties: { grant: id, app: id, ...extra } },
});
export const trustEvents = {
  started: trustEvent("identity.app.trust.started", "A person trusted the terminal a program signed in from, for a while: until then a rule that says ask first does not ask for the calls made with that sign-in's tokens.",
    { until: { type: "number", description: "When the trust ends, in milliseconds since 1970, unless the organization's longest shortens it." } }),
  ended: trustEvent("identity.app.trust.ended", "A person stopped trusting the terminal a program signed in from, or signed it in again, with or without a new trust: its calls ask first again where a rule says so."),
};

interface Recorders { events?: Events; audit?: AuditRepository }

/** The audit record of a trust started or ended outside a capability: on the consent page, or by a setting's change. */
async function audited(audit: AuditRepository | undefined, context: ExecutionContext, capability: string, grant: Pick<AppGrant, "id" | "workspace">, now: number) {
  await audit?.add({
    id: randomUUID(), workspace: grant.workspace, at: now, actor: context.actor, channel: context.channel, capability, outcome: "done", requestId: context.requestId,
    operation: { service: "identity", resource: { workspace: grant.workspace, type: "identity.grant", id: grant.id } },
  }).catch(() => undefined);
}

/**
 * Turning the organization's longest trust off ends every trust that stands in it, in the change's own transaction:
 * each that still held is told as identity.app.trust.ended and recorded in the audit as the administrator's doing.
 */
export function endTrustsWhenOff(configuration: ConfigurationService, repository: AppsRepository, recorders: Recorders, now: () => number = Date.now) {
  configuration.onChange("identity", async (scope, at, changes, reader, context) => {
    const workspace = at.organization;
    if (scope !== "organization" || !workspace || !changes.some(({ key }) => key === MAXIMUM_KEY)) return;
    if (await trustLongest(reader, workspace) !== "off") return;
    const when = now();
    const teller: ExecutionContext = { ...(context ?? { actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() }), workspace };
    for (const trust of await repository.endTrustsIn(workspace, when)) {
      if (trust.until <= when) continue;
      await recorders.events?.publish(teller, trustEvents.ended.type, { grant: trust.grant, app: trust.app }, { subject: trust.grant });
      await audited(recorders.audit, teller, TRUST_END, { id: trust.grant, workspace }, when);
    }
  });
}

/** Ends the grant's trusts, and tells of it where one still held. Answers whether one held. */
async function endHeld(store: AppsRepository, recorders: Recorders, context: ExecutionContext, grant: AppGrant, longest: TrustMaximum, now: number, audit: boolean) {
  const ended = await store.endTrusts(grant.id, now);
  if (!ended.some((trust) => heldUntil(trust, longest, now) !== undefined)) return false;
  await recorders.events?.publish({ ...context, workspace: grant.workspace }, trustEvents.ended.type, { grant: grant.id, app: grant.clientId }, { subject: grant.id });
  if (audit) await audited(recorders.audit, context, TRUST_END, grant, now);
  return true;
}

/**
 * Records the person's answer to a device sign-in, in the consent's transaction: the trust that stood for the app ends,
 * and a new one is kept for the tokens of this sign-in (`code`, its device code's id) when they chose one.
 */
export async function answerTrust(store: AppsRepository, recorders: Recorders, reader: ConfigReader | undefined, context: ExecutionContext, grant: AppGrant, code: string, duration: TrustDuration | undefined, now: number) {
  const longest = await trustLongest(reader, grant.workspace);
  await endHeld(store, recorders, context, grant, longest, now, true);
  if (!duration) return;
  const trust: TerminalTrust = { id: randomUUID(), grant: grant.id, startedAt: now, until: now + trustDurationMs[duration] };
  await store.putTrust(trust, code);
  await recorders.events?.publish(context, trustEvents.started.type, { grant: grant.id, app: grant.clientId, until: heldUntil(trust, longest, now) ?? trust.until }, { subject: grant.id });
  await audited(recorders.audit, context, TRUST_START_AUDIT, grant, now);
}

const connectionSchema: JsonSchema = {
  type: "object", required: ["app", "name", "grant", "person", "workspace", "scopes"],
  properties: {
    app: { ...id, description: "The app's client id." }, name: { ...id, description: "The app's name, as it registered." }, grant: id,
    person: { type: "object", required: ["id", "name"], properties: { id, name: id, email: { type: "string" } } },
    workspace: { type: "object", required: ["id"], properties: { id, name: { type: "string" } } },
    scopes: { type: "array", items: { type: "string" } },
    trustedUntil: { type: "number", description: "Until when the person trusts the terminal this token was signed in from: a rule that says ask first does not ask meanwhile. Absent when it is not trusted." },
  },
};

export function trustCapabilities(repository: AppsRepository, memberships: Memberships | undefined, reader: () => ConfigReader | undefined, events?: Events, now: () => number = Date.now): Capability[] {
  const base = { version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli"] } as const;
  return [{
    definition: {
      ...base, id: "identity.connection.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      leftOut: { automation: "A flow has no connection of its own to describe: it is for the app or program that calls." },
      acts: [{ act: "read", resource: "identity.grant" }],
      description: "Describes the connection the calling app or program signed in with: the app, its grant, the person it acts for, the organization and the scopes, and until when the person trusts the terminal its token was signed in from (a device sign-in), during which a rule that says ask first does not ask. The command line's status shows it. Refused for a caller that is not an app acting for a person.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: connectionSchema,
    },
    async run(_input, context) {
      const delegation = context.delegation;
      if (!delegation || context.actor.kind !== "person" || delegation.task) throw new WorkspaceError("unsupported", "Only an app signed in for a person has a connection to describe.");
      const grant = await repository.grant(delegation.grant);
      if (!grant || grant.revokedAt !== undefined) throw new WorkspaceError("unauthenticated", "This connection was taken back. Sign in again.", { detail: { resolution: "sign_in" } });
      const organization = (await memberships?.of(context.actor.id))?.find((entry) => entry.id === grant.workspace);
      // The trust is the token's, read with it when the call was identified.
      const until = delegation.trustedUntil !== undefined && delegation.trustedUntil > now() ? delegation.trustedUntil : undefined;
      return {
        app: delegation.client, name: delegation.name, grant: grant.id, person: { id: context.actor.id, name: context.actor.name },
        workspace: { id: grant.workspace, ...(organization ? { name: organization.name } : {}) }, scopes: grant.scopes, ...(until ? { trustedUntil: until } : {}),
      };
    },
  }, {
    definition: {
      ...base, id: TRUST_END, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      leftOut: { automation: "A person decides this themselves, in My agents or through the program they trusted; a flow that runs later does not decide it for them." },
      acts: [{ act: "revoke", resource: "identity.grant" }],
      description: "Stops trusting the terminal an app of the caller's signed in from (Stop trusting in My agents): from its next call a rule that says ask first asks again. The app stays connected with what it was given. A person gives the grant as identity.agent.list shows it; a program signed in for them may stop trusting its own terminal, without a grant or with its own. Answers whether a trust was ended, and publishes identity.app.trust.ended.",
      input: { type: "object", additionalProperties: false, properties: { grant: { ...id, description: "The app's grant, as identity.agent.list gives it. A program leaves it out for its own." } } },
      output: { type: "object", required: ["ended"], properties: { ended: { type: "boolean", description: "False when the terminal was not trusted." } } },
    },
    run: (input, context) => {
      // Trusting a terminal is the person's own to undo, or the trusted program's for itself: never another app's for
      // them, a mention task's, or an agent's.
      const delegation = context.delegation;
      if (context.actor.kind !== "person" || context.actor.agent || delegation?.task) throw new WorkspaceError("forbidden", "Only a person, or the program they trusted, can stop trusting a terminal of theirs.", { detail: { resolution: "sign_in" } });
      const asked = typeof input.grant === "string" ? input.grant : delegation?.grant;
      if (!asked) throw new WorkspaceError("invalid_input", "Give the grant of the app to stop trusting, as identity.agent.list shows it.");
      if (delegation && asked !== delegation.grant) throw new WorkspaceError("forbidden", "A program may stop trusting its own terminal only. Its person stops another in My agents.");
      return repository.atomically(async (store) => {
        const grant = await store.grant(asked);
        if (!grant || grant.userId !== context.actor.id || grant.revokedAt !== undefined) throw new WorkspaceError("not_found", "There is no such app with access to your account.");
        // The audit record is the pipeline's, of this call: it names the grant whose terminal is no longer trusted.
        noteAudit(context, { service: "identity", resource: { workspace: grant.workspace, type: "identity.grant", id: grant.id } });
        return { ended: await endHeld(store, { events }, context, grant, await trustLongest(reader(), grant.workspace), now(), false) };
      });
    },
  }];
}
