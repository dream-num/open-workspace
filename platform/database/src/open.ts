import type { FilesRepository } from "@open-workspace/drive-server/repository";
import type { AccountsRepository } from "@open-workspace/identity-server/repository";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import type { ConfigRepository } from "@open-workspace/server-core/config/repository";
import { postgresAccounts } from "./postgres/accounts.ts";
import { postgresCollaboration } from "./postgres/collaboration.ts";
import { postgresConfig } from "./postgres/config.ts";
import { openPostgres } from "./postgres/database.ts";
import { postgresFiles } from "./postgres/files.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { sqliteAccounts } from "./sqlite/accounts.ts";
import { sqliteCollaboration } from "./sqlite/collaboration.ts";
import { sqliteConfig } from "./sqlite/config.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteFiles } from "./sqlite/files.ts";

/*
 * The database a deployment chose (decision 0004), with the answer to every module's repository interface and the
 * Univer Server SDK's adapters for the same database. The server entry binds them; nothing else knows which
 * database it is.
 */

export type DatabaseKind = "sqlite" | "postgres";
export const databaseKinds: readonly DatabaseKind[] = ["sqlite", "postgres"];

export interface WorkspaceDatabase {
  readonly kind: DatabaseKind;
  files: FilesRepository;
  accounts: AccountsRepository;
  config: ConfigRepository;
  /** Opened when first asked for, so that a server without the modules that use it makes nothing for it. */
  collaboration(): Promise<CollaborationStorage>;
  close(): Promise<void>;
}

/**
 * `directory` is the data directory, where SQLite keeps its files; `url` names the PostgreSQL. The steps of the
 * schema that have not run yet run now.
 */
export async function openWorkspaceDatabase(kind: DatabaseKind, options: { directory: string; url?: string }): Promise<WorkspaceDatabase> {
  if (kind === "postgres") {
    if (!options.url) throw new Error("PostgreSQL needs the address of its database.");
    const database = await openPostgres(options.url, workspaceMigrations);
    let collaboration: ReturnType<typeof postgresCollaboration> | undefined;
    return {
      kind, files: postgresFiles(database), accounts: postgresAccounts(database), config: postgresConfig(database),
      collaboration: () => collaboration ??= postgresCollaboration(database),
      async close() {
        await (await collaboration?.catch(() => undefined))?.close();
        await database.close();
      },
    };
  }
  const database = openDatabase(options.directory, workspaceMigrations);
  let collaboration: ReturnType<typeof sqliteCollaboration> | undefined;
  return {
    kind, files: sqliteFiles(database), accounts: sqliteAccounts(database), config: sqliteConfig(database),
    collaboration: () => collaboration ??= sqliteCollaboration(options.directory),
    async close() {
      await (await collaboration?.catch(() => undefined))?.close();
      database.close();
    },
  };
}
