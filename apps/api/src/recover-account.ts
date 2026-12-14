import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { machineRecoveryLink } from "@open-workspace/identity-server/own-accounts";
import { readConfig, type Config } from "@open-workspace/server-core/config";

/*
 * Recovery from the server's machine (ACC-005, ENV-05): the last owner of a deployment, or one of its administrators,
 * who lost every way into their account of the workspace's own. The command opens the database itself, so only
 * someone with the machine and the server's settings runs it; nothing on the network reaches it.
 *
 *   node --env-file-if-exists=.env.local --experimental-strip-types apps/api/src/recover-account.ts ada@example.com
 *
 * It prints a link that signs the account in once, within 24 hours, and ends its other sessions; the person then
 * adds a passkey or chooses a password. While a link it printed is unused, it does nothing a second time, so a link
 * cannot be multiplied. Everyone else is recovered by an administrator's link in Admin.
 */

export class Refused extends Error {}

export async function recoverAccount(config: Config, address: string, now = Date.now()): Promise<string> {
  if (config.auth !== "accounts") throw new Refused(`This workspace keeps no accounts of its own (WORKSPACE_AUTH=${config.auth}): its people get back in through ${config.auth === "local" ? "this machine, without an account" : "the company's sign-in service"}.`);
  if (!config.url) throw new Refused("WORKSPACE_URL is needed to make the link.");
  const email = address.trim().toLowerCase();
  const database = await openWorkspaceDatabase(config.database as DatabaseKind, { directory: config.data, url: config.databaseUrl });
  try {
    const account = await database.accounts.ownAccount(email);
    // An address that is nobody's, or not an owner's or an administrator's, gets the same refusal: the machine
    // recovers the people who run the deployment, and an administrator the rest.
    const owner = account && (await database.accounts.isAdministrator(account.userId) || (await database.organization.membershipsOf(account.userId))
      .some((entry) => entry.role === "owner" && entry.state === "active"));
    if (!account || !owner) throw new Refused(`${email} is not the address of an owner or an administrator of this workspace. Others are recovered by an administrator's link in Admin.`);
    return await database.accounts.atomically(async (store) => {
      const open = (await store.openAccountLinks("recovery", { userId: account.userId }, now)).filter((link) => link.issuedBy === "machine");
      if (open.length) {
        throw new Refused(`A link printed for ${email} is still unused and works until ${new Date(Math.max(...open.map((link) => link.expiresAt))).toISOString()}. Nothing was done.`);
      }
      const token = await machineRecoveryLink(store, account.userId, now);
      return `Open this link to get back into the account of ${email}. It works once, within 24 hours, and ends the account's other sessions:\n${new URL(config.url!).origin}/#/recover/${token}`;
    });
  } finally {
    await database.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes("--help") || argv.includes("-h")) {
      console.log("Usage: pnpm account:recover <email> [--data <directory>]\n       pnpm ows account recover <email> [--data <directory>]\n\nPrint a one-time 24-hour recovery link for an owner or deployment administrator account (WORKSPACE_AUTH=accounts).");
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
        throw new Refused(`Unknown option: ${arg}. Run pnpm account:recover --help for usage.`);
      } else {
        rest.push(arg);
      }
    }
    if (rest.length !== 1) throw new Refused("Name the address of the account to recover: pnpm account:recover ada@example.com");
    console.log(await recoverAccount(readConfig(env), rest[0]!));
  } catch (error) {
    // The database's address may hold a password, so only the reason is printed.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
