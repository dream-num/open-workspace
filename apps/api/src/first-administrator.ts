import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { readConfig, type Config } from "@open-workspace/server-core/config";
import { setupLink } from "@open-workspace/identity-server/own-accounts";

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
      if ((await store.administrators()).length) throw new Refused("This workspace has an administrator already. Others are added in Admin, by an administrator.");
      const now = Date.now();
      await store.addAdministrator(email, now);
      // With accounts of the workspace's own (K7) there is no provider to vouch for the address: this machine does,
      // with a link that makes the account once. It is printed here and kept nowhere but as its hash.
      if (config.auth === "accounts" && config.url) {
        const token = await setupLink(store, email, now);
        return `${email} is the workspace's first administrator. Open this link to make their account, with a passkey or a password. It works once, within 24 hours:\n${new URL(config.url).origin}/#/join/${token}`;
      }
      return `${email} is the workspace's first administrator from the moment they sign in with that address, verified by the provider.`;
    });
  } finally {
    await database.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes("--help") || argv.includes("-h")) {
      console.log("Usage: pnpm admin:first <email> [--data <directory>]\n       pnpm ows admin first <email> [--data <directory>]\n\nName the deployment's first administrator by verified email address (runs once when accounts are enabled).");
      process.exit(0);
    }
    const env = { ...process.env };
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--data") {
        const value = argv[++i];
        if (!value || value.startsWith("-")) throw new Refused("--data needs a directory path.");
        env.WORKSPACE_DATA = resolve(value);
      } else if (arg.startsWith("--data=")) {
        const value = arg.slice("--data=".length);
        if (!value) throw new Refused("--data needs a directory path.");
        env.WORKSPACE_DATA = resolve(value);
      } else if (arg.startsWith("-")) {
        throw new Refused(`Unknown option: ${arg}. Run pnpm admin:first --help for usage.`);
      } else {
        rest.push(arg);
      }
    }
    if (rest.length !== 1) throw new Refused("Name the address the first administrator signs in with: pnpm admin:first ada@example.com");
    console.log(await nameFirstAdministrator(readConfig(env), rest[0]!));
  } catch (error) {
    // The database's address may hold a password, so only the reason is printed.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
