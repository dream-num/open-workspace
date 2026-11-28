import { X509Certificate } from "node:crypto";
import type { PlatformKeyStep, PlatformResponse } from "@open-workspace/core/chat-platform";
import { chatCertificates, chatIssuer, keysKeepFor } from "./hosts.ts";
import { id, parsed } from "./json.ts";

/** What `verify` is handed: the issuer the certificates are published for, and each RSA key by its id. */
export interface GoogleChatKeys {
  issuer: string;
  keys: { kid: string; n: string; e: string }[];
}

/** The RSA public key a PEM certificate holds, or nothing when it is not one. */
function rsaKey(pem: unknown): { n: string; e: string } | undefined {
  if (typeof pem !== "string" || !pem.includes("-----BEGIN CERTIFICATE-----")) return undefined;
  try {
    const key = new X509Certificate(pem).publicKey;
    if (key.asymmetricKeyType !== "rsa") return undefined;
    const { n, e } = key.export({ format: "jwk" });
    return id(n) && id(e) ? { n, e } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Google Chat's issuer publishes its certificates at one fixed address, as a JSON object from each key id to a PEM
 * certificate (the samples of "Verify requests from Google Chat" read it so). One read gives the keys; what is kept
 * is each certificate's public key, which is all a signature check needs.
 */
export function googleChatSigningKeys(answers: readonly PlatformResponse[]): PlatformKeyStep {
  if (answers.length === 0) return { read: chatCertificates };
  if (answers.length > 1) return { failed: "unknown" };
  const [{ status, body }] = answers;
  const document = status === 200 && typeof body === "string" ? parsed(body) : undefined;
  if (!document) return { failed: "unknown" };
  const keys: GoogleChatKeys["keys"] = [];
  for (const [kid, pem] of Object.entries(document)) {
    const key = id(kid) ? rsaKey(pem) : undefined;
    if (key) keys.push({ kid, ...key });
  }
  if (!keys.length) return { failed: "unknown" };
  const kept: GoogleChatKeys = { issuer: chatIssuer, keys };
  return { keys: JSON.stringify(kept), keepFor: keysKeepFor };
}

export function readKeys(text: string | undefined): GoogleChatKeys | undefined {
  const value = typeof text === "string" ? parsed(text) : undefined;
  if (!value || value.issuer !== chatIssuer || !Array.isArray(value.keys)) return undefined;
  return value as unknown as GoogleChatKeys;
}
