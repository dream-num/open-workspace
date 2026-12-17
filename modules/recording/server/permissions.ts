import { randomUUID } from "node:crypto";
import { atLeast, type Action, type Role } from "@open-workspace/core/access";
import { mayRecord, type ArtifactAction } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileRef } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AuditRecord, AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { artifactTypes, type ArtifactAuthority, type ArtifactJobAuthority, type ArtifactPermissions, type ArtifactPlacement, type ArtifactType, type RtcPermissions } from "@open-workspace/server-core/call-permissions";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";

const recording = "recording.recording", transcript = "transcription.transcript", minutes = "minutes.summary";
type ResourceAction = Exclude<ArtifactAction, "recording.start" | "recording.stop">;
const rules: Record<ResourceAction, [ArtifactType, Action, Role]> = {
  "recording.read": [recording, "read", "viewer"], "recording.export": [recording, "export", "editor"], "recording.share": [recording, "share", "manager"],
  "transcript.create": [recording, "export", "editor"], "transcript.read": [transcript, "read", "viewer"], "transcript.edit": [transcript, "edit", "editor"],
  "transcript.export": [transcript, "export", "editor"], "transcript.share": [transcript, "share", "manager"], "minutes.generate": [transcript, "export", "editor"],
  "minutes.read": [minutes, "read", "viewer"], "minutes.edit": [minutes, "edit", "editor"], "minutes.export": [minutes, "export", "editor"], "minutes.share": [minutes, "share", "manager"],
};
/**
 * What each action asks of a recording filed in Drive (R5): the Drive file's own answer, as for any Drive file, so that
 * its owner's sharing and its settings decide. Playing is reading; downloading and exporting are the file's download,
 * which its settings may give viewers or keep from them; deriving a transcript is editing it.
 */
const onFile: Partial<Record<ResourceAction, Action>> = { "recording.read": "read", "recording.export": "download", "recording.share": "share", "transcript.create": "edit" };
const jobActions = { recorder: "recording.read", speech: "transcript.create", summary: "minutes.generate" } as const;
const denied = () => new WorkspaceError("forbidden", "This action requires permission on its own resource.");
const hidden = () => new WorkspaceError("not_found", "This resource is not available to you.");
// R1 authorizes native meeting resources. External connector identifiers have a different authority.
const same = (left: ResourceRef, right: ResourceRef) => left.source === undefined && right.source === undefined &&
  left.workspace === right.workspace && left.id === right.id && left.type === right.type;
const nativeRef = ({ workspace, type, id }: ResourceRef): ResourceRef => ({ workspace, type, id });
type Operation = NonNullable<AuditRecord["operation"]>;

