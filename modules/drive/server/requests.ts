import { atLeast, type Action } from "@open-workspace/core/access";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, FILE_RESOURCE_TYPE as FILE, isTrashed } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import { deciderKey, REQUEST_RESOURCE, requestSchema } from "@open-workspace/core/request";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Requests } from "@open-workspace/server-core/requests";
import { driveIdOf } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

/*
 * Asking for access to a file (AGP-033, AGP-AT-05). Someone who cannot open a file, or may only read what they need to
 * edit, asks; whoever may grant it by Drive's own rules is asked: the file's owner, in a shared drive any one of its
 * managers, and when the owner has left the organization, or nobody answers within the request's life, the
 * organization's administrators. Approving shares the file with whoever asked, by Drive's sharing and under its
 * rules: a shared drive that takes nobody from outside its members refuses, and the request stays to be decided.
 *
 * The request service keeps and routes the requests (platform/server-core/src/requests); this file answers what only
 * Drive knows. An agent's call that its person's access falls short of is asked for by the pipeline through the same
 * answers, and a task that waited goes on once the access is there.
 */

/** The type of the deciders who manage a shared drive: `managers:drive.drive:<id>`. */
export const DRIVE_MANAGERS = "drive.drive";

/** The roles that can be asked for. Managing a file is given by its managers on their own initiative, never asked for. */
export const askableRoles = ["viewer", "commenter", "editor"] as const;
type Askable = (typeof askableRoles)[number];
const actionOf: Record<Askable, Action> = { viewer: "read", commenter: "comment", editor: "edit" };
/** The role that gives an action, for the actions a role up to editor gives. */
const roleFor = (action: string): Askable | undefined => action === "read" ? "viewer" : action === "comment" ? "commenter"
  : action === "edit" || action === "create_child" ? "editor" : undefined;

export interface DriveRequestOptions {
  repository: FilesRepository;
  authorization: Authorization;
  requests: Requests;
  memberships?: Memberships;
}

