import type { Principal } from "@open-workspace/core/api";
import type { ResourceRef, ResourceUse } from "@open-workspace/core/resource";
import { WorkspaceError } from "@open-workspace/core/errors";
import { token } from "./module.ts";

type CheckReach = (targets: ResourceRef[], uses: ResourceUse[]) => readonly string[];
/** The admission side of Identity's AP6 port. Identity owns issuance, exchange and revocation. */
export interface TaskCredentialResolver {
  resolve(accessToken: string): Promise<{ principal: Principal; checkReach: CheckReach } | undefined>;
}
export const TASK_CREDENTIALS = token<TaskCredentialResolver>("identity.task-credentials", "issue a one-use reference for a mention task");
export const credentialReach = Symbol("verified task credential reach");
export interface WithCredentialReach { [credentialReach]?: CheckReach }

export async function identifyTaskCredential(port: TaskCredentialResolver | undefined, authorization: string | undefined) {
  const bearer = authorization?.match(/^Bearer\s+([\w\-.~+/]+=*)$/i);
  if (!port || !bearer) return;
  const verified = await port.resolve(bearer[1]);
  if (!verified?.principal.via?.task || verified.principal.kind !== "person" || !verified.principal.workspace) return;
  return { ...verified.principal, [credentialReach]: verified.checkReach };
}

export const outsideTask = () => new WorkspaceError("forbidden", "The call is outside this task's recorded reach.", { detail: { resolution: "approve_yourself" } });
