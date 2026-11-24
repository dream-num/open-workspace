import type { AppsRepository } from "./apps-repository.ts";

/*
 * Limits on attempts to sign in, for every way that takes a credential: a service account's secret or key (K6), and
 * a person's password, second-step code or recovery link (K7). One store, `credential_attempts`, and one pair of
 * the deployment's settings, `identity.credentialAttempts` and `identity.credentialLockoutSeconds`, after Microsoft
 * Entra's smart lockout: after the limit, attempts are refused for a while that doubles with each further failure, up
 * to 15 minutes. Failures are counted under the one who was named, by a hash so that someone who does not exist
 * counts alike, and under the connection's address, which is allowed ten times as many: many people share one.
 */

/** A count of failed attempts starts again once this long has passed without one; no block is longer. */
export const ATTEMPT_WINDOW = 15 * 60 * 1000;
/** An address may fail this many times as often as one account before it is blocked. */
export const ADDRESS_FACTOR = 10;

export const addressKey = (address: string) => `address:${address.slice(0, 64)}`;

/** Refused while blocked: wait `retryAfter` seconds. */
export class Blocked extends Error {
  readonly retryAfter: number;
  constructor(retryAfter: number) {
    super("Too many attempts. Wait before trying again.");
    this.retryAfter = retryAfter;
  }
}

export function attemptLimits(repository: Pick<AppsRepository, "credentialAttempts" | "failCredentialAttempt" | "blockCredentialAttempts" | "clearCredentialAttempts">,
  setting: (key: string, fallback: number) => Promise<number>) {
  return {
    /** Refuses while any of the keys is blocked. The answer says nothing of the one named or the credential. */
    async admit(keys: string[], now: number) {
      let until = 0;
      for (const key of keys) until = Math.max(until, (await repository.credentialAttempts(key))?.blockedUntil ?? 0);
      if (until > now) throw new Blocked(Math.ceil((until - now) / 1000));
    },
    /** Counts a failed attempt under the one named and the address, and blocks those over their limit. Answers whether the one named is blocked now. */
    async fail(named: string, address: string, now: number) {
      const limit = await setting("identity.credentialAttempts", 10);
      const first = await setting("identity.credentialLockoutSeconds", 60) * 1000;
      let blocked = false;
      for (const [key, allowed] of [[named, limit], [addressKey(address), limit * ADDRESS_FACTOR]] as const) {
        const failures = await repository.failCredentialAttempt(key, now, now - ATTEMPT_WINDOW);
        if (failures < allowed) continue;
        // Each failure past the limit doubles the delay, up to the window after which the count starts again.
        await repository.blockCredentialAttempts(key, now + Math.min(first * 2 ** Math.min(failures - allowed, 16), ATTEMPT_WINDOW));
        if (key === named) blocked = true;
      }
      return blocked;
    },
    clear: (key: string) => repository.clearCredentialAttempts(key),
  };
}
