import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ChatPlatformOutputLink,
  FeedbackChannel,
  FeedbackEvalCandidate,
  FeedbackLevel,
  FeedbackOutputKind,
  FeedbackReason,
  FeedbackRecord,
  FeedbackVerdict,
  ImplicitFeedbackSignal,
  RegisteredAiOutput,
} from "@open-workspace/core/ai-feedback";
import { token } from "./module.ts";

/*
 * Cross-module port for BP69 (Supplementary Requirement X: Feedback on Every AI Output).
 *
 * Modules such as `minutes`, `office`, `models`, and `identity` import only this server-core token
 * without ever cross-importing `modules/copilot`.
 */

export interface RegisterAiOutputInput {
  workspace: string;
  outputId: string;
  outputKind: FeedbackOutputKind;
  app?: string;
  useId?: string;
  taskId?: string;
  modelId?: string;
  skillId?: string;
  knowledgeSources?: readonly string[];
  releaseId?: string;
  processId?: string;
  processStep?: string;
  correlationId?: string;
  recipientUserId?: string;
  /** Optional output text; only retained redacted for snapshot capture when BP54 content capture allows. */
  outputText?: string;
}

export interface RecordImplicitSignalInput {
  outputId: string;
  signal: ImplicitFeedbackSignal;
  outputKind?: FeedbackOutputKind;
  channel?: FeedbackChannel;
  app?: string;
}

export interface SubmitFeedbackInput {
  outputId: string;
  verdict: FeedbackVerdict;
  reasons?: FeedbackReason[];
  note?: string;
  level?: FeedbackLevel;
  channel?: FeedbackChannel;
  outputKind?: FeedbackOutputKind;
  requestId?: string;
}

export interface LinkChatPlatformMessageInput {
  workspace: string;
  installationId: string;
  conversation: string;
  platformMessageId: string;
  outputId: string;
  outputKind: FeedbackOutputKind;
  runId?: string;
}

export interface RolloutFeedbackSummaryInput {
  releaseId: string;
  departmentIds?: readonly string[];
  since?: number;
}

export interface RolloutFeedbackSummary {
  suppressed: boolean;
  headcount: number;
  minimumGroupSize: number;
  totalCount: number | null;
  badCount: number | null;
  badRate: number | null;
}

export interface AcceptedEvalCasesFilter {
  useId?: string;
  taskId?: string;
  skillId?: string;
  processSlugs?: readonly string[];
  limit?: number;
}

export interface AcceptedFeedbackEvalCase extends FeedbackEvalCandidate {
  expectedGuidance?: string;
}

export interface NotifyResolvedFeedbackInput {
  releaseId: string;
  skillId?: string;
  taskId?: string;
  reasons?: readonly FeedbackReason[];
  summary: string;
}

export interface NotifyResolvedFeedbackResult {
  notifiedCount: number;
  resolvedFeedbackCount: number;
}

export interface AiFeedbackPort {
  registerOutput(input: RegisterAiOutputInput): Promise<RegisteredAiOutput>;
  /** Lists registered AI outputs sharing a correlation ID so late business outcomes (`Y.9`) attribute back to leading AI outputs. */
  listOutputsByCorrelation?(workspace: string, correlationId: string): Promise<RegisteredAiOutput[]>;
  recordImplicitSignal(context: ExecutionContext, input: RecordImplicitSignalInput): Promise<FeedbackRecord>;
  submitFeedback(context: ExecutionContext, input: SubmitFeedbackInput): Promise<FeedbackRecord>;
  /** Server-internal path invoked ONLY after chat-platform signature, AGP-060 speaker link, and message link verification. */
  submitVerifiedPlatformFeedback(
    context: ExecutionContext,
    input: SubmitFeedbackInput & { channel: FeedbackChannel },
  ): Promise<FeedbackRecord>;
  linkChatPlatformMessage(input: LinkChatPlatformMessageInput): Promise<ChatPlatformOutputLink>;
  resolveChatPlatformMessage(
    workspace: string,
    installationId: string,
    conversation: string,
    platformMessageId: string,
  ): Promise<ChatPlatformOutputLink | undefined>;
  rolloutFeedbackSummary(workspace: string, input: RolloutFeedbackSummaryInput): Promise<RolloutFeedbackSummary>;
  listAcceptedEvalCases(workspace: string, input?: AcceptedEvalCasesFilter): Promise<AcceptedFeedbackEvalCase[]>;
  notifyResolvedFeedback(context: ExecutionContext, input: NotifyResolvedFeedbackInput): Promise<NotifyResolvedFeedbackResult>;
  purgeUserFeedback(workspace: string, userId: string): Promise<{ feedbackDeleted: number; promptsDeleted: number; outputsDeleted: number }>;
}

export const AI_FEEDBACK_PORT = token<AiFeedbackPort>(
  "copilot.ai-feedback",
  "registers AI outputs, records explicit and implicit user feedback, links external chat replies, evaluates rollout guardrails, supplies accepted evaluation cases, sends aggregate fix notices, and purges erased user feedback",
  "on-use",
);
