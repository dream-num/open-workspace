import type { Role, Subject } from "@open-workspace/core/access";
import { callCapability } from "@open-workspace/client-core/capabilities";
import {
  DECISION_GOAL_CAPABILITIES,
  type DecisionGoalRecord,
  type DecisionGoalRole,
  type DecisionGoalState,
  type DecisionIdentitySnapshot,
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
} from "@open-workspace/core/decision-goals";
import type { ResourceRef } from "@open-workspace/core/resource";

export type DecisionGoalListScope = "all" | "mine" | "shared" | "team";

export interface TeamMemberSummary {
  id: string;
  name: string;
  email?: string;
  title?: string;
}

export const goalApi = {
  identityMe(): Promise<DecisionIdentitySnapshot> {
    return callCapability<DecisionIdentitySnapshot>(DECISION_GOAL_CAPABILITIES.identityMe, {});
  },

  listGoals(filter?: {
    state?: DecisionGoalState;
    role?: DecisionGoalRole;
    scope?: DecisionGoalListScope;
    memberId?: string;
    limit?: number;
  }): Promise<{ goals: DecisionGoalRecord[]; teamMembers?: TeamMemberSummary[] }> {
    return callCapability<{ goals: DecisionGoalRecord[]; teamMembers?: TeamMemberSummary[] }>(
      DECISION_GOAL_CAPABILITIES.goalList,
      filter ?? {},
    );
  },

  getGoal(goalId: string): Promise<DecisionGoalRecord> {
    return callCapability<DecisionGoalRecord>(DECISION_GOAL_CAPABILITIES.goalGet, { goalId });
  },

  createGoal(input: {
    title: string;
    summary?: string;
    deadlineAt?: string;
    participants?: Array<{ userId: string; role: DecisionGoalRole }>;
    bindings?: Array<{ resource: ResourceRef; bindingRole: GoalBindingRole; title?: string; pinnedRevision?: string; pinnedNativeRevision?: number }>;
    createPrimaryDecision?: boolean;
    primaryDecisionQuestion?: string;
  }): Promise<DecisionGoalRecord> {
    return callCapability<DecisionGoalRecord>(DECISION_GOAL_CAPABILITIES.goalCreate, input);
  },

  updateGoal(input: {
    goalId: string;
    title?: string;
    summary?: string | null;
    deadlineAt?: string | null;
    state?: "active" | "cancelled";
    expectedVersion?: number;
  }): Promise<DecisionGoalRecord> {
    return callCapability<DecisionGoalRecord>(DECISION_GOAL_CAPABILITIES.goalUpdate, input);
  },

  setParticipants(goalId: string, participants: Array<{ userId: string; role: DecisionGoalRole }>): Promise<DecisionGoalRecord> {
    return callCapability<DecisionGoalRecord>(DECISION_GOAL_CAPABILITIES.goalParticipantsSet, { goalId, participants });
  },

  bindResource(input: {
    goalId: string;
    resource: ResourceRef;
    bindingRole: GoalBindingRole;
    title?: string;
    pinnedRevision?: string;
    pinnedNativeRevision?: number;
  }): Promise<GoalBinding> {
    return callCapability<GoalBinding>(DECISION_GOAL_CAPABILITIES.goalBind, input);
  },

  unbindResource(goalId: string, resource: ResourceRef): Promise<{ removed: boolean }> {
    return callCapability<{ removed: boolean }>(DECISION_GOAL_CAPABILITIES.goalUnbind, { goalId, resource });
  },

  archiveGoal(goalId: string, note?: string): Promise<DecisionGoalRecord> {
    return callCapability<DecisionGoalRecord>(DECISION_GOAL_CAPABILITIES.goalArchive, {
      goalId,
      ...(note ? { note } : {}),
    });
  },

  reopenGoal(goalId: string, reason?: string): Promise<DecisionGoalRecord> {
    return callCapability<DecisionGoalRecord>(DECISION_GOAL_CAPABILITIES.goalReopen, {
      goalId,
      ...(reason ? { reason } : {}),
    });
  },

  runAdvisor(goalId: string): Promise<{ created: GoalAdvisorFinding[]; findings: GoalAdvisorFinding[] }> {
    return callCapability<{ created: GoalAdvisorFinding[]; findings: GoalAdvisorFinding[] }>(
      DECISION_GOAL_CAPABILITIES.advisorRun,
      { goalId },
    );
  },

  listFindings(goalId: string, status?: GoalAdvisorStatus): Promise<{ findings: GoalAdvisorFinding[] }> {
    return callCapability<{ findings: GoalAdvisorFinding[] }>(DECISION_GOAL_CAPABILITIES.advisorFindingsList, {
      goalId,
      ...(status ? { status } : {}),
    });
  },

  updateFindingStatus(goalId: string, findingId: string, status: GoalAdvisorStatus): Promise<GoalAdvisorFinding> {
    return callCapability<GoalAdvisorFinding>(DECISION_GOAL_CAPABILITIES.advisorFindingUpdate, {
      goalId,
      findingId,
      status,
    });
  },

  createWatch(input: {
    goalId: string;
    decisionId?: string;
    kind: GoalWatchKind;
    target: Record<string, unknown>;
    conditionSummary: string;
  }): Promise<GoalWatch> {
    return callCapability<GoalWatch>(DECISION_GOAL_CAPABILITIES.watchCreate, input);
  },

  listWatches(goalId: string, status?: GoalWatchStatus): Promise<{ watches: GoalWatch[] }> {
    return callCapability<{ watches: GoalWatch[] }>(DECISION_GOAL_CAPABILITIES.watchList, {
      goalId,
      ...(status ? { status } : {}),
    });
  },

  evaluateWatches(goalId?: string): Promise<{ evaluated: number; triggered: GoalWatch[] }> {
    return callCapability<{ evaluated: number; triggered: GoalWatch[] }>(
      DECISION_GOAL_CAPABILITIES.watchEvaluate,
      goalId ? { goalId } : {},
    );
  },

  dismissWatch(goalId: string, watchId: string): Promise<GoalWatch> {
    return callCapability<GoalWatch>(DECISION_GOAL_CAPABILITIES.watchDismiss, { goalId, watchId });
  },

  generateReport(input: {
    goalId: string;
    format: GoalReportFormat;
    title?: string;
    audience?: string;
    prompt?: string;
    companionReportIds?: string[];
  }): Promise<GoalReportArtifact> {
    return callCapability<GoalReportArtifact>(DECISION_GOAL_CAPABILITIES.reportGenerate, input);
  },

  listReports(goalId: string): Promise<{ reports: GoalReportArtifact[] }> {
    return callCapability<{ reports: GoalReportArtifact[] }>(DECISION_GOAL_CAPABILITIES.reportList, { goalId });
  },

  listShares(goalId: string): Promise<{ ownerId: string; grants: GoalShareGrantView[] }> {
    return callCapability<{ ownerId: string; grants: GoalShareGrantView[] }>(
      DECISION_GOAL_CAPABILITIES.goalShareList,
      { goalId },
    );
  },

  grantShare(goalId: string, subject: Subject, role: Role): Promise<{ goal: DecisionGoalRecord; grants: GoalShareGrantView[] }> {
    return callCapability<{ goal: DecisionGoalRecord; grants: GoalShareGrantView[] }>(
      DECISION_GOAL_CAPABILITIES.goalShareGrant,
      { goalId, subject, role },
    );
  },

  revokeShare(goalId: string, subject: Subject): Promise<{ goal: DecisionGoalRecord; grants: GoalShareGrantView[] }> {
    return callCapability<{ goal: DecisionGoalRecord; grants: GoalShareGrantView[] }>(
      DECISION_GOAL_CAPABILITIES.goalShareRevoke,
      { goalId, subject },
    );
  },

  startApproval(input: {
    goalId: string;
    templateId: string;
    title?: string;
    formValues: Record<string, unknown>;
    attachments?: Array<{ fileId: string; name?: string; versionNumber?: number }>;
    copyToUserIds?: string[];
  }): Promise<{ approval: Record<string, unknown>; binding: GoalBinding }> {
    return callCapability<{ approval: Record<string, unknown>; binding: GoalBinding }>(
      DECISION_GOAL_CAPABILITIES.goalApprovalStart,
      input,
    );
  },
};
