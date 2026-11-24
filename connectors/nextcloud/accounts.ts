import { createHash } from "node:crypto";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";

/*
 * Who a member is at their organization's Nextcloud (CON-03): the account the Nextcloud server itself named when the
 * member signed in to it from here with an app password, and that sign-in, kept sealed among the workspace's secrets
 * (CFG-05). It is bound to three things at once: the organization, the member, and the address it was verified at.
 * Nothing else says who someone is there: not their name in the workspace, not an administrator's account, and no
 * parameter of any request.
 *
 * A binding is one sealed secret. Its reference is worked out from the organization and the member, so that no table
 * of the connector's own is needed in this step; only the server's key opens it, and nothing lists them.
 */

export interface Binding {
  /** The address the sign-in was verified at. It is sent nowhere else, whatever the organization's setting says later. */
  address: string;
  /** The account's id, as Nextcloud answered it: what names the person's files there. */
  account: string;
  name?: string;
  /** What the person signs in with, which may be an e-mail address. */
  login: string;
  /** The app password. Never leaves this module but in a request's Authorization header to `address`. */
  password: string;
  boundAt: number;
}

export interface Accounts {
  read(workspace: string, user: string): Promise<Binding | undefined>;
  write(workspace: string, user: string, binding: Binding): Promise<void>;
  /** Forgets the member's sign-in; answers whether there was one. */
  forget(workspace: string, user: string): Promise<boolean>;
}

/** The reference of a member's binding: a digest in the shape the secret store gives its own references. */
export function referenceOf(workspace: string, user: string) {
  const digest = createHash("sha256").update(JSON.stringify(["connector-nextcloud.account", workspace, user])).digest("hex");
  return `secret:${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

export function sealedAccounts(secrets: SecretStore): Accounts {
  const read = async (workspace: string, user: string): Promise<Binding | undefined> => {
    const sealed = await secrets.read(referenceOf(workspace, user));
    if (!sealed) return undefined;
    try {
      const { address, account, name, login, password, boundAt } = JSON.parse(sealed) as Partial<Binding>;
      // A binding that is not whole is no binding: the person connects again.
      if (typeof address !== "string" || typeof account !== "string" || typeof login !== "string" || typeof password !== "string" || !account || !password) return undefined;
      return { address, account, login, password, boundAt: typeof boundAt === "number" ? boundAt : 0, ...(typeof name === "string" && name ? { name } : {}) };
    } catch { return undefined; }
  };
  return {
    read,
    async write(workspace, user, binding) { await secrets.write(JSON.stringify(binding), referenceOf(workspace, user)); },
    async forget(workspace, user) {
      if (!await read(workspace, user)) return false;
      // An empty value under a reference forgets what it held.
      await secrets.write("", referenceOf(workspace, user));
      return true;
    },
  };
}
