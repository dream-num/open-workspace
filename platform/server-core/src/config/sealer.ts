import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
