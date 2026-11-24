import type { ExecutionContext } from "@open-workspace/core/context";
import type { BrowserApproval, BrowserProof, BrowserView } from "@open-workspace/core/protection";
import { token } from "./module.ts";

/*
 * Approved browsers (EN2, decision 0044). The identity module keeps the browsers' keys, the WebAuthn checks that tie
 * them to their person, the proofs, and the approvals; the authorization module decides whether protected content
 * reaches a request, and lets approvers approve, decline and revoke within the places they approve for. They meet
 * here, so that neither imports the other.
 *
 * A request's verified proof travels on its principal under `principalBrowser`, and `contextFor` puts it on the
 * execution context as `browser`: the same way the caller's language travels, without a field on the wire's Principal.
 */

/** Where `identify` puts the browser proof it verified on the principal it answers. */
export const principalBrowser = Symbol("principal browser");
export type WithBrowser = { [principalBrowser]?: BrowserProof };

/** A browser's key as it stands now: what the protection check asks on every read and every few seconds of a connection. */
export interface BrowserStanding {
  key: string;
  user: string;
  hardware: boolean;
  /** The last WebAuthn check with user verification for this key. */
  verifiedAt: number;
  /** The last proof the key made, on any request. */
  provedAt: number;
  approvals: BrowserApproval[];
}

/** A place an approval names. */
export interface PlaceRef { type: string; id: string }

export interface BrowserKeys {
  /** The key's standing, or `undefined` once it is revoked or was never the person's. */
  standing(user: string, key: string): Promise<BrowserStanding | undefined>;
  /**
   * The browsers that have approvals in the organization for any of these places (by `type:id`), each with only those
   * approvals: what an approver of those places is shown (EAT-12). `state` narrows to browsers with an approval in it.
   */
  list(workspace: string, places: ReadonlySet<string>, state?: "pending" | "approved"): Promise<BrowserView[]>;
  /**
   * Approves or declines a person's key for places it asked for, in the context's organization. An approval lasts until
   * `expiresAt(place)`. Answers the browser with its approvals for those places, or `undefined` for no such browser.
   */
  decide(context: ExecutionContext, user: string, key: string, places: PlaceRef[], decision: "approved" | "declined", expiresAt?: (place: PlaceRef) => number): Promise<BrowserView | undefined>;
  /**
   * Revokes a person's key: its approvals for these places, or, without places, the whole key with every approval
   * and bound credential, in every organization (ENT-026).
   */
  revoke(context: ExecutionContext, user: string, key: string, places?: PlaceRef[]): Promise<BrowserView | undefined>;
  /** Ends the approvals for a place that is no longer protected. */
  forget(workspace: string, place: PlaceRef): Promise<void>;
}

export const BROWSER_KEYS = token<BrowserKeys>("identity.browsers", "people's approved browsers and their keys");
