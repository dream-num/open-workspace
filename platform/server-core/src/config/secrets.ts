import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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

/** The key secrets are sealed with: the deployment's, or the one this server keeps in `file`. */
export function secretKey(given: string | undefined, file: string): Buffer {
  if (given) {
    const key = Buffer.from(given.trim(), "base64");
    if (key.length !== 32) throw new Error("WORKSPACE_SECRET_KEY is 32 bytes in base64, such as the output of `openssl rand -base64 32`.");
    return key;
  }
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  }
  return Buffer.from(readFileSync(file, "utf8").trim(), "base64");
}

/** Seals and opens values with the server's key, for a store that keeps a secret of its own beside its rows. */
export interface Sealer {
  seal(value: string): string;
  /** Throws when the value was sealed with another key. */
  open(sealed: string): string;
}

/** `key` is the key, or how to get it when the first value is sealed or opened. */
export function sealer(given: Buffer | (() => Buffer)): Sealer {
  let known: Buffer | undefined;
  const key = () => known ??= typeof given === "function" ? given() : given;
  return {
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key(), iv);
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    open(sealed) {
      const bytes = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key(), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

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
