import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { installationAdministrator } from "./installation.ts";
import { readConfig, type Config } from "@open-workspace/server-core/config";

/*
 * Names the deployment's first administrator (ENV-05, AT-49), from the machine the server runs on: by the
 * address they sign in with, which becomes theirs when they first sign in with it verified. It runs once. A
 * deployment that has an administrator refuses a second run, so the command cannot make anyone an administrator
 * behind the first one's back; more are added in Admin. A workspace of one's own needs none: its person
 * administers it.
 *
 *   pnpm admin:first ada@example.com
 */

export class Refused extends Error {}

export async function nameFirstAdministrator(config: Config, address: string): Promise<string> {
  if (config.auth === "local") throw new Refused("This workspace has no accounts (WORKSPACE_AUTH=local): its one person administers it, and there is nobody to name.");
  const email = address.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Refused(`"${address}" is not an address to sign in with.`);
  const database = await openWorkspaceDatabase(config.database as DatabaseKind, { directory: config.data, url: config.databaseUrl });
  try {
    return await database.accounts.atomically(async (store) => {
      if ((await store.administrators()).some(entry => entry.email !== installationAdministrator)) throw new Refused("This workspace has an administrator already. Others are added in Admin, by an administrator.");
      await store.addAdministrator(email, Date.now());
      return `${email} is the workspace's first administrator from the moment they sign in with that address, verified by the provider.`;
    });
  } finally {
    await database.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const address = process.argv[2];
    if (!address) throw new Refused("Name the address the first administrator signs in with: pnpm admin:first ada@example.com");
    console.log(await nameFirstAdministrator(readConfig(), address));
  } catch (error) {
    // The database's address may hold a password, so only the reason is printed.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
