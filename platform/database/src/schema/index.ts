import { accountsMigrations } from "./accounts.ts";
import { configMigrations } from "./config.ts";
import { filesMigrations } from "./files.ts";

/** Every module's steps, in one list: the ids are unique across modules, and each database runs them in order. */
export const workspaceMigrations = [...filesMigrations, ...accountsMigrations, ...configMigrations];
/** The workspace's own tables, in an order that keeps their references: what a row points at is copied first. */
export const workspaceTables = ["files", "file_contents", "users", "user_identities", "sessions", "sign_in_attempts", "administrators", "config_values", "config_history", "secrets"] as const;
export type { Migration } from "./migration.ts";