export function driveAccessRequests({ repository, authorization, requests, memberships }: DriveRequestOptions): Capability[] {
  /** The caller as the person or service account they are, without the agent or app the call came through: whose access is asked for. */
  const themselves = (context: ExecutionContext): ExecutionContext => {
    const { delegation: _delegation, ...rest } = context;
    const { agent: _agent, ...actor } = context.actor;
    return { ...rest, actor };
  };
  const may = async (context: ExecutionContext, id: string, action: string) => {
    try {
      await authorization.check(themselves(context), fileRef(context.workspace, id), action as Action);
      return true;
    } catch (error) {
      if (isWorkspaceError(error) && (error.code === "forbidden" || error.code === "not_found")) return false;
      throw error;
    }
  };

  const managedDrives = async (context: ExecutionContext) => (await repository.teamDrives(context.workspace, context.actor.id))
    .filter((drive) => drive.role === "manager" && !drive.removed && drive.trashedAt === undefined).map((drive) => drive.id);
  requests.registerManagers({
    type: DRIVE_MANAGERS, managedBy: managedDrives,
    async people(workspace, id) {
      return (await repository.teamDriveMembers(workspace, id)).filter((member) => member.role === "manager" && member.kind !== "service").map((member) => member.userId);
    },
  });

  requests.registerAccess({
    type: FILE,
    async route(context, resource, action) {
      const role = roleFor(action);
      if (!role) return undefined;
      const catalog = await repository.catalog(context.workspace);
      const file = catalog.find((entry) => entry.id === resource.id);
      // A file that is gone, in Trash or kept elsewhere takes no grant; one the caller may use already needs none.
      if (!file || file.source || isTrashed(catalog, file) || await may(context, file.id, action)) return undefined;
      const drive = driveIdOf(catalog, file.id);
      if (drive && drive !== file.id) return { name: file.name, payload: { role }, route: [[{ kind: "managers", type: DRIVE_MANAGERS, id: drive }]] };
      if (drive === file.id) return undefined;
      // An owner who left decides nothing: the request goes on to the administrators at once (AGP-033).
      const here = !memberships?.roles || (await memberships.roles(context.workspace, [file.owner])).has(file.owner);
      return { name: file.name, payload: { role }, route: here && file.owner !== context.actor.id ? [[{ kind: "person", id: file.owner }]] : [] };
    },
    async withDecision(request, context, decision, change) {
      if (!authorization.withGrantChanges) throw new WorkspaceError("not_configured", "Deciding file access requires transactional sharing.");
      return authorization.withGrantChanges(async () => {
        const deciders = request.route[request.stage];
        const role = memberships?.roles ? (await memberships.roles(context.workspace, [context.actor.id])).get(context.actor.id) : context.role;
        const administrator = role && deciders.includes(deciderKey({ kind: "administrators" })) && administers(role);
        if (administrator && decision === "decline") return change();
        const catalog = await repository.catalog(context.workspace);
        const file = catalog.find(entry => entry.id === request.resource!.id);
        if (decision === "approve" && (!file || file.source || isTrashed(catalog, file))) {
          throw new WorkspaceError("precondition_failed", "The file is no longer available to share.");
        }
        if (administrator) return change();
        if ((!memberships?.roles || role) && file) {
          const drive = driveIdOf(catalog, file.id);
          if (!drive && file.owner === context.actor.id && deciders.includes(deciderKey({ kind: "person", id: file.owner }))) return change();
          if (drive && deciders.includes(deciderKey({ kind: "managers", type: DRIVE_MANAGERS, id: drive }))) {
            if ((await managedDrives(context)).includes(drive)) return change();
          }
        }
        throw new WorkspaceError("not_found", "There is no such request of yours, or to decide.");
      });
    },
    async approve(request, decider) {
      const { role } = request.payload as { role: Askable };
      const resource = fileRef(request.workspace, request.resource!.id);
      const { id, name, kind } = request.asker;
      if (kind !== "person" && kind !== "service" && kind !== "agent" && kind !== "system") {
        throw new WorkspaceError("precondition_failed", "The requester is no longer available.");
      }
      const member = kind === "person" && memberships?.roles ? (await memberships.roles(request.workspace, [id])).get(id) : undefined;
      if (kind === "person" && memberships?.roles && !member) throw new WorkspaceError("precondition_failed", "The requester is no longer an active member.");
      const asker: ExecutionContext = { workspace: request.workspace, requestId: decider.requestId, channel: "automation", scopes: ["read"], actor: { id, name, kind }, role: kind === "service" ? "guest" : member };
      try {
        const current = await authorization.explain(asker, resource);
        if (current.actions[actionOf[role]].allowed) return;
        if (atLeast(current.role ?? undefined, role)) throw new WorkspaceError("precondition_failed", "The file's current sharing rules prevent the requested access.");
      } catch (error) {
        if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
      }
      const subject = { kind: "user" as const, id };
      try {
        await authorization.grant(decider, resource, subject, role);
      } catch (error) {
        // An administrator the request reached shares what they have no role on, as Admin does (W13).
        if (!isWorkspaceError(error) || (error.code !== "forbidden" && error.code !== "not_found")
          || !administers(decider.role) || !request.route[request.stage].includes(deciderKey({ kind: "administrators" }))) throw error;
        await authorization.administerGrant(decider, resource, subject, role);
      }
    },
  });

  const definition: CapabilityDefinition = {
    id: "drive.access.request", version: 1, module: "drive", kind: "command", effect: "write", execution: "inline", idempotent: true, openWorld: false,
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: REQUEST_RESOURCE, reaches: ["people"] }],
    description: "Asks whoever may grant it for access to a file or folder the caller cannot open, or can only read: its owner, in a shared drive any one of its managers, then the organization's administrators. Answers the request, which workspace.request.get follows; asking again while it waits answers the same one. Approved, the file is shared with the caller at the role asked for.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 200, description: "The id of the file or folder, as its link has it." },
        role: { enum: [...askableRoles], description: "The access asked for: viewer unless given." },
        message: { type: "string", maxLength: 500, description: "A few words for whoever decides." },
      },
    },
    output: requestSchema,
  };
  return [{
    definition,
    async run(input: { id: string; role?: Askable; message?: string }, context: ExecutionContext) {
      const role = input.role ?? "viewer";
      if (await may(context, input.id, actionOf[role])) throw new WorkspaceError("conflict", "You have that access to it already.", { retryable: false });
      const request = await requests.askAccess(context, { type: FILE, id: input.id }, actionOf[role], { ...(input.message?.trim() ? { message: input.message.trim() } : {}) });
      // Nothing to ask for says no more than a file that is not there does.
      if (!request) throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
      return requests.get(context, request.id);
    },
  } as Capability];
}
