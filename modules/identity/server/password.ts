import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { PASSWORD_MAX, PASSWORD_MIN, type PasswordProblem } from "@open-workspace/core/accounts";

/*
 * Passwords, kept only as a memory-hard hash (ACC-002, CFG-05). `crypto.scrypt` is Node's own, so no dependency
 * is needed. A hash is written `scrypt:<version>:<salt>:<key>`, both in base64url, and the version names the
 * parameters it was made with. To raise them, add a version and make it the current one: a hash of an older
 * version still checks, and is made again with the current one at the person's next sign-in.
 *
 * Version 1 is OWASP's Password Storage Cheat Sheet's floor for scrypt: N = 2^17, r = 8, p = 1, which takes
 * 128 MiB and a few hundred milliseconds a hash. At most two hashes run at once, so that many attempts together
 * cost time and not the server's memory.
 *
 * Nothing here logs, returns or keeps a password.
 */

interface Parameters { N: number; r: number; p: number; keyLength: number; saltLength: number }
const VERSIONS: Record<number, Parameters> = {
  1: { N: 2 ** 17, r: 8, p: 1, keyLength: 32, saltLength: 16 },
};
export const CURRENT_VERSION = 1;

const RUNNING_AT_ONCE = 2;
let running = 0;
const waiting: (() => void)[] = [];
async function gated<T>(work: () => Promise<T>): Promise<T> {
  if (running >= RUNNING_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function derive(password: string, salt: Buffer, parameters: Parameters): Promise<Buffer> {
  const options: ScryptOptions = { N: parameters.N, r: parameters.r, p: parameters.p, maxmem: 128 * parameters.N * parameters.r * 2 };
  return gated(() => new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, parameters.keyLength, options, (error, key) => error ? reject(error) : resolve(key));
  }));
}

/** The hash of a password as it is kept. */
export async function hashPassword(password: string, version = CURRENT_VERSION): Promise<string> {
  const parameters = VERSIONS[version];
  const salt = randomBytes(parameters.saltLength);
  const key = await derive(password, salt, parameters);
  return `scrypt:${version}:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

/** A hash of a password nobody has, made once, that an unknown account is checked against at the same cost. */
let standInHash: Promise<string> | undefined;
const standIn = () => standInHash ??= hashPassword(randomBytes(32).toString("base64url"));

/**
 * Whether `password` is the one `stored` was made from. With no hash, a stand-in is checked at the same cost and the
 * answer is no, so a missing account or password takes as long as a wrong one. `stale` says the hash should be made
 * again with the current parameters.
 */
export async function verifyPassword(password: string, stored: string | undefined): Promise<{ ok: boolean; stale: boolean }> {
  const kept = stored ?? await standIn();
  const [scheme, version, salt, key] = kept.split(":");
  const parameters = VERSIONS[Number(version)];
  if (scheme !== "scrypt" || !parameters || !salt || !key) {
    await verifyPassword(password, undefined);
    return { ok: false, stale: false };
  }
  const expected = Buffer.from(key, "base64url");
  const presented = await derive(password, Buffer.from(salt, "base64url"), { ...parameters, keyLength: expected.length });
  const ok = stored !== undefined && expected.length === presented.length && timingSafeEqual(expected, presented);
  return { ok, stale: ok && Number(version) !== CURRENT_VERSION };
}

/*
 * Passwords people choose most often that are long enough to pass the length rule, from the lists published of
 * leaked passwords. Short ones are refused by length already; a password is compared in lower case.
 */
const COMMON = new Set([
  "123456789012", "1234567890123", "12345678901234", "123456789123", "1234567891011", "111111111111", "000000000000", "123123123123",
  "password1234", "password12345", "password123456", "passwordpassword", "password1234567", "1qaz2wsx3edc", "1q2w3e4r5t6y", "1q2w3e4r5t6y7u8i",
  "qwertyuiop123", "qwertyuiopasdfghjkl", "qwertyuiopasdf", "qwerty123456", "qwertyqwerty", "qwerty12345678", "asdfghjkl123", "zxcvbnm123456",
  "iloveyou1234", "iloveyouiloveyou", "letmein12345", "welcome12345", "welcome123456", "administrator", "administrator1", "changeme1234",
  "abc123456789", "abcdefghijkl", "abcdefghijklm", "abcd12345678", "football1234", "baseball1234", "princess1234", "sunshine1234",
  "superman1234", "trustno11234", "dragon123456", "monkey123456", "master123456", "starwars1234", "pokemon12345", "liverpool123",
  "chocolate123", "computer1234", "internet1234", "michael12345", "jessica12345", "whatever1234", "passw0rd1234", "p@ssw0rd1234",
  "p@ssword1234", "1234qwerasdf", "qazwsxedcrfv", "q1w2e3r4t5y6", "a1b2c3d4e5f6", "aaaaaaaaaaaa", "987654321098", "098765432109",
  "openworkspace", "openworkspace1", "workspace123", "workspace1234", "correcthorsebatterystaple", "thequickbrownfox", "letmeinletmein",
]);

/** Whether the text is one character over and over, or a run up or down a row of digits, letters or keys. */
function trivial(text: string) {
  if (/^(.)\1+$/u.test(text)) return true;
  const rows = ["0123456789012345678901234567890", "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnm", "1qaz2wsx3edc4rfv5tgb6yhn7ujm"];
  return rows.some((row) => row.includes(text) || [...row].reverse().join("").includes(text));
}

/**
 * Why a password is not taken, or `undefined`. Long rather than complicated: 8 to 128 characters and no rules about
 * kinds of characters (NIST SP 800-63B, section 3.1.1.2), refused when it is commonly used, trivial, or the person's
 * own address or name, unless `strong` is false, where an organization's policy turned Google's strength check off.
 */
export function passwordProblem(password: string, person: { email?: string; name?: string } = {}, strong = true): PasswordProblem | undefined {
  const length = [...password].length;
  if (length < PASSWORD_MIN) return "short";
  if (length > PASSWORD_MAX) return "long";
  if (!strong) return undefined;
  const plain = password.toLowerCase().normalize("NFKC");
  if (COMMON.has(plain) || COMMON.has(plain.replace(/[\s!.?]+$/u, "")) || trivial(plain)) return "common";
  const squeezed = plain.replace(/[^\p{L}\p{N}]/gu, "");
  const own = [person.email?.toLowerCase(), person.email?.split("@")[0]?.toLowerCase(), person.name?.toLowerCase()]
    .map((value) => value?.replace(/[^\p{L}\p{N}]/gu, "")).filter((value): value is string => Boolean(value && value.length >= 3));
  // Their own name or address, alone or with a few characters around it.
  if (own.some((value) => squeezed.includes(value) && squeezed.length - value.length < 6)) return "personal";
  return undefined;
}
