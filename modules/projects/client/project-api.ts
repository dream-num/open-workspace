import type { Role, Subject } from "@open-workspace/core/access";
import { callCapability } from "@open-workspace/client-core/capabilities";
import {
  PROJECT_CAPABILITIES,
  type ProjectRecord,
  type ProjectRole,
  type ProjectState,
  type ProjectIdentitySnapshot,
  type GoalAdvisorFinding,
  type GoalAdvisorStatus,
  type GoalBinding,
  type GoalBindingRole,
  type GoalReportArtifact,
  type GoalReportFormat,
  type GoalShareGrantView,
  type GoalWatch,
  type GoalWatchKind,
  type GoalWatchStatus,
} from "@open-workspace/core/projects";
import type { ResourceRef } from "@open-workspace/core/resource";

export type ProjectListScope = "all" | "mine" | "shared" | "team";

export interface TeamMemberSummary {
  id: string;
  name: string;
  email?: string;
  title?: string;
}

export const projectApi = {
  identityMe(): Promise<ProjectIdentitySnapshot> {
    return callCapability<ProjectIdentitySnapshot>(PROJECT_CAPABILITIES.identityMe, {});
  },

  listCards(filter: { state: ProjectState; scope: ProjectListScope; limit: number }) {
    type Card = Pick<ProjectRecord, "id" | "title" | "summary" | "updatedAt">;
    return callCapability<{ cards: Card[] }>(PROJECT_CAPABILITIES.goalList, { ...filter, cards: true });
  },

  listGoals(filter?: {
    state?: ProjectState;
    role?: ProjectRole;
    scope?: ProjectListScope;
    memberId?: string;
    limit?: number;
  }): Promise<{ goals: ProjectRecord[]; teamMembers?: TeamMemberSummary[] }> {
    return callCapability<{ goals: ProjectRecord[]; teamMembers?: TeamMemberSummary[] }>(
      PROJECT_CAPABILITIES.goalList,
      filter ?? {},
    );
  },

  getGoal(projectId: string, scheduleZone?: string): Promise<ProjectRecord> {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalGet, { projectId, scheduleZone });
  },

  createGoal(input: {
    title: string;
    summary?: string;
    plan?: ProjectRecord["plan"];
    deadlineAt?: string;
    participants?: Array<{ userId: string; role: ProjectRole; responsibility?: string }>;
    bindings?: Array<{ resource: ResourceRef; bindingRole: GoalBindingRole; title?: string; pinnedRevision?: string; pinnedNativeRevision?: number }>;
    createPrimaryDecision?: boolean;
    primaryDecisionQuestion?: string;
  }): Promise<ProjectRecord> {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalCreate, input);
  },

  updateGoal(input: {
    projectId: string;
    title?: string;
    summary?: string | null;
    plan?: ProjectRecord["plan"];
    deadlineAt?: string | null;
    state?: "active" | "cancelled";
    expectedVersion?: number;
  }): Promise<ProjectRecord> {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalUpdate, input);
  },

  setParticipants(projectId: string, participants: Array<{ userId: string; role: ProjectRole; responsibility?: string }>): Promise<ProjectRecord> {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalParticipantsSet, { projectId, participants });
  },

  bindResource(input: {
    projectId: string;
    communication?: NonNullable<GoalBinding["communication"]>["anchor"];
    resource: ResourceRef;
    bindingRole: GoalBindingRole;
    title?: string;
    pinnedRevision?: string;
    pinnedNativeRevision?: number;
  }): Promise<GoalBinding> {
    return callCapability<GoalBinding>(PROJECT_CAPABILITIES.goalBind, input);
  },

  unbindResource(projectId: string, resource: ResourceRef, bindingId?: string): Promise<{ removed: boolean }> {
    return callCapability<{ removed: boolean }>(PROJECT_CAPABILITIES.goalUnbind, { projectId, resource, bindingId });
  },

  transfer(projectId: string, newOwnerId: string, expectedVersion: number) {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalTransfer, { projectId, newOwnerId, expectedVersion });
  },

  remove(projectId: string, expectedVersion: number) {
    return callCapability<{ id: string }>(PROJECT_CAPABILITIES.goalRemove, { projectId, expectedVersion });
  },

  archiveGoal(projectId: string, note?: string): Promise<ProjectRecord> {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalArchive, {
      projectId,
      ...(note ? { note } : {}),
    });
  },

  reopenGoal(projectId: string, reason?: string): Promise<ProjectRecord> {
    return callCapability<ProjectRecord>(PROJECT_CAPABILITIES.goalReopen, {
      projectId,
      ...(reason ? { reason } : {}),
    });
  },

  runAdvisor(projectId: string): Promise<{ created: GoalAdvisorFinding[]; findings: GoalAdvisorFinding[] }> {
    return callCapability<{ created: GoalAdvisorFinding[]; findings: GoalAdvisorFinding[] }>(
      PROJECT_CAPABILITIES.advisorRun,
      { projectId },
    );
  },

  listFindings(projectId: string, status?: GoalAdvisorStatus): Promise<{ findings: GoalAdvisorFinding[] }> {
    return callCapability<{ findings: GoalAdvisorFinding[] }>(PROJECT_CAPABILITIES.advisorFindingsList, {
      projectId,
      ...(status ? { status } : {}),
    });
  },

  updateFindingStatus(projectId: string, findingId: string, status: GoalAdvisorStatus): Promise<GoalAdvisorFinding> {
    return callCapability<GoalAdvisorFinding>(PROJECT_CAPABILITIES.advisorFindingUpdate, {
      projectId,
      findingId,
      status,
    });
  },

  createWatch(input: {
    projectId: string;
    decisionId?: string;
    kind: GoalWatchKind;
    target: Record<string, unknown>;
    conditionSummary: string;
  }): Promise<GoalWatch> {
    return callCapability<GoalWatch>(PROJECT_CAPABILITIES.watchCreate, input);
  },

  listWatches(projectId: string, status?: GoalWatchStatus): Promise<{ watches: GoalWatch[] }> {
    return callCapability<{ watches: GoalWatch[] }>(PROJECT_CAPABILITIES.watchList, {
      projectId,
      ...(status ? { status } : {}),
    });
  },

  evaluateWatches(projectId: string): Promise<{ evaluated: number; triggered: GoalWatch[] }> {
    return callCapability<{ evaluated: number; triggered: GoalWatch[] }>(
      PROJECT_CAPABILITIES.watchEvaluate,
      { projectId },
    );
  },

  dismissWatch(projectId: string, watchId: string): Promise<GoalWatch> {
    return callCapability<GoalWatch>(PROJECT_CAPABILITIES.watchDismiss, { projectId, watchId });
  },

  generateReport(input: {
    projectId: string;
    format: GoalReportFormat;
    title?: string;
    audience?: string;
    prompt?: string;
    companionReportIds?: string[];
  }): Promise<GoalReportArtifact> {
    return callCapability<GoalReportArtifact>(PROJECT_CAPABILITIES.reportGenerate, input);
  },

  listReports(projectId: string): Promise<{ reports: GoalReportArtifact[] }> {
    return callCapability<{ reports: GoalReportArtifact[] }>(PROJECT_CAPABILITIES.reportList, { projectId });
  },

  listShares(projectId: string): Promise<{ ownerId: string; grants: GoalShareGrantView[] }> {
    return callCapability<{ ownerId: string; grants: GoalShareGrantView[] }>(
      PROJECT_CAPABILITIES.goalShareList,
      { projectId },
    );
  },

  grantShare(projectId: string, subject: Subject, role: Role): Promise<{ goal: ProjectRecord; grants: GoalShareGrantView[] }> {
    return callCapability<{ goal: ProjectRecord; grants: GoalShareGrantView[] }>(
      PROJECT_CAPABILITIES.goalShareGrant,
      { projectId, subject, role },
    );
  },

  revokeShare(projectId: string, subject: Subject): Promise<{ goal: ProjectRecord; grants: GoalShareGrantView[] }> {
    return callCapability<{ goal: ProjectRecord; grants: GoalShareGrantView[] }>(
      PROJECT_CAPABILITIES.goalShareRevoke,
      { projectId, subject },
    );
  },

  startApproval(input: {
    projectId: string;
    templateId: string;
    title?: string;
    formValues: Record<string, unknown>;
    attachments?: Array<{ fileId: string; name?: string; versionNumber?: number }>;
    copyToUserIds?: string[];
  }): Promise<{ approval: Record<string, unknown>; binding: GoalBinding }> {
    return callCapability<{ approval: Record<string, unknown>; binding: GoalBinding }>(
      PROJECT_CAPABILITIES.goalApprovalStart,
      input,
    );
  },
};
