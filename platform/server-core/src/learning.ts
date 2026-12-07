import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  LearningApprovalStep, LearningAudience, LearningCaptureContent, LearningCaptureMode, LearningOutcome,
  LearningSensitivityTag, LearningTimings,
} from "@open-workspace/core/learning";
import { token } from "./module.ts";

/*
 * Thin cross-module ports for BP54 (Learning Data for Organization's Own Models).
 *
 * Modules such as `copilot`, `knowledge`, `office`, and future `approvals` import only these
 * server-core tokens without ever cross-importing `modules/models` or `modules/drive`.
 */

export interface RecordAiOutcomeInput {
  app: string;
  outcome: Extract<LearningOutcome, "accepted" | "edited" | "rejected" | "retried">;
  modelId?: string;
  provider?: string;
  capabilityIds?: string[];
  objectTypes?: string[];
  timings?: Partial<LearningTimings>;
  audience?: LearningAudience;
  sourceResourceType?: string;
  sourceResourceId?: string;
  sensitivityLabels?: LearningSensitivityTag[];
  /** Only stored when content capture is enabled for the caller's department & app and user has not opted out. */
  content?: LearningCaptureContent;
}

export interface RecordTrajectoryInput {
  app: string;
  outcome: LearningOutcome;
  modelId?: string;
  provider?: string;
  capabilityIds: string[];
  objectTypes: string[];
  approvals?: LearningApprovalStep[];
  timings?: Partial<LearningTimings>;
  audience?: LearningAudience;
  sourceResourceType?: string;
  sourceResourceId?: string;
  sensitivityLabels?: LearningSensitivityTag[];
  /** Only stored when content capture is enabled for the caller's department & app and user has not opted out. */
  content?: LearningCaptureContent;
}

export interface RecordCaptureResult {
  captured: boolean;
  id?: string;
  captureMode?: LearningCaptureMode;
  reason?: "disabled" | "opted_out" | "erased";
}

/** Provided by `modules/models` so other modules can push structure-only or opt-in learning signals. */
export interface LearningCapturePort {
  recordAiOutcome(context: ExecutionContext, input: RecordAiOutcomeInput): Promise<RecordCaptureResult>;
  recordTrajectory(context: ExecutionContext, input: RecordTrajectoryInput): Promise<RecordCaptureResult>;
  markSourceDeleted(workspace: string, resourceType: string, resourceId: string): Promise<number>;
  /** Deletes one linked capture row and any derived unexported release samples (BP69 X.6 feedback deletion). */
  deleteCapture?(workspace: string, captureId: string): Promise<{ captureDeleted: boolean; samplesRemoved: number }>;
  /** Checks whether BP54 layered content capture is currently enabled for `(workspace, userId, app)` without opt-out or erasure. */
  canStoreContent?(workspace: string, userId: string, app: string): Promise<boolean>;
  /** Returns true when `userId` already recorded a learning capture (e.g. edit/discard/accept) for `sourceResourceId` (BP69 X.1 Level 3 suppression). */
  hasSignalForSource?(workspace: string, userId: string, sourceResourceId: string): Promise<boolean>;
  /** Redacts PII, directory names, ontology terms, and secrets from text using BP54 de-identification before storing or replaying (BP69 X.6). */
  redactText?(workspace: string, text: string): Promise<string>;
}

export const LEARNING_CAPTURE = token<LearningCapturePort>(
  "models.learning-capture",
  "records structure-only and opt-in learning signals for the organization's own models",
  "on-use",
);

export interface CitedQaCandidate {
  id: string;
  question: string;
  answer: string;
  departmentId?: string;
  contributorIds?: string[];
  audience: LearningAudience;
  citations: { resourceType: string; resourceId: string; quote: string }[];
  sourceResourceType: string;
  sourceResourceId: string;
  createdAt: number;
}

/** Provided by `modules/knowledge` so `modules/models` knows the active ontology version, entity types, and org-wide cited Q&A candidates. */
export interface OntologyInfoPort {
  activeVersion(workspace: string): Promise<{ version: number; types: string[] }>;
  citedQaCandidates?(context: ExecutionContext, options?: { departments?: readonly string[]; limit?: number }): Promise<CitedQaCandidate[]>;
}

export const ONTOLOGY_INFO = token<OntologyInfoPort>(
  "knowledge.ontology-info",
  "reads active ontology version, entity types and org-wide cited Q&A passages",
  "on-use",
);

export interface OrgStyleTemplateCandidate {
  id: string;
  title: string;
  description: string;
  category: string;
  kind: string;
  preview: string;
  sourceFileId?: string;
  updatedAt: number;
}

/** Bound by the server entry to check BP30 sensitivity labels, resource deletions, folder ancestry, org-wide access, and org templates without cross-module imports. */
export interface LearningGovernancePort {
  /** Returns true when the referenced source resource (or any Drive ancestor folder) has been deleted or trashed since capture. */
  isSourceDeleted(workspace: string, resourceType: string, resourceId: string): Promise<boolean>;
  /** Returns `[fileId, ...ancestorFolderIds]` for a Drive file so BP21 folder-level legal holds are enforced. */
  fileAncestors?(workspace: string, fileId: string): Promise<string[]>;
  /** Returns true only when a Drive file (or an ancestor folder) has an active org-wide (`members`) read grant. */
  isFileOrgWide?(workspace: string, fileId: string): Promise<boolean>;
  /** Returns the owning user ID of a Drive file so contributor provenance and erasure apply to Knowledge Graph candidates. */
  fileOwner?(workspace: string, fileId: string): Promise<string | undefined>;
  /** Returns BP30 sensitivity labels attached to a Drive file, marking restricted labels (noDownload / noExternalSharing / Confidential). */
  fileSensitivityLabels(workspace: string, fileId: string): Promise<LearningSensitivityTag[]>;
  /** Returns published organization-wide templates for `org_style` datasets. */
  listOrgTemplates(workspace: string): Promise<OrgStyleTemplateCandidate[]>;
}

export const LEARNING_GOVERNANCE = token<LearningGovernancePort>(
  "models.learning-governance",
  "checks BP30 sensitivity labels, deleted sources and organization templates for dataset builds",
  "on-use",
);

export interface S3ExportUploadInput {
  endpoint?: string;
  bucket: string;
  region?: string;
  prefix: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** True only when using the deployment's own S3 bucket & server-derived prefix; false for any custom endpoint or bucket. */
  useDeploymentCredentials?: boolean;
  /** Allows loopback endpoints only in testing mode. */
  testing?: boolean;
  files: { path: string; bytes: Uint8Array; contentType: string }[];
}

export interface S3ExportUploadResult {
  location: string;
  uploadedFiles: string[];
}

/** Bound by the server entry using `connectors/storage` so `modules/models` can deliver exports to S3-compatible buckets cleanly. */
export interface LearningS3Uploader {
  upload(input: S3ExportUploadInput): Promise<S3ExportUploadResult>;
}

export const LEARNING_S3_UPLOADER = token<LearningS3Uploader>(
  "models.learning-s3-uploader",
  "delivers learning dataset packages to an S3-compatible bucket through connectors/storage",
  "on-use",
);
