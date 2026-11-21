import { accountsMigrations } from "./accounts.ts";
import { automationMigrations } from "./automation.ts";
import { configMigrations } from "./config.ts";
import { filesMigrations } from "./files.ts";
import { organizationMigrations } from "./organization.ts";
import { workMigrations } from "./work.ts";

/** Every module's steps, in one list: the ids are unique across modules, and each database runs them in order. */
export const workspaceMigrations = [...filesMigrations, ...accountsMigrations, ...configMigrations, ...organizationMigrations, ...workMigrations, ...automationMigrations];
/** The workspace's own tables, in an order that keeps their references: what a row points at is copied first. */
export const workspaceTables = ["workspaces", "files", "file_contents", "users", "user_identities", "sessions", "sign_in_attempts", "administrators",
  "memberships", "invitations", "workspace_domains", "workspace_groups", "workspace_group_members", "config_values", "config_history", "secrets", "tasks", "outbox", "audit_log", "idempotency_keys", "automation_flows", "automation_runs"] as const;
export type { Migration } from "./migration.ts";
