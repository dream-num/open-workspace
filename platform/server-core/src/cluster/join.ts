import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync,
  randomBytes, sign, timingSafeEqual, verify, X509Certificate,
} from "node:crypto";
import type { JoinAnswer, JoinClaims, JoinRequest, JoinToken, NodeConfiguration } from "@open-workspace/core/cluster";
import { fingerprintOf, makeNodeKeys, verifyIssued } from "./x509.ts";

/*
 * Joining, as both sides see it (N2; design, section 8). The machine never sends its token's secret: it names the
 * token by the secret's hash and proves it holds it with an HMAC of what it asks for, so a machine in the middle
 * learns nothing it could join with. The cluster answers with its authority's certificate, which the machine checks
 * against the fingerprint in the token, a certificate for the machine's own key, and the configuration of its roles
 * sealed to a key only the machine holds, all signed by the authority. A machine in the middle can therefore neither
 * pose as the cluster nor read what the machine is given, whether the way in is HTTPS or not.
 */

const b64 = (bytes: Buffer) => bytes.toString("base64url");
export const lookupOf = (secret: string) => b64(createHash("sha256").update(secret).digest());
export const proofOf = (secret: string, claims: JoinClaims) => b64(createHmac("sha256", secret).update(JSON.stringify(claims)).digest());
const sameText = (left: string, right: string) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The machine's side: its keys and what it sends. The private halves stay with it. */
export function makeJoinRequest(token: JoinToken, claims: Omit<JoinClaims, "publicKey" | "exchangeKey" | "nonce">) {
  const keys = makeNodeKeys();
  const exchange = generateKeyPairSync("x25519");
  const full: JoinClaims = {
    ...claims, publicKey: keys.publicKey, exchangeKey: exchange.publicKey.export({ type: "spki", format: "pem" }) as string,
    nonce: b64(randomBytes(18)),
  };
  const request: JoinRequest = {
    cluster: token.cluster, lookup: lookupOf(token.secret), proof: proofOf(token.secret, full),
    possession: b64(sign("sha256", Buffer.from(JSON.stringify(full)), keys.privateKey)), claims: full,
  };
  return { request, privateKey: keys.privateKey, exchangeKey: exchange.privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

/** The cluster's side: whether the request holds the token's secret and the key it asks a certificate for. */
export function checkJoinRequest(request: JoinRequest, secret: string): boolean {
  if (!sameText(request.proof, proofOf(secret, request.claims))) return false;
  try {
    return verify("sha256", Buffer.from(JSON.stringify(request.claims)), request.claims.publicKey, Buffer.from(request.possession, "base64url"));
  } catch {
    return false;
  }
}

const signed = (answer: Omit<JoinAnswer, "signature">, nonce: string) =>
  Buffer.from(JSON.stringify([nonce, answer.node, answer.cluster, answer.certificate, answer.sealed]));

/** The cluster's side: the answer, sealed to the machine and signed by the authority. */
export function makeJoinAnswer(input: { node: string; cluster: string; authority: string; authorityKey: string; certificate: string; configuration: NodeConfiguration; claims: JoinClaims }): JoinAnswer {
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: createPublicKey(input.claims.exchangeKey) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(input.claims.nonce), "open-workspace join", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(input.configuration)), cipher.final()]);
  const sealed = { key: ephemeral.publicKey.export({ type: "spki", format: "pem" }) as string, iv: b64(iv), data: b64(data), tag: b64(cipher.getAuthTag()) };
  const answer = { node: input.node, cluster: input.cluster, authority: input.authority, certificate: input.certificate, sealed };
  return { ...answer, signature: b64(sign("sha256", signed(answer, input.claims.nonce), createPrivateKey(input.authorityKey))) };
}

/** Why the machine refused what came back. */
export class JoinAnswerRefused extends Error {}

/** The machine's side: checks who answered, then opens what it was given. */
export function openJoinAnswer(answer: JoinAnswer, token: JoinToken, claims: JoinClaims, exchangeKey: string): NodeConfiguration {
  let authority: X509Certificate;
  try { authority = new X509Certificate(answer.authority); } catch { throw new JoinAnswerRefused("The answer carries no certificate of an authority."); }
  if (fingerprintOf(answer.authority) !== token.fingerprint) {
    throw new JoinAnswerRefused("The cluster that answered is not the one the token was made for: its authority's fingerprint differs. Nothing was kept.");
  }
  const { signature, ...rest } = answer;
  if (!verify("sha256", signed(rest, claims.nonce), authority.publicKey, Buffer.from(signature, "base64url"))) {
    throw new JoinAnswerRefused("The answer is not signed by the cluster's authority. Nothing was kept.");
  }
  const issued = verifyIssued(answer.authority, answer.certificate);
  if (!issued || issued.node !== answer.node || !issued.publicKey.equals(createPublicKey(claims.publicKey))) {
    throw new JoinAnswerRefused("The certificate in the answer is not this machine's. Nothing was kept.");
  }
  const shared = diffieHellman({ privateKey: createPrivateKey(exchangeKey), publicKey: createPublicKey(answer.sealed.key) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(claims.nonce), "open-workspace join", 32));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(answer.sealed.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(answer.sealed.tag, "base64url"));
  const text = Buffer.concat([decipher.update(Buffer.from(answer.sealed.data, "base64url")), decipher.final()]).toString("utf8");
  return JSON.parse(text) as NodeConfiguration;
}
