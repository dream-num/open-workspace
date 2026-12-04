import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { PasskeyCreation, PasskeyRequest } from "@open-workspace/core/accounts";
import { softwareAuthenticator } from "./authenticator.ts";
import { hashPassword, passwordProblem, verifyPassword } from "./password.ts";
import { codeAt, fromBase32, base32, isRecoveryCode, keyUri, matchingStep, newRecoveryCodes, newSecret, recoveryHash, stepAt } from "./totp.ts";
import { PasskeyError, readCbor, verifyAssertion, verifyRegistration } from "./webauthn.ts";

/*
 * The credentials of accounts of the workspace's own (K7): the password's hash, the second step's codes and the
 * passkey's ceremonies. Every password, key and code here is made by the test.
 */

const made = () => `${randomBytes(12).toString("base64url")} river lamp`;

test("a password is kept as a versioned scrypt hash, checked in constant time, and an unknown one costs the same", async () => {
  const password = made();
  const stored = await hashPassword(password);
  assert.match(stored, /^scrypt:1:[\w-]{22}:[\w-]{43}$/);
  assert.ok(!stored.includes(password));
  assert.notEqual(await hashPassword(password), stored, "each hash has its own salt");
  assert.deepEqual(await verifyPassword(password, stored), { ok: true, stale: false });
  assert.deepEqual(await verifyPassword(`${password}x`, stored), { ok: false, stale: false });
  assert.deepEqual(await verifyPassword(password, undefined), { ok: false, stale: false }, "no hash: a stand-in is checked and the answer is no");
  assert.deepEqual(await verifyPassword(password, "scrypt:99:abc:def"), { ok: false, stale: false });
});

test("a password is long rather than complicated, and a common or personal one is refused with the reason", () => {
  assert.equal(passwordProblem("short"), "short");
  // Where an organization turned the strength check off, only the lengths hold.
  assert.equal(passwordProblem("password1234", {}, false), undefined);
  assert.equal(passwordProblem("short", {}, false), "short");
  assert.equal(passwordProblem("x".repeat(129) + "yz"), "long");
  assert.equal(passwordProblem("password1234"), "common");
  assert.equal(passwordProblem("Password1234!"), "common");
  assert.equal(passwordProblem("aaaaaaaaaaaaaaa"), "common");
  assert.equal(passwordProblem("abcdefghijklmnop"), "common");
  assert.equal(passwordProblem("987654321098"), "common");
  assert.equal(passwordProblem("bob.example.2024", { email: "bob.example@example.com" }), "personal");
  assert.equal(passwordProblem("Bob Example 99", { name: "Bob Example" }), "personal");
  assert.equal(passwordProblem("tea kettle on the moon"), undefined, "no rule about kinds of characters");
  assert.equal(passwordProblem("水滴石穿绳锋木断不急不躁"), undefined, "any script counts by its characters");
});

test("a one-time code follows RFC 6238, is good one step either side, and is taken once", () => {
  // RFC 6238, appendix B: the SHA-1 secret "12345678901234567890" at 59 seconds gives 94287082, of which six digits.
  const secret = base32(Buffer.from("12345678901234567890"));
  assert.equal(codeAt(secret, stepAt(59_000)), "287082");
  assert.equal(codeAt(secret, stepAt(1111111109_000)), "081804");
  assert.deepEqual(fromBase32(secret), Buffer.from("12345678901234567890"));
  const mine = newSecret();
  const now = 1_800_000_000_000;
  const step = stepAt(now);
  assert.equal(matchingStep(mine, codeAt(mine, step), now, 0), step);
  assert.equal(matchingStep(mine, codeAt(mine, step - 1), now, 0), step - 1);
  assert.equal(matchingStep(mine, codeAt(mine, step + 2), now, 0), undefined);
  assert.equal(matchingStep(mine, codeAt(mine, step), now, step), undefined, "a code is taken once");
  assert.equal(matchingStep(mine, "12345", now, 0), undefined);
  assert.match(keyUri(mine, "ada@example.com"), /^otpauth:\/\/totp\/Open%20Workspace%3Aada%40example\.com\?secret=[A-Z2-7]+&issuer=Open\+Workspace/);
  const codes = newRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  for (const code of codes) assert.ok(isRecoveryCode(code), code);
  assert.equal(recoveryHash(codes[0].toUpperCase().replaceAll("-", "")), recoveryHash(codes[0]));
});

const expected = { origin: "https://workspace.example.com", rpId: "workspace.example.com" };
const creation = (challenge: string): PasskeyCreation => ({
  challenge, rp: { id: expected.rpId, name: "Open Workspace" }, user: { id: Buffer.from("u-ada").toString("base64url"), name: "ada@example.com", displayName: "Ada" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
  attestation: "none", excludeCredentials: [], timeout: 300_000,
});
const request = (challenge: string): PasskeyRequest => ({ challenge, rpId: expected.rpId, timeout: 300_000, userVerification: "required", allowCredentials: [] });

for (const kind of ["ES256", "EdDSA"] as const) {
  test(`a passkey (${kind}) registers with no attestation and signs in, and every check refuses what it should`, () => {
    const device = softwareAuthenticator(kind);
    const challenge = randomBytes(32).toString("base64url");
    const registered = verifyRegistration(device.create(creation(challenge), expected.origin), challenge, expected);
    assert.equal(registered.algorithm, kind === "ES256" ? -7 : -8);
    assert.equal(registered.id, device.id);
    assert.throws(() => verifyRegistration(device.create(creation(challenge), expected.origin), "another", expected), PasskeyError);
    assert.throws(() => verifyRegistration(device.create(creation(challenge), "https://elsewhere.example"), challenge, expected), /another site/);
    assert.throws(() => verifyRegistration(device.create(creation(challenge), expected.origin, { format: "packed" }), challenge, expected), /without attestation/);
    assert.throws(() => verifyRegistration(device.create(creation(challenge), expected.origin, { verified: false }), challenge, expected), /did not verify/);

    const again = randomBytes(32).toString("base64url");
    const signedIn = verifyAssertion(device.get(request(again), expected.origin), again, registered, expected);
    assert.equal(signedIn.signCount, 1);
    const stored = { ...registered, signCount: signedIn.signCount };
    assert.throws(() => verifyAssertion(device.get(request(again), expected.origin, { counter: 1 }), again, stored, expected), /went back/);
    assert.throws(() => verifyAssertion(device.get(request(again), expected.origin), "another", stored, expected), /another challenge/);
    assert.throws(() => verifyAssertion(device.get(request(again), expected.origin, { rpId: "elsewhere.example" }), again, stored, expected), /another site/);
    const forged = device.get(request(again), expected.origin);
    forged.response.signature = Buffer.alloc(64, 1).toString("base64url");
    assert.throws(() => verifyAssertion(forged, again, stored, expected), /signature/);
    // Another device's key does not sign for this one.
    const other = softwareAuthenticator(kind);
    other.create(creation(again), expected.origin);
    const borrowed = other.get(request(again), expected.origin);
    assert.throws(() => verifyAssertion({ ...borrowed, id: registered.id }, again, stored, expected), PasskeyError);
  });
}

test("CBOR that is short, nested too deeply or not WebAuthn's is refused", () => {
  assert.throws(() => readCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])), /ends too soon/);
  assert.throws(() => readCbor(Buffer.alloc(40, 0x81)), /nested too deeply/);
  assert.throws(() => readCbor(Buffer.from([0xf9, 0, 0])), /Floating-point/);
  assert.deepEqual(readCbor(Buffer.from([0xa1, 0x61, 0x61, 0x20])).value, new Map([["a", -1]]));
});
