import { randomUUID } from "node:crypto";
import { sealer, type Sealer } from "./sealer.ts";
export { sealer, secretKey, type Sealer } from "./sealer.ts";
import { token } from "../module.ts";
import type { ConfigRepository } from "./repository.ts";

/*
 * Secrets (CFG-05, ENV-04): kept sealed in the database with AES-256-GCM, and referred to elsewhere by a reference,
 * `secret:<id>`. A secret is written and rotated, and read back only by the server for its own use: no
 * configuration read, export, history, error, log or event carries it.
 *
 * The key is WORKSPACE_SECRET_KEY, 32 bytes in base64. Without it a server keeps one of its own in the data
 * directory, `secret.key`, readable by its owner only: enough for one server, and the reason a deployment with
 * several sets the variable instead.
 */

export interface SecretStore {
  /**
   * Seals `value` under the reference given, as its next version, or under a new one, and answers the reference.
   * Inside a transaction, `store` is the repository the transaction hands over.
   */
  write(value: string, reference?: string, store?: ConfigRepository): Promise<string>;
  read(reference: string): Promise<string | undefined>;
}

/**
 * The sealed secrets, for a module that keeps secrets of its own besides its settings, as the models module keeps
 * the key of each connection to a model provider. It stores the reference and never shows the value: a reference is
 * read back only to use the secret. Writing an empty value under a reference forgets what it held.
 */
export const SECRETS = token<SecretStore>("workspace.secrets", "sealed secrets, which only the server reads back");

export const isSecretReference = (value: unknown): value is string => typeof value === "string" && /^secret:[0-9a-f-]{36}$/.test(value);

/** `key` is the key, or how to get it when the first secret is sealed or opened. */
export function sealedSecrets(repository: ConfigRepository, given: Buffer | (() => Buffer) | Sealer): SecretStore {
  const { seal, open } = typeof given === "object" && "seal" in given ? given : sealer(given);
  return {
    async write(value, reference, inside) {
      const id = reference && isSecretReference(reference) ? reference.slice("secret:".length) : randomUUID();
      const put = async (store: ConfigRepository) => {
        const current = await store.secret(id);
        await store.putSecret(id, seal(value), (current?.version ?? 0) + 1, Date.now());
      };
      await (inside ? put(inside) : repository.atomically(put));
      return `secret:${id}`;
    },
    async read(reference) {
      if (!isSecretReference(reference)) return undefined;
      const stored = await repository.secret(reference.slice("secret:".length));
      // A secret sealed with another key cannot be opened. It reads as unset, and says nothing more.
      try { return stored && open(stored.sealed); } catch { return undefined; }
    },
  };
}
