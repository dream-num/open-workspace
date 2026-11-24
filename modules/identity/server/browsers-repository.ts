import type { BrowserApproval } from "@open-workspace/core/protection";

/*
 * Where approved browsers are kept (EN2, decision 0044): the browsers' public keys, the authenticators that tie their
 * person to them, the approvals of each key for protected places, and the once-only values the proofs use: the nonces
 * the server gave, the ids of proofs already seen, DBSC's challenges and its short-lived credentials. Nothing here is
 * secret: a key is its public part, a credential is kept as its hash.
 */

export interface StoredBrowserKey {
  /** The key's thumbprint (RFC 7638). */
  id: string;
  user: string;
  /** The public JWK, as JSON. */
  jwk: string;
  /** Bound to the TPM or the Secure Enclave by DBSC. */
  hardware: boolean;
  name: string;
  system: string;
  createdAt: number;
  verifiedAt: number;
  provedAt?: number;
  revokedAt?: number;
  revokedBy?: string;
}

/** An authenticator registered to verify a person when a browser asks or verifies again: a passkey's public key. */
export interface StoredAuthenticator {
  id: string;
  user: string;
  publicKey: string;
  algorithm: number;
  signCount: number;
  createdAt: number;
  usedAt?: number;
}

export interface StoredApproval extends BrowserApproval {
  user: string;
  key: string;
}

/** What a once-only value is for. */
export type OnceKind = "nonce" | "proof" | "dbsc-challenge" | "dbsc-credential";

export interface BrowsersRepository {
  key(id: string): Promise<StoredBrowserKey | undefined>;
  keysOf(user: string): Promise<StoredBrowserKey[]>;
  /** Adds a key, or for one of the same person that is not revoked, takes its new name, system and WebAuthn check. Answers whether it is kept. */
  putKey(key: StoredBrowserKey): Promise<boolean>;
  /** A new WebAuthn check with the key. */
  verified(id: string, at: number): Promise<void>;
  /** A proof the key made. */
  proved(id: string, at: number): Promise<void>;
  /** Revokes a key for good: answers whether it was standing. */
  revokeKey(id: string, by: string, at: number): Promise<boolean>;

  authenticators(user: string): Promise<StoredAuthenticator[]>;
  putAuthenticator(authenticator: StoredAuthenticator): Promise<void>;
  useAuthenticator(id: string, signCount: number, at: number): Promise<void>;

  /** The approvals of a key, of a person, or in an organization. */
  approvals(filter: { key?: string; user?: string; workspace?: string }): Promise<StoredApproval[]>;
  /** Puts an approval, one per organization, key and place: a new request replaces a declined, revoked or lapsed one. */
  putApproval(approval: StoredApproval): Promise<void>;
  /** Revokes every approval of a place in an organization: it is no longer protected. */
  forgetPlace(workspace: string, type: string, id: string, by: string, at: number): Promise<void>;

  /** Keeps a once-only value until `expiresAt`. Answers false when it is kept already and has not expired: a replay. */
  claim(id: string, kind: OnceKind, expiresAt: number, now: number, key?: string): Promise<boolean>;
  /** A once-only value that has not expired, with the key it names. */
  find(id: string, kind: OnceKind, now: number): Promise<{ key?: string; expiresAt: number } | undefined>;
  /** Takes a once-only value that has not expired: it is gone afterwards. */
  take(id: string, kind: OnceKind, now: number): Promise<{ key?: string } | undefined>;
  /** Ends every once-only value of a key: its bound credentials end with it. */
  endFor(key: string): Promise<void>;
  /** Forgets what has expired. */
  sweep(now: number): Promise<void>;
  atomically<T>(change: (store: BrowsersRepository) => Promise<T>): Promise<T>;
}
