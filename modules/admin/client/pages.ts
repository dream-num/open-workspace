import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds as ids } from "@open-workspace/core/admin-privileges";
import { dataExportSettingKeys } from "@open-workspace/core/data-export";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";

/**
 * The console's own contributed pages (platform/client-core/src/admin.ts). They load when opened.
 */
export const reportPages: AdminPage[] = [
  { id: "console.audit", section: "reporting", name: "Audit and investigation", messages: "admin", order: 10, privileges: { organization: [ids.auditRead, ids.reportsRead], department: [ids.auditRead, ids.reportsRead] }, Page: lazy(() => import("./reports").then((module) => ({ default: module.Audit }))) },
  { id: "console.tasks", section: "reporting", name: "Tasks", messages: "admin", order: 15, privileges: { organization: [ids.adminTasksManage, ids.adminEventsRead] }, Page: lazy(() => import("./reports").then((module) => ({ default: module.Tasks }))) },
  // Organization trend summary, app adoption & member/admin activity reports (BP16).
  { id: "console.reports", section: "reporting", name: "Reports", messages: "admin", order: 20, privileges: { organization: [ids.adminReportsRead, ids.reportsRead] }, Page: lazy(() => import("./org-reports")) },
  // Aggregate S.1-protected decision value measures by type & department (BP76; Z.9, Z.11).
  { id: "projects.reporting", section: "reporting", name: "Project reports", messages: "admin", order: 25, requiresSuite: FEATURE_SUITES.projectsGovernance, privileges: { organization: [ids.adminProjectsManage, ids.adminReportsRead] }, Page: lazy(() => import("./AdminProjectReporting")) },
  // Member-submitted product feedback issues with optional edited screenshots (BP82; RD.3).
  { id: "console.feedback", section: "reporting", name: "Product feedback", messages: "admin", order: 28, privileges: { organization: [ids.adminReportsRead] }, Page: lazy(() => import("./AdminFeedback")) },
  // Security posture recommendations & score dashboard (BP31).
  { id: "console.posture", section: "security", name: "Security posture", messages: "admin", order: 12, privileges: { organization: [ids.adminSecurityManage] }, Page: lazy(() => import("./posture")) },
  // Security alerts & triage console (BP16, Alert Center).
  { id: "console.alerts", section: "security", name: "Alert center", messages: "admin", order: 15, privileges: { organization: [ids.adminIncidentsManage, ids.adminEmergencyStopManage, ids.adminSecurityManage, ids.mailPolicyManage, ids.adminStorageManage, ids.adminTasksManage, ids.modelsConnectionsManage, ids.adminRetentionManage, ids.automationConnectionsManage, ids.workspaceServicesManage, ids.adminSetupManage] }, Page: lazy(() => import("./alerts")) },
  { id: "console.developers", section: "security", name: "Developer tools", messages: "admin", order: 40, Page: lazy(() => import("./developer")) },
  // Organization data export (Takeout; BP18, ADP-050): queued per-app ZIP archive with SHA-256 manifest.
  { id: "console.dataExport", section: "security", name: "Data export", messages: "admin", order: 29, privileges: { organization: [ids.adminExportManage] }, Page: lazy(() => import("./data-export")),
    managedSettings: Object.values(dataExportSettingKeys) },
  // File-based export importers (BP53): Google Takeout, Feishu, DingTalk, and generic files with dry-run preview & queued execution.
  { id: "console.dataImport", section: "security", name: "Data import", messages: "admin", order: 30, Page: lazy(() => import("./data-import")) },
  // Organization retention rules and legal holds (BP21; RET-001 to RET-006).
  { id: "console.retention", section: "security", name: "Retention", messages: "admin", order: 28, privileges: { organization: [ids.adminRetentionManage] }, Page: lazy(() => import("./retention")) },
  // Organization pooled storage, quotas and cleanup recommendations (BP26; STG-001 to STG-005).
  { id: "console.storage", section: "billing", name: "Storage", messages: "admin", order: 20, privileges: { organization: [ids.adminStorageManage] }, Page: lazy(() => import("./storage")) },
  // The region module's pages (G9). The first takes the place the console kept for it and stands above the module's
  // settings, which are the residency policy; the second is the deployment's administrators'.
  // Workspace Feature Suites progressive capability controls (BP93).
  { id: "workspace.featureSuites", section: "account", name: "Feature suites", messages: "admin", order: 12, privileges: { organization: [ids.adminSettingsManage] }, Page: lazy(() => import("./AdminFeatureSuites")) },
  { id: "console.startPage", section: "account", name: "Start page", messages: "admin", order: 16, privileges: { organization: [ids.adminSettingsManage] }, Page: lazy(() => import("./start-page")) },
  { id: "region.settings", section: "account", name: "Data regions", messages: "admin", order: 40, privileges: { organization: [ids.regionResidencyManage] }, Page: lazy(() => import("./regions")) },
  // The RTC module's page (R8), which has no client side either: how calls are set up, above its settings.
  { id: "rtc.settings", section: "apps", name: "Calls", messages: "admin", order: 34, Page: lazy(() => import("./calls")) },
  // The notifications package's pages (K3), kept here beside its other administration: how the organization's own mail
  // leaves, above the outbound module's settings, and the notices administrators send.
  { id: "outbound.settings", section: "apps", name: "Workspace mail", messages: "admin", order: 36, privileges: { organization: [ids.outboundMailManage] }, Page: lazy(() => import("./mail-sending")) },
  { id: "projects.settings", section: "apps", name: "Projects", messages: "admin", order: 37, requiresSuite: FEATURE_SUITES.projectsCore, privileges: { organization: [ids.authorizationDecisionRightsManage] }, Page: lazy(() => import("./AdminProjectPolicy")) },
  // Decision types, 11 starter templates & BP21 legal holds (BP76; Z.9, Z.10).
  { id: "projects.apps", section: "apps", name: "Project governance", unlisted: true, messages: "admin", order: 38, requiresSuite: FEATURE_SUITES.projectsGovernance, privileges: { organization: [ids.adminProjectsManage] }, Page: lazy(() => import("./AdminProjectGovernance")) },
  { id: "notifications.notices", section: "directory", name: "Notices", messages: "admin", order: 45, Page: lazy(() => import("./notices")) },
  // Unified authorization decision rights matrix & "Who decides this?" tester (BP74; Z.3, Z.3a, ADR 0086).
  { id: "authorization.decisionRights", section: "directory", name: "Decision rights", unlisted: true, messages: "admin", order: 33, requiresSuite: FEATURE_SUITES.projectsGovernance, privileges: { organization: [ids.authorizationDecisionRightsManage], department: [ids.authorizationDecisionRightsManage] }, Page: lazy(() => import("./AdminDecisionRights")) },
  { id: "console.https", section: "account", name: "HTTPS and device trust", messages: "admin", order: 44, deployment: true, Page: lazy(() => import("./public-https")) },
  // The cluster's machines and join tokens (N2), the deployment's administrators' alone.
  { id: "console.cluster", section: "account", name: "Cluster", messages: "admin", order: 45, deployment: true, Page: lazy(() => import("./cluster")) },
  // Operations the customer's IT runs alone (EN3): the last restore with its release, and the journal; why someone can or cannot.
  { id: "console.restore", section: "reporting", name: "Backup and restore", messages: "admin", order: 35, deployment: true, Page: lazy(() => import("./restore")) },
  { id: "console.access", section: "security", name: "Why can or cannot", messages: "admin", order: 45, privileges: { organization: [ids.adminAccessRead] }, Page: lazy(() => import("./access")) },
  { id: "region.operations", section: "reporting", name: "Operations", messages: "admin", order: 30, deployment: true, Page: lazy(() => import("./operations")) },
];
