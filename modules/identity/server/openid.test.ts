import assert from "node:assert/strict";
import { test } from "node:test";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { AppsRepository, StoredSigningKey } from "./apps-repository.ts";
import { acceptableToolAddress, ID_TOKEN_LIFE, signedInAfter, signingKeys, signInParameters, signInScopes } from "./openid.ts";

/*
 * The parts of the sign-in service (K8) that need no server: what a request may carry, and how signing keys are made,
 * published ahead, rotated and forgotten over time. The keys live in a store of this file's, which keeps rows as the
 * databases do (their own contract tests hold them, server/testing.ts), and in sealed secrets kept in a map.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function store() {
  let rows: StoredSigningKey[] = [];
  const repository = {
    signingKeys: async () => rows.filter((key) => key.withdrawnAt === undefined).sort((left, right) => left.signsFrom - right.signsFrom || left.kid.localeCompare(right.kid)),
    putSigningKey: async (key: StoredSigningKey) => { rows.push({ ...key }); },
    retireSigningKeys: async (except: string, at: number) => {
      for (const key of rows) if (key.kid !== except && key.retiredAt === undefined && key.signsFrom <= at) key.retiredAt = at;
    },
    withdrawSigningKeys: async (except: string, at: number) => rows.filter((key) => key.kid !== except && key.withdrawnAt === undefined).map((key) => { key.withdrawnAt = at; return key.kid; }),
    dropSigningKeys: async (before: number) => {
      const dropped = rows.filter((key) => key.withdrawnAt !== undefined || (key.retiredAt !== undefined && key.retiredAt <= before));
      rows = rows.filter((key) => !dropped.includes(key));
      return dropped.map((key) => key.privateKey);
    },
  } as unknown as AppsRepository;
  const sealed = new Map<string, string>();
  let next = 0;
  const secrets: SecretStore = {
    async write(value, reference) {
      const id = reference ?? `secret:00000000-0000-0000-0000-${String(next++).padStart(12, "0")}`;
      if (value) sealed.set(id, value);
      else sealed.delete(id);
      return id;
    },
    read: async (reference) => sealed.get(reference),
  };
  return { repository, secrets, sealed, rows: () => rows };
}

test("a sign-in asks for openid and the details alone, and carries nonce, prompt and max_age as the specification has them", () => {
  assert.deepEqual(signInScopes("email openid groups email"), ["openid", "email", "groups"]);
  assert.equal(signInScopes("profile email"), undefined, "a sign-in without openid is none");
  assert.equal(signInScopes("openid read"), undefined, "an app's scopes are not a sign-in's");
  assert.equal(signInScopes(undefined), undefined);

  assert.deepEqual(signInParameters({ nonce: "n", prompt: "login consent", max_age: "300" }), { nonce: "n", prompt: ["login", "consent"], maxAge: 300 });
  assert.equal(typeof signInParameters({ prompt: "none login" }), "string", "prompt=none stands alone");
  assert.equal(typeof signInParameters({ prompt: "always" }), "string");
  assert.equal(typeof signInParameters({ max_age: "-1" }), "string");
  assert.equal(typeof signInParameters({ nonce: "x".repeat(513) }), "string");
  // The earliest sign-in that counts: max_age before now, or the moment prompt=login was seen.
  assert.equal(signedInAfter({ prompt: [], maxAge: 60 }, 100_000), 40_000);
  assert.equal(signedInAfter({ prompt: ["login"], authAfter: 90_000, maxAge: 60 }, 100_000), 90_000);
  assert.equal(signedInAfter({ prompt: [] }, 100_000), 0);
  assert.equal(signedInAfter({ prompt: ["login"] }, 100_000), 100_000, "prompt=login without the endpoint's stamp asks for a sign-in from now");
  assert.equal(signedInAfter({ prompt: [], maxAge: 0, authAfter: 70_000 }, 100_000), 70_000, "the stamp stands for max_age, so a sign-in after it counts");
});

test("a tool's addresses are HTTPS, or HTTP at a loopback address, with nothing that would make them compare loosely", () => {
  for (const good of ["https://wiki.example.com/callback", "http://127.0.0.1:8080/cb", "http://localhost/cb", "http://[::1]:9/cb"]) assert.equal(acceptableToolAddress(good), true, good);
  for (const bad of ["http://wiki.example.com/callback", "https://wiki.example.com/cb#x", "https://user:pw@wiki.example.com/cb", "javascript:alert(1)", "wiki", "com.example.app:/cb"]) {
    assert.equal(acceptableToolAddress(bad), false, bad);
  }
});

test("a signing key is sealed, the next one is published an hour before it signs, and a retired one is forgotten a day after its last token ran out", async () => {
  const { repository, secrets, sealed, rows } = store();
  let days = 90;
  const keys = signingKeys({ repository, secrets, rotationDays: async () => days });
  const start = Date.UTC(2026, 0, 1);

  // The first key is made when first needed; only its reference is in the row, its private half sealed.
  const first = await keys.current(start);
  assert.match(first.privateKey, /^secret:/);
  assert.match(sealed.get(first.privateKey)!, /BEGIN PRIVATE KEY/);
  assert.equal(first.publicKey.includes("\"d\""), false, "the row's public key has no private part");
  const jwks = await keys.jwks(start);
  assert.deepEqual(jwks.keys.map((key) => [key.kid, key.alg, key.use, key.kty]), [[first.kid, "RS256", "sig", "RSA"]]);

  // A token it signs verifies; one with another algorithm, or changed, does not.
  const token = await keys.sign({ sub: "ada" }, start);
  assert.deepEqual((await keys.verify(token, start))?.sub, "ada");
  const [, body, signature] = token.split(".");
  const none = `${Buffer.from(JSON.stringify({ alg: "none", kid: first.kid })).toString("base64url")}.${body}.`;
  assert.equal(await keys.verify(none, start), undefined);
  const changed = `${token.split(".")[0]}.${Buffer.from(JSON.stringify({ sub: "eve" })).toString("base64url")}.${signature}`;
  assert.equal(await keys.verify(changed, start), undefined);

  // An hour before its time is up, the next key is published, and does not sign yet.
  const due = start + 90 * DAY - HOUR;
  assert.equal((await keys.current(due - 1)).kid, first.kid);
  assert.equal((await keys.jwks(due - 1)).keys.length, 1);
  assert.equal((await keys.current(due)).kid, first.kid);
  const published = (await keys.jwks(due)).keys.map((key) => key.kid);
  assert.equal(published.length, 2);
  const second = published.find((kid) => kid !== first.kid)!;
  // An hour later the new key signs, and the first is retired but still published for what it signed.
  assert.equal((await keys.current(due + HOUR)).kid, second);
  assert.equal(rows().find((key) => key.kid === first.kid)?.retiredAt, due + HOUR);
  assert.ok(await keys.verify(token, due + HOUR));
  const lastFromFirst = due + HOUR;
  assert.deepEqual((await keys.jwks(lastFromFirst + ID_TOKEN_LIFE + DAY - 1)).keys.length, 2);
  // Past the last token's life and a day, it is dropped and its sealed half forgotten.
  await keys.current(lastFromFirst + ID_TOKEN_LIFE + DAY);
  assert.deepEqual((await keys.jwks(lastFromFirst + ID_TOKEN_LIFE + DAY)).keys.map((key) => key.kid), [second]);
  assert.equal(sealed.has(first.privateKey), false);

  // A shorter period from the deployment's setting holds from the next signature.
  days = 1;
  const soon = lastFromFirst + ID_TOKEN_LIFE + DAY;
  await keys.current(soon);
  assert.equal((await keys.jwks(soon)).keys.length, 2, "the next key is published at once, since the current one is older than a day");

  // Rotating at once, withdrawing: only the new key is published, and what the others signed no longer verifies.
  const later = await keys.sign({ sub: "ada" }, soon);
  const { key, withdrawn } = await keys.rotate(true, soon + 1);
  assert.equal(withdrawn.length, 2);
  assert.deepEqual((await keys.jwks(soon + 1)).keys.map((entry) => entry.kid), [key.kid]);
  assert.equal(await keys.verify(later, soon + 1), undefined);
  assert.equal((await keys.current(soon + 1)).kid, key.kid);
  assert.equal(sealed.size, 1, "the withdrawn keys' sealed halves are forgotten");
});

test("without sealed secrets there is nowhere to keep a key, and nothing is signed", async () => {
  const { repository } = store();
  const keys = signingKeys({ repository, rotationDays: async () => 90 });
  await assert.rejects(keys.sign({ sub: "ada" }, Date.now()), /no sealed secrets/);
});