export function createArtifactPermissions(rtc: RtcPermissions, auth: Authorization, config: ConfigurationService, audit: AuditRepository, memberships: Memberships, documents?: Documents): ArtifactPermissions {
  const jobAuthorities = new Map<string, ArtifactJobAuthority>();
  const authorities = new Map<ArtifactType, ArtifactAuthority>();
  async function placement(resource: ResourceRef): Promise<ArtifactPlacement> {
    const item = await authorities.get(resource.type as ArtifactType)?.get(resource.workspace, resource.id);
    if (!item || !same(item.resource, resource) || item.source.workspace !== resource.workspace || item.source.source !== undefined) throw hidden();
    return item;
  }
  async function audited(ctx: ExecutionContext, action: string, operation: Operation, work: () => Promise<void>) {
    let outcome: AuditRecord["outcome"] = "done";
    try { await work(); } catch (error) {
      outcome = error instanceof WorkspaceError ? error.code : "unavailable";
      throw error;
    } finally {
      await audit.add({ id: randomUUID(), at: Date.now(), workspace: ctx.workspace, actor: ctx.actor, capability: "recording.permission." + action, outcome,
        channel: ctx.channel, requestId: ctx.requestId, correlationId: ctx.correlationId, taskId: ctx.taskId, delegation: ctx.delegation, operation });
    }
  }
  async function allowed(ctx: ExecutionContext, item: ArtifactPlacement, action: ArtifactAction) {
    if (!Object.hasOwn(rules, action)) throw denied();
    const [type, check, role] = rules[action as ResourceAction];
    if (item.resource.type !== type) throw denied();
    const scope = ["recording.read", "recording.export", "transcript.read", "transcript.export", "minutes.read", "minutes.export"].includes(action) ? "read" : "write";
    if (!ctx.scopes.includes(scope)) throw denied();
    if (item.file && documents) {
      // Filed in Drive, it is a Drive file: no role on the file is not finding it, and below the line is a refusal.
      const caller = callerOf(ctx), wanted = onFile[action as ResourceAction];
      if (!wanted || !await documents.allowed(caller, item.file, "read")) throw wanted ? hidden() : denied();
      if (wanted !== "read" && !await documents.allowed(caller, item.file, wanted)) throw denied();
      return;
    }
    const reach = await auth.check(ctx, item.resource, check);
    if (!atLeast(reach.role, role)) throw denied();
    if (check === "share") await checkSources(ctx, item);
  }
  async function checkSources(ctx: ExecutionContext, item: ArtifactPlacement) {
    // A downstream artifact cannot be shared more widely than the sources from which it was made.
    const seen = new Set<string>([JSON.stringify([item.resource.type, item.resource.id])]);
    let source = item.source;
    for (;;) {
      const key = JSON.stringify([source.type, source.id]);
      if (seen.has(key)) throw denied();
      seen.add(key);
      const parent = artifactTypes.includes(source.type as ArtifactType) ? await placement(source) : undefined;
      // A filed recording is shared by its current Drive authority, including protection and folder policy.
      if (parent?.file && documents) {
        await auth.check(ctx, fileRef(ctx.workspace, parent.file), "share");
        return;
      }
      const sourceReach = await auth.check(ctx, source, "share");
      if (!parent) return;
      if (!atLeast(sourceReach.role, "manager")) throw denied();
      source = parent.source;
    }
  }
  const callRef = (workspace: string, id: string) => ({ workspace, type: "rtc.call", id });
  async function evidence(context: ExecutionContext, summary: string) {
    if (context.actor.kind !== "person" || context.actor.agent || context.delegation) throw denied();
    const notes = await placement({ workspace: context.workspace, type: minutes, id: summary });
    await allowed(context, notes, "minutes.share");
    if (notes.source.type !== transcript) throw hidden();
    const text = await placement(notes.source);
    if (text.source.type === recording) {
      const audio = await placement(text.source);
      return { revision: notes.revision, sources: [audio.file ? fileRef(context.workspace, audio.file) : audio.resource, text.resource, notes.resource] };
    }
    return { revision: notes.revision, sources: [text.resource, notes.resource] };
  }
  return {
    registerJobs(service, source) {
      const actor = "service:" + service;
      if (!Object.hasOwn(jobActions, service) || jobAuthorities.has(actor)) throw new Error("Unknown or duplicate task delegation authority.");
      jobAuthorities.set(actor, source);
    },
    register(type, source) {
      if (!artifactTypes.includes(type) || authorities.has(type)) throw new Error("Unknown or duplicate artifact permission authority.");
      authorities.set(type, source);
      auth.registerSearchTokens?.(type, async ({ workspace, id }) => {
        const item = await source.get(workspace, id);
        if (!item || item.source.workspace !== workspace) return;
        if (item.file && documents) return auth.indexTokensFor?.(fileRef(workspace, item.file));
        // Access to a recording alone grants no access to its transcript or minutes. Inherit only label exclusions.
        const parent = type === minutes && item.source.type === transcript || type === transcript && item.source.type === recording
          ? await auth.indexTokensFor?.(item.source) : undefined;
        return { allow: ["user:" + item.owner], labels: parent?.labels ?? [] };
      });
      auth.register({
        type,
        reviewActions: type === recording ? ["read", "export", "share"] : ["read", "edit", "export", "share"],
        async reviewDecision(context, id, decision) {
          const item = await source.get(context.workspace, id);
          // A filed recording is reviewed as its Drive file, never against a stale artifact grant.
          if (!item || item.source.workspace !== context.workspace || (item.file && documents)) return;
          for (const action of Object.keys(rules) as ResourceAction[]) {
            const [target, check, role] = rules[action];
            if (type !== target || action === "transcript.create" || action === "minutes.generate") continue;
            if (!decision.actions[check].allowed) continue;
            if (!atLeast(decision.role ?? undefined, role)) {
              decision.actions[check] = { allowed: false, limitedBy: { kind: "role", needs: role } };
            } else if (check === "share") {
              try {
                await checkSources(context, item);
              } catch (error) {
                if (!(error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found"))) throw error;
                decision.actions.share = { allowed: false, limitedBy: { kind: "policy" } };
              }
            }
          }
          return decision;
        },
        async resolve(workspace, ids) {
          const found = new Map<string, { owner: string; parents: string[] }>();
          for (const id of ids) {
            const resource = { workspace, type, id };
            const item = await source.get(workspace, id);
            if (item && same(resource, item.resource)) found.set(id, { owner: item.owner, parents: [] });
          }
          return found;
        },
      });
    },
    async record(context, call, action) {
      await audited(context, action, { parent: callRef(context.workspace, call) }, async () => {
        if (context.actor.kind === "system" || !context.scopes.includes("write") || (action !== "recording.start" && action !== "recording.stop")) throw denied();
        const member = await rtc.check(context, call, "call.join");
        if (!mayRecord(member.role, await config.value<boolean>("recording.allowed", placesOf(context.workspace)) === true)) throw denied();
      });
    },
    async artifact(context, resource, action) {
      const operation: Operation = {};
      await audited(context, action, operation, async () => {
        if (context.actor.kind === "system" || context.workspace !== resource.workspace) throw denied();
        const item = await placement(resource);
        operation.resource = nativeRef(item.resource);
        operation.parent = callRef(context.workspace, item.callId);
        operation.resourceRevision = item.revision;
        await allowed(context, item, action);
      });
    },
    async shareEvidence(context, summary, change) {
      if (!change) { await evidence(context, summary); return; }
      if (!auth.withGrantChanges) throw new WorkspaceError("not_configured", "Sharing meeting evidence requires transactional access management.");
      await auth.withGrantChanges(async () => {
        const { revision, sources } = await evidence(context, summary);
        if (revision !== change.expectedRevision) throw new WorkspaceError("conflict", "Open the current minutes before changing access.");
        const { user, shared } = change;
        if (shared && !(await memberships.of(user)).some(member => member.id === context.workspace && member.role !== "guest"))
          throw new WorkspaceError("invalid_input", "Choose a current employee of this organization.");
        const subject = { kind: "user" as const, id: user };
        for (const resource of sources) {
          const access = await auth.access(context, resource);
          if (access.owner === user) continue;
          const direct = access.grants.find(grant => !grant.inherited && grant.subject.kind === "user" && grant.subject.id === user);
          if (shared && !direct) await auth.grant(context, resource, subject, "viewer");
          if (!shared && direct?.role === "viewer") await auth.revoke(context, resource, subject);
        }
      });
    },
    async job(context, resource, action) {
      const operation: Operation = {};
      await audited(context, action, operation, async () => {
        const jobs = jobAuthorities.get(context.actor.id);
        if (!jobs || context.actor.kind !== "system" || !context.taskId || resource.workspace !== context.workspace) throw denied();
        const grant = await jobs.grant(context.workspace, context.taskId);
        if (!grant || context.actor.id !== "service:" + grant.service || grant.taskId !== context.taskId || !same(grant.resource, resource) ||
            !Object.hasOwn(jobActions, grant.service) || jobActions[grant.service] !== action || grant.action !== action) throw denied();
        operation.service = grant.service;
        operation.onBehalfOf = grant.onBehalfOf;
        operation.model = grant.model;
        const item = await placement(resource);
        operation.resource = nativeRef(item.resource);
        operation.parent = callRef(context.workspace, item.callId);
        operation.resourceRevision = item.revision;
        if (grant.revision !== item.revision || !await jobs.regionAllows(context, grant)) throw denied();
        const membership = (await memberships.of(grant.onBehalfOf)).find(workspace => workspace.id === context.workspace);
        if (!membership) throw denied();
        await allowed({ ...context, actor: { id: grant.onBehalfOf, name: grant.onBehalfOf, kind: "person" }, role: membership.role }, item, action);
      });
    },
  };
}
