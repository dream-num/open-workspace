import { accessMigrations } from "./access.ts";
import { accountsMigrations } from "./accounts.ts";
import { appsMigrations } from "./apps.ts";
import { automationMigrations } from "./automation.ts";
import { configMigrations } from "./config.ts";
import { driveMigrations } from "./drive.ts";
import { filesMigrations } from "./files.ts";
import { modelsMigrations } from "./models.ts";
import { notificationsMigrations } from "./notifications.ts";
import { organizationMigrations } from "./organization.ts";
import { subscriptionsMigrations } from "./subscriptions.ts";
import { workMigrations } from "./work.ts";

/** Every module's steps, in one list: the ids are unique across modules, and each database runs them in order. */
export const workspaceMigrations = [...filesMigrations, ...accountsMigrations, ...configMigrations, ...organizationMigrations, ...workMigrations, ...automationMigrations, ...accessMigrations, ...appsMigrations, ...modelsMigrations, ...subscriptionsMigrations, ...driveMigrations, ...notificationsMigrations];
/** The workspace's own tables, in an order that keeps their references: what a row points at is copied first. */
export const workspaceTables = ["workspaces", "files", "file_contents", "file_uploads", "users", "user_identities", "sessions", "sign_in_attempts", "administrators",
  "memberships", "invitations", "workspace_domains", "workspace_groups", "workspace_group_members", "config_values", "config_history", "secrets", "tasks", "outbox", "audit_log", "idempotency_keys", "automation_flows", "automation_runs", "grants", "resource_settings", "file_marks",
  "oauth_clients", "oauth_client_policies", "oauth_grants", "oauth_codes", "oauth_tokens",
  "models_connections", "models_models", "models_defaults", "models_uses", "models_usage", "subscriptions", "subscription_deliveries", "team_drives", "team_drive_members", "source_connections",
  "notifications", "notification_preferences", "notification_devices", "notification_deliveries"] as const;
export type { Migration } from "./migration.ts";
