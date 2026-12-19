import { projectMaterialMigration } from "./projects.ts";
import { knowledgeBitemporalMigrations, knowledgeBitemporalTables } from "./knowledge-bitemporal.ts";
import { knowledgeFieldsMigration, knowledgeLexicalTokensMigration, knowledgeTargetsMigration, knowledgeUnknownTermsMigration } from "./knowledge-search.ts";
import { knowledgeOcrMigration, knowledgeSearchMigration, knowledgeEvidenceMigration, knowledgeExpertiseMigration, knowledgeGraphMigration, knowledgeGraphTables, knowledgeMigration, knowledgeNotebookMigration, knowledgeNotebookTables, knowledgeOntologyMigration } from "./knowledge.ts";
import { mailRoutesMigration, mailConnectedMigration, mailCorePoliciesMigration, mailDeliveryMigration, mailExternalSyncMigration, mailImportJobsMigration, mailImportMigration, mailHoldMigration, mailStarMigration, mailMigration, mailQueueMigration, mailTables } from "./mail.ts";
import { mailNativeMigrations, mailNativeTables } from "./mail-native.ts";
import { meetMigrations, meetTables } from "./meet.ts";
import { accessMigrations } from "./access.ts";
import { decisionRightsMigrations, decisionRightsTables } from "../authorization-decision-rights.ts";
import { projectInitiationPolicyMigrations, projectInitiationPolicyTables } from "../authorization-goal-policy.ts";
import { projectsMigrations, projectsTables } from "../project-store.ts";
import { accountsMigrations } from "./accounts.ts";
import { approvalsMigrations, approvalsTables } from "./approvals.ts";
import { projectRecordsMigrations, projectRecordsTables } from "./project-records.ts";
import { projectEvidenceMigrations, projectEvidenceTables } from "./project-evidence.ts";
import { decisionStancesMigrations, decisionStancesTables } from "../project-stances.ts";
import { decisionBriefsMigrations, decisionBriefsTables } from "../project-briefs.ts";
import { projectsGovernanceMigrations, projectsGovernanceTables } from "../project-governance.ts";
import { decisionTimeMigrations, decisionTimeTables } from "../project-time.ts";
import { projectPoliciesMigrations, projectPoliciesTables } from "../project-policies.ts";
import { evidenceExtractionMigrations, evidenceExtractionTables } from "../evidence-extraction.ts";
import { featureSuitesMigrations, featureSuitesTables } from "../feature-suites.ts";
import { productFeedbackMigrations, productFeedbackTables } from "../product-feedback.ts";
import { crossSystemOutcomeMigrations, crossSystemOutcomeTables } from "../cross-system-outcomes.ts";
import { crossSystemTraceMigrations, crossSystemTraceTables } from "../cross-system-traces.ts";
import { outsideHealthTelemetryMigrations, outsideHealthTelemetryTables } from "../outside-health-telemetry.ts";
import { processStandardsMigrations, processStandardsTables } from "../process-standards.ts";
import { appsMigrations } from "./apps.ts";
import { automationMigrations } from "./automation.ts";
import { appointmentMigration, bp34CalendarMigration, calendarTables, eventReminderMigration, eventsMigration, timeMigration } from "./calendar.ts";
import { calendarCoexistenceMigrations, calendarCoexistenceTables } from "./calendar-coexistence.ts";
import { chatMigrations, chatTables } from "./chat.ts";
import { clusterEndpointsMigration, clusterLeasesMigration, clusterMigration, clusterTables } from "./cluster.ts";
import { configMigrations } from "./config.ts";
import { platformGrantsMigrations, platformGrantsTables, platformPostChoiceMigration } from "./chat-platform-grants.ts";
import { platformSchedulesMigrations, platformSchedulesTables } from "./chat-platform-schedules.ts";
import { chatTargetsMigrations, chatTargetsTables } from "./chat-targets.ts";
import { chatPlatformCredentialsMigration, chatPlatformLinksMigration, chatPlatformConnectionsMigration, chatPlatformMigration, chatPlatformSignaturesMigration, chatPlatformTenantMigration, privateChannelMessagesMigration, privateThreadsMigration } from "./chat-platforms.ts";
import { copilotBp29Tables, copilotMigrations, copilotSkillTables, copilotWorkTables } from "./copilot.ts";
import { documentManagementMigration, documentManagementTables, starterVisibilityMigration, templateLibraryMigration } from "./document-management.ts";
import { driveApprovalsMigration, driveApprovalsTables } from "./drive-approvals.ts";
import { pendingChangesMigrations, pendingChangesTables } from "./pending-changes.ts";
import { performanceMigration } from "./performance.ts";
import { driveMigrations } from "./drive.ts";
import { embeddingMigration } from "./embedding.ts";
import { glossaryMigration } from "./glossaries.ts";
import { languagePackMigration, languagePackTables } from "./language-packs.ts";
import { filesMigrations } from "./files.ts";
import { formsMigrations, formsTables } from "./forms.ts";
import { learningMigrations, learningTables } from "./learning.ts";
import { modelsMigrations } from "./models.ts";
import { aiDisclosureMigrations, aiDisclosureTables } from "./ai-disclosure.ts";
import { aiFeedbackMigrations, aiFeedbackTables } from "./ai-feedback.ts";
import { identityOnboardingTables, onboardingMigrations, organizationStarterPackTables } from "./onboarding.ts";
import { processOpsMigrations, processOpsTables } from "./process-ops.ts";
import { noticeTables, notificationsMigrations, pendingMentionTables, resourceSubscriptionTables } from "./notifications.ts";
import { attentionMigrations, attentionTables } from "./attention.ts";
import { officeAiProvenanceMigration, officeMigration, officeReviewMigrations, officeSpokenMigration, officeTables } from "./office.ts";
import { operationsMigration, operationsTables } from "./operations.ts";
import { organizationMigrations } from "./organization.ts";
import { regionMigrations, regionTables } from "./region.ts";
import { rtcMigrations, rtcTables } from "./rtc.ts";
import { setupMigration, setupTables } from "./setup.ts";
import { dataExportMigration, dataExportTables } from "./data-export.ts";
import { exportImportMigration, exportImportTables } from "./export-import.ts";
import { dataProviderMigration, dataSyncMigration, dataSyncTables } from "./data-sync.ts";
import { incomingWebhooksMigration, incomingWebhooksTables } from "./incoming-webhooks.ts";
import { auditFamiliesMigration } from "./audit-families.ts";
import { securityAlertsMigration, securityAlertsTables } from "./security-alerts.ts";
import { aiopsMigrations, aiopsTables } from "./aiops.ts";
import { retentionMigration, retentionTables } from "./retention.ts";
import { storageQuotaMigration, storageQuotaTables } from "./storage-quota.ts";
import { sitesMigrations } from "./sites.ts";
import { subscriptionsMigrations } from "./subscriptions.ts";
import { contactRecoveryMigration, contactsBp50Migration, contactsBp50Tables, contactsMigration, contactTimeMigration } from "./contacts.ts";
import { todosMigration, todosStarredMigration, todoTables } from "./todos.ts";
import { translationMigration, translationTables } from "./translation.ts";
import { minutesMigration } from "./minutes.ts";
import { transcriptMigration, transcriptCorrectionsMigration, transcriptLiveSourceMigration } from "./transcription.ts";
import { recordingDriveMigration, recordingMigration, recordingZoneMigration, recordingSpeechMigration, recordingTables } from "./recording.ts";
import { workMigrations } from "./work.ts";

