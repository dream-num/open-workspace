import type { ProjectMaterials } from "@open-workspace/projects-server/material-repository";
import { postgresProjectMaterials, sqliteProjectMaterials } from "./projects.ts";
import type { RtcRepository } from "@open-workspace/rtc-server/repository";
import { postgresRtc } from "./postgres/rtc.ts";
import { sqliteRtc } from "./sqlite/rtc.ts";
import type { KnowledgeRepository } from "@open-workspace/knowledge-server/repository";
import { postgresKnowledge } from "./postgres/knowledge.ts";
import { sqliteKnowledge } from "./sqlite/knowledge.ts";
import { sqliteMeet } from "./sqlite/meet.ts";
import { postgresMeet } from "./postgres/meet.ts";
import type { MeetRepository } from "@open-workspace/meet-server/repository";
import type { AccessRepository } from "@open-workspace/authorization-server/repository";
import type { DecisionRightsRepository } from "@open-workspace/authorization-server/decision-rights-repository";
import { postgresDecisionRights, sqliteDecisionRights } from "./authorization-decision-rights.ts";
import type { ProjectInitiationPolicyRepository } from "@open-workspace/authorization-server/goal-policy-repository";
import { postgresProjectInitiationPolicy, sqliteProjectInitiationPolicy } from "./authorization-goal-policy.ts";
import type { ApprovalsRepository } from "@open-workspace/approvals-server/repository";
import type { ProjectRecordsRepository } from "@open-workspace/projects-server/repository";
import type { DecisionEvidenceRepository } from "@open-workspace/projects-server/evidence-repository";
import type { DecisionStancesRepository } from "@open-workspace/projects-server/stance-repository";
import { postgresDecisionStances, sqliteDecisionStances } from "./project-stances.ts";
import type { DecisionBriefsRepository } from "@open-workspace/projects-server/brief-repository";
import { postgresDecisionBriefs, sqliteDecisionBriefs } from "./project-briefs.ts";
import type { ProjectGovernanceRepository } from "@open-workspace/projects-server/governance-repository";
import { postgresProjectGovernance, sqliteProjectGovernance } from "./project-governance.ts";
import type { DecisionTimeRepository } from "@open-workspace/projects-server/time-service";
import { postgresDecisionTime, sqliteDecisionTime } from "./project-time.ts";
import type { ProjectPoliciesRepository } from "@open-workspace/projects-server/policy-repository";
import { postgresProjectPolicies, sqliteProjectPolicies } from "./project-policies.ts";
import type { ProjectsRepository } from "@open-workspace/projects-server/project-repository";
import { postgresProjects, sqliteProjects } from "./project-store.ts";
import type { CrossSystemOutcomesRepository } from "@open-workspace/server-core/outcomes-stages";
import { postgresCrossSystemOutcomes, sqliteCrossSystemOutcomes } from "./cross-system-outcomes.ts";
import type { CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import { postgresCrossSystemTraces, sqliteCrossSystemTraces } from "./cross-system-traces.ts";
import type { OutsideHealthTelemetryRepository } from "@open-workspace/server-core/outside-health-telemetry";
import { postgresOutsideHealthTelemetry, sqliteOutsideHealthTelemetry } from "./outside-health-telemetry.ts";
import type { ProcessStandardsRepository } from "@open-workspace/server-core/process-standards";
import { postgresProcessStandards, sqliteProcessStandards } from "./process-standards.ts";
import type { EvidenceExtractionRepository } from "@open-workspace/server-core/evidence-extraction";
import { postgresEvidenceExtraction, sqliteEvidenceExtraction } from "./evidence-extraction.ts";
import type { FeatureSuitesRepository } from "@open-workspace/server-core/feature-suites";
import { postgresFeatureSuites, sqliteFeatureSuites } from "./feature-suites.ts";
import type { ProductFeedbackRepository } from "@open-workspace/server-core/product-feedback";
import { postgresProductFeedback, sqliteProductFeedback } from "./product-feedback.ts";
import type { AutomationRepository } from "@open-workspace/automation-server/repository";
import type { CalendarRepository } from "@open-workspace/calendar-server/repository";
import type { CalendarCoexistenceRepository } from "@open-workspace/calendar-server/coexistence-repository";
import type { ContactsRepository } from "@open-workspace/contacts-server/repository";
import { postgresContacts } from "./postgres/contacts.ts";
import { sqliteContacts } from "./sqlite/contacts.ts";
import type { TodoRepository } from "@open-workspace/todos-server/repository";
import type { MailRepository } from "@open-workspace/mail-server/repository";
import type { RegionRepository } from "@open-workspace/region-server/repository";
import type { ChatRepository } from "@open-workspace/chat-server/repository";
import type { CopilotRepository } from "@open-workspace/copilot-server/repository";
import type { AiFeedbackRepository } from "@open-workspace/copilot-server/feedback-repository";
import type { FilesRepository } from "@open-workspace/drive-server/repository";
import type { FormsRepository } from "@open-workspace/forms-server/repository";
import type { AccountsRepository } from "@open-workspace/identity-server/repository";
import type { AppsRepository } from "@open-workspace/identity-server/apps-repository";
import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import type { PlatformScheduleRepository } from "@open-workspace/identity-server/chat-platform-schedules-repository";
import type { ChatPlatformRepository } from "@open-workspace/identity-server/chat-platform-repository";
import type { ChatTargetRepository } from "@open-workspace/identity-server/chat-targets-repository";
import { postgresPlatformGrants } from "./postgres/chat-platform-grants.ts";
import { postgresPlatformSchedules } from "./postgres/chat-platform-schedules.ts";
import { postgresChatPlatforms } from "./postgres/chat-platforms.ts";
import { postgresChatTargets } from "./postgres/chat-targets.ts";
import { sqlitePlatformGrants } from "./sqlite/chat-platform-grants.ts";
import { sqlitePlatformSchedules } from "./sqlite/chat-platform-schedules.ts";
import { sqliteChatPlatforms } from "./sqlite/chat-platforms.ts";
import { sqliteChatTargets } from "./sqlite/chat-targets.ts";
import type { OrganizationRepository } from "@open-workspace/organization-server/repository";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import type { ModelsRepository } from "@open-workspace/models-server/repository";
import type { LearningRepository } from "@open-workspace/models-server/learning-repository";
import type { ProcessOpsRepository } from "@open-workspace/models-server/process-ops-repository";
import type { AiDisclosureRepository } from "@open-workspace/models-server/disclosure-repository";
import type { SitesRepository } from "@open-workspace/sites-server/repository";
import type { TranslationRepository } from "@open-workspace/translation-server/repository";
import type { MeetingSummaryRepository } from "@open-workspace/minutes-server/repository";
import { sqliteMeetingSummaries } from "./sqlite/minutes.ts";
import { postgresMeetingSummaries } from "./postgres/minutes.ts";
import type { TranscriptRepository } from "@open-workspace/transcription-server/repository";
import { sqliteTranscripts } from "./sqlite/transcription.ts";
import { postgresTranscripts } from "./postgres/transcription.ts";
import type { RecordingRepository } from "@open-workspace/recording-server/repository";
import type { OfficeRepository } from "@open-workspace/office-server/repository";
import type { GlossaryRepository } from "@open-workspace/server-core/glossaries";
import type { SetupRepository } from "@open-workspace/server-core/setup";
import type { DataExportRepository } from "@open-workspace/server-core/data-export";
import type { ExportImportRepository } from "@open-workspace/server-core/export-import/repository";
import type { SecurityAlertRepository } from "@open-workspace/server-core/security-alerts";
import type { AiopsRepository } from "@open-workspace/server-core/aiops";
import type { RetentionRepository } from "@open-workspace/server-core/retention/repository";
import type { PendingChangesRepository } from "@open-workspace/server-core/pending-changes";
import type { StorageQuotaRepository } from "@open-workspace/server-core/storage-quota/repository";
import type { LanguagePackRepository } from "@open-workspace/server-core/language-packs";
import type { EmbedRepository } from "@open-workspace/server-core/embedding";
import type { NotificationsRepository } from "@open-workspace/notifications-server/repository";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { ConfigRepository } from "@open-workspace/server-core/config/repository";
import type { OutboxRepository } from "@open-workspace/server-core/events/repository";
import type { SubscriptionRepository } from "@open-workspace/server-core/subscriptions/repository";
import type { ClusterRepository } from "@open-workspace/server-core/cluster/repository";
import type { IdempotencyRepository } from "@open-workspace/server-core/idempotency";
import type { RequestRepository } from "@open-workspace/server-core/requests/repository";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import { postgresAccounts } from "./postgres/accounts.ts";
import { postgresBrowsers } from "./postgres/browsers.ts";
import { postgresScim } from "./postgres/scim.ts";
import { postgresSso } from "./postgres/sso.ts";
import { postgresApps } from "./postgres/apps.ts";
import { postgresDelegations } from "./postgres/delegations.ts";
import { postgresAccess } from "./postgres/access.ts";
import { postgresApprovals } from "./postgres/approvals.ts";
import { postgresProjectRecords } from "./postgres/project-records.ts";
import { postgresDecisionEvidence, sqliteDecisionEvidence } from "./project-evidence.ts";
import { postgresAutomation } from "./postgres/automation.ts";
import { postgresChat } from "./postgres/chat.ts";
import { postgresCollaboration } from "./postgres/collaboration.ts";
import { postgresConfig } from "./postgres/config.ts";
import { postgresCopilot } from "./postgres/copilot.ts";
import { postgresAiFeedback } from "./postgres/ai-feedback.ts";
import { openPostgres } from "./postgres/database.ts";
import { postgresCalendar } from "./postgres/calendar.ts";
import { postgresCalendarCoexistence } from "./postgres/calendar-coexistence.ts";
import { postgresTodos } from "./postgres/todos.ts";
import { postgresMail } from "./postgres/mail.ts";
import { postgresRegions } from "./postgres/region.ts";
import { postgresGlossaries } from "./postgres/glossaries.ts";
import { postgresSetup } from "./postgres/setup.ts";
import { postgresDataExports } from "./postgres/data-export.ts";
import { postgresExportImports } from "./postgres/export-import.ts";
import { postgresSecurityAlerts } from "./postgres/security-alerts.ts";
import { postgresAiops } from "./postgres/aiops.ts";
import { postgresRetention } from "./postgres/retention.ts";
import { postgresPendingChanges } from "./postgres/pending-changes.ts";
import { postgresStorageQuota } from "./postgres/storage-quota.ts";
import { postgresLanguagePacks } from "./postgres/language-packs.ts";
import { postgresEmbedding } from "./postgres/embedding.ts";
import { postgresFiles } from "./postgres/files.ts";
import { postgresForms } from "./postgres/forms.ts";
import { postgresModels } from "./postgres/models.ts";
import { postgresLearning } from "./postgres/learning.ts";
import { postgresProcessOps } from "./postgres/process-ops.ts";
import { postgresAiDisclosure } from "./postgres/ai-disclosure.ts";
import { postgresNotifications } from "./postgres/notifications.ts";
import { postgresOrganization } from "./postgres/organization.ts";
import { postgresSites } from "./postgres/sites.ts";
import { postgresOffice } from "./postgres/office.ts";
import { postgresSubscriptions } from "./postgres/subscriptions.ts";
import { postgresCluster } from "./postgres/cluster.ts";
import { postgresTranslations } from "./postgres/translation.ts";
import { postgresRecordings } from "./postgres/recording.ts";
import { postgresAudit, postgresIdempotency, postgresOutbox, postgresRequests, postgresTasks } from "./postgres/work.ts";
import type { CollaborationObjects } from "./objects.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { sqliteAccounts } from "./sqlite/accounts.ts";
import { sqliteBrowsers } from "./sqlite/browsers.ts";
import { sqliteScim } from "./sqlite/scim.ts";
import { sqliteSso } from "./sqlite/sso.ts";
import { sqliteApps } from "./sqlite/apps.ts";
import { sqliteDelegations } from "./sqlite/delegations.ts";
import { sqliteAccess } from "./sqlite/access.ts";
import { sqliteApprovals } from "./sqlite/approvals.ts";
import { sqliteProjectRecords } from "./sqlite/project-records.ts";
import { sqliteAutomation } from "./sqlite/automation.ts";
import { sqliteChat } from "./sqlite/chat.ts";
import { sqliteCollaboration } from "./sqlite/collaboration.ts";
import { sqliteConfig } from "./sqlite/config.ts";
import { sqliteCopilot } from "./sqlite/copilot.ts";
import { sqliteAiFeedback } from "./sqlite/ai-feedback.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteCalendar } from "./sqlite/calendar.ts";
import { sqliteCalendarCoexistence } from "./sqlite/calendar-coexistence.ts";
import { sqliteTodos } from "./sqlite/todos.ts";
import { sqliteMail } from "./sqlite/mail.ts";
import { sqliteRegions } from "./sqlite/region.ts";
import { sqliteGlossaries } from "./sqlite/glossaries.ts";
import { sqliteSetup } from "./sqlite/setup.ts";
import { sqliteDataExports } from "./sqlite/data-export.ts";
import { sqliteExportImports } from "./sqlite/export-import.ts";
import { sqliteSecurityAlerts } from "./sqlite/security-alerts.ts";
import { sqliteAiops } from "./sqlite/aiops.ts";
import { sqliteRetention } from "./sqlite/retention.ts";
import { sqlitePendingChanges } from "./sqlite/pending-changes.ts";
import { sqliteStorageQuota } from "./sqlite/storage-quota.ts";
import { sqliteLanguagePacks } from "./sqlite/language-packs.ts";
import { sqliteEmbedding } from "./sqlite/embedding.ts";
import { sqliteFiles } from "./sqlite/files.ts";
import { sqliteForms } from "./sqlite/forms.ts";
import { sqliteModels } from "./sqlite/models.ts";
import { sqliteLearning } from "./sqlite/learning.ts";
import { sqliteProcessOps } from "./sqlite/process-ops.ts";
import { sqliteAiDisclosure } from "./sqlite/ai-disclosure.ts";
import { sqliteNotifications } from "./sqlite/notifications.ts";
import { sqliteOrganization } from "./sqlite/organization.ts";
import { sqliteSites } from "./sqlite/sites.ts";
import { sqliteOffice } from "./sqlite/office.ts";
import { sqliteSubscriptions } from "./sqlite/subscriptions.ts";
import { sqliteCluster } from "./sqlite/cluster.ts";
import { sqliteTranslations } from "./sqlite/translation.ts";
import { sqliteRecordings } from "./sqlite/recording.ts";
import { sqliteAudit, sqliteIdempotency, sqliteOutbox, sqliteRequests, sqliteTasks } from "./sqlite/work.ts";
import { sqliteOperations } from "./sqlite/operations.ts";
import { postgresOperations } from "./postgres/operations.ts";
import type { OperationsStore } from "./schema/operations.ts";

/*
 * The database a deployment chose (decision 0004), with the answer to every module's repository interface and the
 * Univer Server SDK's adapters for the same database. The server entry binds them; nothing else knows which
 * database it is.
 */

export type { CollaborationObjects } from "./objects.ts";
export type DatabaseKind = "sqlite" | "postgres";
export const databaseKinds: readonly DatabaseKind[] = ["sqlite", "postgres"];

export interface WorkspaceDatabase {
  readonly kind: DatabaseKind;
  files: FilesRepository;
  embedding: EmbedRepository;
  glossaries: GlossaryRepository;
  /** The states of each organization's steps of the first set-up (FR1). */
  setup: SetupRepository;
  /** Organization data export jobs and their archive metadata (BP18, ADP-050). */
  dataExports: DataExportRepository;
  /** File-based export import dry-run previews, queued jobs and per-item reports (BP53, migration 580). */
  exportImports: ExportImportRepository;
  /** Organization security alerts and triage decisions (BP16, Alert Center). */
  securityAlerts: SecurityAlertRepository;
  /** AIOps correlated incidents, runbook stats, daily patrol runs, and emergency stop state (BP63, migrations 660-664). */
  aiops: AiopsRepository;
  /** Organization retention rules and legal holds (BP21, migration 450). */
  retention: RetentionRepository;
  /** Unified pending changes, prompt-injection flags, and direct secretary edits (BP60, migrations 645-647). */
  pendingChanges: PendingChangesRepository;
  /** Organization pooled storage quotas, per-user/shared-drive limits and app usage snapshots (BP26, migration 535). */
  storageQuota: StorageQuotaRepository;
  /** The organizations' published language packs (G3.2). */
  languagePacks: LanguagePackRepository;
  knowledge: KnowledgeRepository;
  meet: MeetRepository;
  accounts: AccountsRepository;
  apps: AppsRepository;
  platformGrants: PlatformGrantRepository;
  platformSchedules: PlatformScheduleRepository;
  chatPlatforms: ChatPlatformRepository;
  chatTargets: ChatTargetRepository;
  organization: OrganizationRepository;
  approvals: ApprovalsRepository;
  /** Working decisions, versioned options, pinned materials, actions, source links and proposals (BP73). */
  projectRecords: ProjectRecordsRepository;
  /** Bitemporal decision evidence items, PROV-O lineage, and E.2 recommendation adoption labels (BP89). */
  decisionEvidence: DecisionEvidenceRepository;
  /** Decision stance proposals, bitemporal stated stances, and consulted-only reminders (BP90). */
  decisionStances: DecisionStancesRepository;
  /** Decision briefs, bitemporal rationale history, and structured conditions (BP75, migrations 780–781). */
  decisionBriefs: DecisionBriefsRepository;
  /** Decision types, post-decision reviews, and retention/legal holds with pinned materials (BP76, migrations 785–787). */
  projectsGovernance: ProjectGovernanceRepository;
  /** Lightweight decision time metadata: deadlines, option closing times, validity windows, supersession, and alert claims (BP83-Lite, migration 815). */
  decisionTime: DecisionTimeRepository;
  /** Policies in force, decision policy pins/exceptions, and per-user opened policy versions (BP84-Lite, migrations 820–821). */
  projectPolicies: ProjectPoliciesRepository;
  /** Projects, participants, resource bindings, advisor findings, watches, and goal reports (ADR 0117, migrations 854–855). */
  projects: ProjectsRepository;
  projectMaterials: ProjectMaterials;
  /** Forward-only evidence extraction places, runs, and batched Part K owner attention records (BP92, migrations 795–796). */
  evidenceExtraction: EvidenceExtractionRepository;
  /** Per-workspace Feature Suites ON/OFF overrides (BP93, migration 801). */
  featureSuites: FeatureSuitesRepository;
  /** Member-submitted product feedback issues with optional edited screenshots (BP82, migration 825). */
  productFeedback: ProductFeedbackRepository;
  /** Separated process stage timings, graded outside outcomes, and bitemporal decision outcome steps (BP77, migrations 725-727). */
  crossSystemOutcomes: CrossSystemOutcomesRepository;
  /** Cross-system W3C trace spans, payload-free external record references, and declared process drivers (BP78, migrations 790–791). */
  crossSystemTraces: CrossSystemTracesRepository;
  /** Outside connection health, per-connection circuit breakers, held runs, and optional OTel GenAI telemetry for outside agents (BP79, migrations 805–806). */
  outsideHealthTelemetry: OutsideHealthTelemetryRepository;
  /** OCEL 2.0 / XES / BPMN 2.0 import receipts and imported process cases (BP80, migrations 810–811). */
  processStandards: ProcessStandardsRepository;
  automation: AutomationRepository;
  /** Business calendars and their versions (G4). */
  calendar: CalendarRepository;
  /** External calendar providers, member external accounts, and minimal busy-span cache (BP81, migrations 710–711). */
  calendarCoexistence: CalendarCoexistenceRepository;
  /** Lists and to-dos (L2). */
  contacts: ContactsRepository;
  todos: TodoRepository;
  /** People's and shared mailboxes and sends (E2); the mail is its provider's. */
  mail: MailRepository;
  /** The regions the operator registered, each organization's region and the moves between regions (G9). */
  region: RegionRepository;
  /** Who has been given what on each file, the files' settings, and each person's marks are the files' (W5). */
  access: AccessRepository;
  /** Unified authorization decision-rights rules, agent delegations, and atomic daily caps (BP74, migrations 720–721). */
  decisionRights: DecisionRightsRepository;
  /** Unified authorization Project initiation policy (everyone vs scoped groups/departments/users; ADR 0117, migration 853). */
  projectInitiationPolicy: ProjectInitiationPolicyRepository;
  /** Connections to model providers, their models, each organization's uses and usage (A1). */
  models: ModelsRepository;
  /** Learning capture policies, captures, datasets, releases, exports, erasures, evaluations and rollouts (BP54). */
  learning: LearningRepository;
  /** AI configuration releases, sandbox replays, rollouts, call traces, tasks, processes, learning proposals, consent acks and trained assets (BP59). */
  processOps: ProcessOpsRepository;
  /** AI-generated content disclosure policies, provenance audit records, own-view preferences, and editor text marks (BP65). */
  aiDisclosure: AiDisclosureRepository;
  /** Conversations, their members and the index of messages (M1); the messages are the homeserver's. */
  chat: ChatRepository;
  /** The Sites' drafts, versions, releases and proposals (S1). */
  sites: SitesRepository;
  /** Forms bound 1:1 to smart tables, responses, anonymous HMAC dedup keys, public rate limits & challenges (BP56). */
  forms: FormsRepository;
  /** Translations of Chat messages kept for the next reader of the same language (A5). */
  translations: TranslationRepository;
  transcripts: TranscriptRepository;
  minutes: MeetingSummaryRepository;
  recordings: RecordingRepository;
  /** A document's own locale and the context of each export (G6). */
  office: OfficeRepository;
  rtc: RtcRepository;
  /** Copilot's conversations and their runs (C1). */
  copilot: CopilotRepository;
  /** AI output feedback records, Level 3 requests, prompt tracking, user preferences, output registry, and chat-platform links (BP69 Requirement X). */
  aiFeedback: AiFeedbackRepository;
  /** What each person is told, their choices per app and the phones push reaches (K3). */
  notifications: NotificationsRepository;
  config: ConfigRepository;
  /** The cluster's row, its roster of machines and its join tokens (N2). */
  cluster: ClusterRepository;
  /**
   * The platform's own stores: tasks, the outbox of events, the audit log, idempotency keys (decision 0021), and the
   * outside subscriptions the outbox is delivered to (X1).
   */
  work: {
    tasks: TaskRepository; outbox: OutboxRepository; audit: AuditRepository; idempotency: IdempotencyRepository; subscriptions: SubscriptionRepository;
    /** Requests for grants, confirmations, access and exceptions, and their decisions (AP3). */
    requests: RequestRepository;
  };
  /** The deployment's restores, and what a restore does to every session and subscription at once (EN3). */
  operations: OperationsStore;
  /**
   * Opened when first asked for, so that a server without the modules that use it makes nothing for it. With the
   * deployment's object store, the SDK keeps its files there, and on PostgreSQL the blocks of sheets (N1).
   */
  collaboration(objects?: CollaborationObjects): Promise<CollaborationStorage>;
  /** Answers once the database does, and fails when it does not within a few seconds: what readiness asks. */
  ping(): Promise<void>;
  /**
   * The connections to the primary as they are now, for metrics (N7): those open, those idle, the calls waiting for one,
   * and the most this process keeps. SQLite keeps no pool: none.
   */
  pool(): { open: number; idle: number; waiting: number; max: number } | undefined;
  close(): Promise<void>;
}

/** How long a ping waits for the database before it counts as not answering. */
const PING_TIMEOUT = 3_000;
function within<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`The database did not answer within ${milliseconds / 1000} s.`)), milliseconds); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * `directory` is the data directory, where SQLite keeps its files; `url` names the PostgreSQL. The steps of the
 * schema that have not run yet run now. For PostgreSQL in a cluster (N6): `replicaUrl` a read replica for the reads
 * that may be late, `pool` the connections this process keeps at most, `failoverWait` how long, in milliseconds, a
 * call waits for the primary while it fails over, and `self` this machine's id in the cluster's roster.
 */
