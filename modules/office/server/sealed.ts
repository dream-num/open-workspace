import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/*
 * An answer a task keeps for the one call that waits for it. A task's output is seen by the organization's
 * administrators, who may not see the document it came from, so the output is sealed with a key only the waiting call
 * holds (AES-256-GCM); the key travels in the task's input, which nobody is shown.
 */

export interface Sealed { sealed: string }

export const newKey = () => randomBytes(32);

export function seal(output: unknown, key: Buffer): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(output ?? null), "utf8"), cipher.final()]);
  return { sealed: Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64") };
}

export function unseal(output: unknown, key: Buffer): unknown {
  const bytes = Buffer.from((output as Sealed | undefined)?.sealed ?? "", "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
}