/** Every module's steps, in one list: the ids are unique across modules, and each database runs them in order. */
export const workspaceMigrations = [knowledgeOcrMigration, knowledgeFieldsMigration, knowledgeLexicalTokensMigration, knowledgeTargetsMigration, knowledgeUnknownTermsMigration, knowledgeSearchMigration, knowledgeExpertiseMigration, knowledgeEvidenceMigration, knowledgeNotebookMigration, minutesMigration, transcriptMigration, transcriptCorrectionsMigration, transcriptLiveSourceMigration, ...filesMigrations, ...accountsMigrations, ...configMigrations, ...organizationMigrations, ...workMigrations, ...automationMigrations, ...accessMigrations, ...appsMigrations, ...modelsMigrations, ...subscriptionsMigrations, ...driveMigrations, ...sitesMigrations, embeddingMigration, ...copilotMigrations, ...notificationsMigrations, glossaryMigration, knowledgeMigration, ...rtcMigrations, ...meetMigrations, ...chatMigrations, timeMigration, appointmentMigration, eventReminderMigration, bp34CalendarMigration, knowledgeGraphMigration, knowledgeOntologyMigration, ...regionMigrations, officeMigration, ...officeReviewMigrations, officeSpokenMigration, officeAiProvenanceMigration, eventsMigration, todosMigration, todosStarredMigration, contactsMigration, contactTimeMigration, contactsBp50Migration, contactRecoveryMigration, translationMigration, operationsMigration, languagePackMigration, mailRoutesMigration, mailMigration, mailConnectedMigration, clusterMigration, mailDeliveryMigration, clusterEndpointsMigration, recordingMigration, recordingDriveMigration, recordingZoneMigration, recordingSpeechMigration, mailQueueMigration, clusterLeasesMigration, chatPlatformMigration, chatPlatformLinksMigration, chatPlatformCredentialsMigration, chatPlatformConnectionsMigration, chatPlatformSignaturesMigration, chatPlatformTenantMigration, privateChannelMessagesMigration, privateThreadsMigration, ...platformGrantsMigrations, platformPostChoiceMigration, ...platformSchedulesMigrations, ...chatTargetsMigrations, setupMigration, dataExportMigration, exportImportMigration, securityAlertsMigration, retentionMigration, mailImportMigration, mailHoldMigration, mailStarMigration, mailCorePoliciesMigration, mailImportJobsMigration, storageQuotaMigration, mailExternalSyncMigration, documentManagementMigration, templateLibraryMigration, starterVisibilityMigration, driveApprovalsMigration, dataSyncMigration, dataProviderMigration, incomingWebhooksMigration, auditFamiliesMigration, performanceMigration, ...learningMigrations, ...processOpsMigrations, ...aiDisclosureMigrations, ...formsMigrations, ...approvalsMigrations, ...projectRecordsMigrations, ...projectEvidenceMigrations, ...decisionStancesMigrations, ...decisionBriefsMigrations, ...projectsGovernanceMigrations, ...decisionTimeMigrations, ...projectPoliciesMigrations, ...evidenceExtractionMigrations, ...featureSuitesMigrations, ...productFeedbackMigrations, ...crossSystemOutcomeMigrations, ...crossSystemTraceMigrations, ...outsideHealthTelemetryMigrations, ...processStandardsMigrations, ...pendingChangesMigrations, ...attentionMigrations, ...aiopsMigrations, ...knowledgeBitemporalMigrations, ...aiFeedbackMigrations, ...onboardingMigrations, ...calendarCoexistenceMigrations, ...decisionRightsMigrations, ...mailNativeMigrations, ...projectInitiationPolicyMigrations, ...projectsMigrations, projectMaterialMigration].sort((a, b) => a.id - b.id);
/** The workspace's own tables, in an order that keeps their references: what a row points at is copied first. */
export const workspaceTables = ["workspaces", "files", "file_contents", "users", "user_identities", "sessions", "sign_in_attempts", "administrators",
  "account_logins", "account_passwords", "account_passkeys", "account_second_steps", "account_recovery_codes", "account_links", "account_password_history", "browser_keys", "browser_authenticators", "member_sign_outs", "sso_providers", "saml_assertions", "identity_scim_tokens", "identity_scim_mappings", ...identityOnboardingTables,
  "memberships", "invitations", "workspace_domains", "workspace_trusted_domains", "workspace_groups", "workspace_group_members", "workspace_dynamic_group_rules", "workspace_member_custom_attributes", "workspace_group_settings", "workspace_group_preferences", "workspace_group_topics", "workspace_group_posts", "workspace_group_join_requests", "workspace_target_audiences", "workspace_departments", "workspace_department_members", "workspace_department_heads", "workspace_admin_scopes", "workspace_directory_attributes", "workspace_admin_roles", "workspace_admin_role_assignments", "workspace_org_roles", "workspace_org_role_holders", "workspace_org_role_conflicts", ...organizationStarterPackTables, "config_values", "config_history", "config_exception_orders", "secrets", "tasks", "outbox", "audit_log", "idempotency_keys", "requests", "automation_flows", "automation_runs", "automation_documents", "automation_revisions", "automation_document_runs", "automation_steps", "automation_connections", "automation_approvals", "automation_callbacks", "automation_waits", "automation_table_watches", "automation_agent_watches", "automation_connectors", "automation_connector_links", "automation_connection_usage", "grants", "resource_settings", "file_marks", "protected_places", "resource_parts", "browser_approvals", "browser_once", ...decisionRightsTables, ...projectInitiationPolicyTables,
  "automation_mention_tasks", "oauth_clients", "oauth_client_policies", "oauth_grants", "oauth_grant_items", "oauth_codes", "oauth_tokens", "oauth_task_decisions", "agent_delegations", "agent_delegation_bindings", "service_accounts", "service_account_credentials", "sso_apps", "signing_keys",
  "models_connections", "models_models", "models_defaults", "models_role_bindings", "models_role_moves", "models_uses", "models_usage", "models_budget_reservations", "models_features", "models_feature_arrivals", "models_feature_moves", ...learningTables, ...processOpsTables, ...aiDisclosureTables, "subscriptions", "subscription_deliveries", "team_drives", "team_drive_members", "drive_first_day_files", "drive_first_day_withdrawals", "drive_minutes_documents", "drive_ai_organize_plans", "drive_publish_submissions",
  "site_projects", "site_versions", "site_blobs", "site_releases", "site_proposals", "site_page_views", "retained_file_blobs", "file_uploads", "file_drafts", "file_parts", "file_part_declarations", "file_part_uses", "file_parts_freed", "file_upload_folders", "file_sent_places", "embed_sessions", "copilot_sessions", "copilot_runs", "agent_accounts", "copilot_agents", "copilot_agent_notes", "copilot_place_memories", ...copilotWorkTables, ...copilotSkillTables, ...copilotBp29Tables, ...aiFeedbackTables, "notifications", "notification_preferences", "notification_devices", "notification_deliveries", ...noticeTables, ...pendingMentionTables, ...resourceSubscriptionTables, ...attentionTables, "organization_glossaries",
  "knowledge_epochs", "knowledge_scopes", "knowledge_resources", "knowledge_places", "knowledge_passages", "knowledge_passage_people", ...knowledgeGraphTables, ...knowledgeBitemporalTables, "knowledge_ontology_versions", "knowledge_ocr_operations", ...knowledgeNotebookTables, ...rtcTables, ...meetTables, ...chatTables, ...calendarTables, ...calendarCoexistenceTables, ...regionTables, ...officeTables, ...todoTables, "personal_contacts", ...contactsBp50Tables, "contact_trash", "dismissed_contact_pairs", ...translationTables, ...operationsTables, ...languagePackTables, ...mailTables, ...mailNativeTables, ...clusterTables, ...recordingTables, "transcription_transcripts", "transcription_corrections", "minutes_summaries", "chat_platform_installations", "chat_platform_message_pairs", "chat_platform_deliveries", "chat_platform_links", "chat_platform_link_addresses", "chat_platform_connections", "chat_platform_signatures", ...platformGrantsTables, ...platformSchedulesTables, ...chatTargetsTables, ...setupTables, ...dataExportTables, ...exportImportTables, ...securityAlertsTables, ...retentionTables, ...storageQuotaTables, ...documentManagementTables, ...driveApprovalsTables, ...dataSyncTables, ...incomingWebhooksTables, ...pendingChangesTables, ...formsTables, ...approvalsTables, ...projectRecordsTables, ...projectEvidenceTables, ...decisionStancesTables, ...decisionBriefsTables, ...projectsGovernanceTables, ...decisionTimeTables, ...projectPoliciesTables, ...projectsTables, "project_material_versions", ...evidenceExtractionTables, ...featureSuitesTables, ...productFeedbackTables, ...crossSystemOutcomeTables, ...crossSystemTraceTables, ...outsideHealthTelemetryTables, ...processStandardsTables, ...aiopsTables] as const;
export type { Migration } from "./migration.ts";