export async function openWorkspaceDatabase(kind: DatabaseKind, options: {
  directory: string; url?: string; replicaUrl?: string; pool?: number; liveDelivery?: boolean; failoverWait?: number; self?: string;
}): Promise<WorkspaceDatabase> {
  if (kind === "postgres") {
    if (!options.url) throw new Error("PostgreSQL needs the address of its database.");
    const database = await openPostgres(options.url, workspaceMigrations, {
      ...(options.pool ? { max: options.pool } : {}), ...(options.liveDelivery ? { liveDelivery: true } : {}), ...(options.replicaUrl ? { replica: options.replicaUrl } : {}),
      ...(options.failoverWait !== undefined ? { failoverWait: options.failoverWait } : {}), ...(options.self ? { self: options.self } : {}),
    });
    let collaboration: ReturnType<typeof postgresCollaboration> | undefined;
    return {
      kind, platformGrants: postgresPlatformGrants(database), platformSchedules: postgresPlatformSchedules(database), chatPlatforms: postgresChatPlatforms(database), chatTargets: postgresChatTargets(database), embedding: postgresEmbedding(database), meet: postgresMeet(database), knowledge: postgresKnowledge(database), glossaries: postgresGlossaries(database), setup: postgresSetup(database), dataExports: postgresDataExports(database), exportImports: postgresExportImports(database), securityAlerts: postgresSecurityAlerts(database), aiops: postgresAiops(database), retention: postgresRetention(database), pendingChanges: postgresPendingChanges(database), storageQuota: postgresStorageQuota(database), languagePacks: postgresLanguagePacks(database), calendar: postgresCalendar(database), calendarCoexistence: postgresCalendarCoexistence(database), contacts: postgresContacts(database), todos: postgresTodos(database), mail: postgresMail(database), region: postgresRegions(database), files: postgresFiles(database), accounts: Object.assign(postgresAccounts(database), { browsers: postgresBrowsers(database), sso: postgresSso(database), scim: postgresScim(database) }), apps: Object.assign(postgresApps(database), { delegations: postgresDelegations(database) }), organization: postgresOrganization(database), approvals: postgresApprovals(database), projectRecords: postgresProjectRecords(database), decisionEvidence: postgresDecisionEvidence(database), decisionStances: postgresDecisionStances(database), decisionBriefs: postgresDecisionBriefs(database), projectsGovernance: postgresProjectGovernance(database), decisionTime: postgresDecisionTime(database), projectPolicies: postgresProjectPolicies(database), projects: postgresProjects(database), projectMaterials: postgresProjectMaterials(database), evidenceExtraction: postgresEvidenceExtraction(database), featureSuites: postgresFeatureSuites(database), productFeedback: postgresProductFeedback(database), crossSystemOutcomes: postgresCrossSystemOutcomes(database), crossSystemTraces: postgresCrossSystemTraces(database), outsideHealthTelemetry: postgresOutsideHealthTelemetry(database), processStandards: postgresProcessStandards(database), automation: postgresAutomation(database), access: postgresAccess(database), decisionRights: postgresDecisionRights(database), projectInitiationPolicy: postgresProjectInitiationPolicy(database), models: postgresModels(database), learning: postgresLearning(database), processOps: postgresProcessOps(database), aiDisclosure: postgresAiDisclosure(database), chat: postgresChat(database), sites: postgresSites(database), forms: postgresForms(database), translations: postgresTranslations(database), transcripts: postgresTranscripts(database), minutes: postgresMeetingSummaries(database), recordings: postgresRecordings(database), office: postgresOffice(database), copilot: postgresCopilot(database), aiFeedback: postgresAiFeedback(database), notifications: postgresNotifications(database), rtc: postgresRtc(database), config: postgresConfig(database), cluster: postgresCluster(database),
      work: {
        tasks: postgresTasks(database), outbox: postgresOutbox(database), audit: postgresAudit(database), idempotency: postgresIdempotency(database),
        subscriptions: postgresSubscriptions(database), requests: postgresRequests(database),
      },
      operations: postgresOperations(database),
      collaboration: (objects) => collaboration ??= postgresCollaboration(database, objects),
      async ping() {
        await within(database.pool.query("SELECT 1"), PING_TIMEOUT);
      },
      pool: () => ({
        open: database.pool.totalCount + (database.deliveryPool?.totalCount ?? 0),
        idle: database.pool.idleCount + (database.deliveryPool?.idleCount ?? 0),
        waiting: database.pool.waitingCount + (database.deliveryPool?.waitingCount ?? 0),
        max: options.pool ?? 10,
      }),
      async close() {
        await (await collaboration?.catch(() => undefined))?.close();
        await database.close();
      },
    };
  }
  const database = openDatabase(options.directory, workspaceMigrations);
  let collaboration: ReturnType<typeof sqliteCollaboration> | undefined;
  return {
    kind, platformGrants: sqlitePlatformGrants(database), platformSchedules: sqlitePlatformSchedules(database), chatPlatforms: sqliteChatPlatforms(database), chatTargets: sqliteChatTargets(database), embedding: sqliteEmbedding(database), meet: sqliteMeet(database), knowledge: sqliteKnowledge(database), glossaries: sqliteGlossaries(database), setup: sqliteSetup(database), dataExports: sqliteDataExports(database), exportImports: sqliteExportImports(database), securityAlerts: sqliteSecurityAlerts(database), aiops: sqliteAiops(database), retention: sqliteRetention(database), pendingChanges: sqlitePendingChanges(database), storageQuota: sqliteStorageQuota(database), languagePacks: sqliteLanguagePacks(database), calendar: sqliteCalendar(database), calendarCoexistence: sqliteCalendarCoexistence(database), contacts: sqliteContacts(database), todos: sqliteTodos(database), mail: sqliteMail(database), region: sqliteRegions(database), files: sqliteFiles(database), accounts: Object.assign(sqliteAccounts(database), { browsers: sqliteBrowsers(database), sso: sqliteSso(database), scim: sqliteScim(database) }), apps: Object.assign(sqliteApps(database), { delegations: sqliteDelegations(database) }), organization: sqliteOrganization(database), approvals: sqliteApprovals(database), projectRecords: sqliteProjectRecords(database), decisionEvidence: sqliteDecisionEvidence(database), decisionStances: sqliteDecisionStances(database), decisionBriefs: sqliteDecisionBriefs(database), projectsGovernance: sqliteProjectGovernance(database), decisionTime: sqliteDecisionTime(database), projectPolicies: sqliteProjectPolicies(database), projects: sqliteProjects(database), projectMaterials: sqliteProjectMaterials(database), evidenceExtraction: sqliteEvidenceExtraction(database), featureSuites: sqliteFeatureSuites(database), productFeedback: sqliteProductFeedback(database), crossSystemOutcomes: sqliteCrossSystemOutcomes(database), crossSystemTraces: sqliteCrossSystemTraces(database), outsideHealthTelemetry: sqliteOutsideHealthTelemetry(database), processStandards: sqliteProcessStandards(database), automation: sqliteAutomation(database), access: sqliteAccess(database), decisionRights: sqliteDecisionRights(database), projectInitiationPolicy: sqliteProjectInitiationPolicy(database), models: sqliteModels(database), learning: sqliteLearning(database), processOps: sqliteProcessOps(database), aiDisclosure: sqliteAiDisclosure(database), chat: sqliteChat(database), sites: sqliteSites(database), forms: sqliteForms(database), translations: sqliteTranslations(database), transcripts: sqliteTranscripts(database), minutes: sqliteMeetingSummaries(database), recordings: sqliteRecordings(database), office: sqliteOffice(database), copilot: sqliteCopilot(database), aiFeedback: sqliteAiFeedback(database), notifications: sqliteNotifications(database), rtc: sqliteRtc(database), config: sqliteConfig(database), cluster: sqliteCluster(database),
    work: {
      tasks: sqliteTasks(database), outbox: sqliteOutbox(database), audit: sqliteAudit(database), idempotency: sqliteIdempotency(database),
      subscriptions: sqliteSubscriptions(database), requests: sqliteRequests(database),
    },
    operations: sqliteOperations(database),
    collaboration: (objects) => collaboration ??= sqliteCollaboration(options.directory, objects),
    // The file is opened in this process and answers at once, or throws once it is closed.
    async ping() {
      database.prepare("SELECT 1").get();
    },
    pool: () => undefined,
    async close() {
      await (await collaboration?.catch(() => undefined))?.close();
      database.close();
    },
  };
}
