import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { PasswordPolicy, PasswordProblem } from "@open-workspace/core/accounts";
import { PASSWORD_MAX, PASSWORD_MIN, passwordPolicyKeys } from "@open-workspace/core/accounts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { passwordProblem, verifyPassword } from "./password.ts";
import type { AccountsRepository, StoredPassword } from "./repository.ts";

/*
 * An organization's password policy (BP18; ADP-020, ADP-021; ../DESIGN.md "Password policy"): the least and greatest
 * length, whether strong passwords are enforced, whether a password used before may be chosen again and how many are
 * remembered, after how many days one expires, and whether one that no longer complies must be changed at the next
 * sign-in, after Google's Password management.
 *
 * A password is an account's, and an account may be in several organizations: the strictest of its organizations'
 * policies holds for it. A policy that cannot be read refuses the password rather than taking a looser one.
 */

export { passwordPolicyKeys };

const DAY = 24 * 60 * 60 * 1000;
/** The most passwords the history keeps (the database keeps as many). */
export const PASSWORD_HISTORY = 24;
const organization = ["organization" as const];

/**
 * Google's Password management: a least length of 8 to 100 characters, 8 unless changed; strong passwords enforced
 * unless turned off; reuse refused and no expiry unless the organization says so. The greatest length is the
 * workspace's own, 128. Google publishes no length of the history reuse is checked against: Microsoft's "Enforce
 * password history", 24 by default, is taken (AGENTS.md, "A number is not a question").
 */
export const passwordPolicySettings: ConfigDefinition[] = [{
  key: passwordPolicyKeys.minLength, version: 1, type: "integer", label: "Least password length",
  description: "The fewest characters a workspace password may have, in this organization. 8 unless changed, as in Google Workspace; up to 100.",
  default: PASSWORD_MIN, minimum: PASSWORD_MIN, maximum: 100, scopes: organization, effect: "live",
}, {
  key: passwordPolicyKeys.maxLength, version: 1, type: "integer", label: "Greatest password length",
  description: "The most characters a workspace password may have, in this organization. 128 unless changed.",
  default: PASSWORD_MAX, minimum: PASSWORD_MIN, maximum: PASSWORD_MAX, scopes: organization, effect: "live",
}, {
  key: passwordPolicyKeys.strong, version: 1, type: "boolean", label: "Enforce strong passwords",
  description: "When on, the default as in Google Workspace, a commonly used or trivial password, or one made of the member's own name or address, is refused at any length.",
  default: true, scopes: organization, effect: "live",
}, {
  key: passwordPolicyKeys.reuse, version: 1, type: "boolean", label: "Allow password reuse",
  description: "When off, the default, a member cannot choose a password they used before: the current one or one of those before it that the history keeps.",
  default: false, scopes: organization, effect: "live",
}, {
  key: passwordPolicyKeys.history, version: 1, type: "integer", label: "Passwords remembered",
  description: "Where reuse is off, how many passwords, the current one included, a new one may not repeat. 24 unless changed, Microsoft's default, since Google publishes none; 1 to 24.",
  default: PASSWORD_HISTORY, minimum: 1, maximum: PASSWORD_HISTORY, scopes: organization, effect: "live",
}, {
  key: passwordPolicyKeys.expiryDays, version: 1, type: "integer", label: "Days before a password expires",
  description: "Days after a workspace password was chosen that its member must choose another at their next sign-in. 0, the default as in Google Workspace: never.",
  default: 0, minimum: 0, maximum: 365, scopes: organization, effect: "live",
}, {
  key: passwordPolicyKeys.enforceAtNextSignIn, version: 1, type: "boolean", label: "Enforce the password policy at next sign-in",
  description: "When on, a member whose password's length the policy no longer allows must choose another at their next sign-in. When off, the policy holds for the next password they choose.",
  default: false, scopes: organization, effect: "live",
}];

/** The workspace's own, where nothing else is known. */
export const DEFAULT_POLICY: PasswordPolicy = { minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX, reuse: false, expiryDays: 0, enforceAtNextSignIn: false, strong: true, history: PASSWORD_HISTORY };

/**
 * The strictest of several policies: the longest least length, the shortest greatest, reuse only where all allow it,
 * the longest history, strength where any asks it, the soonest expiry.
 */
export function strictest(policies: PasswordPolicy[]): PasswordPolicy {
  if (!policies.length) return DEFAULT_POLICY;
  const expiries = policies.map((policy) => policy.expiryDays).filter((days) => days > 0);
  const minLength = Math.max(...policies.map((policy) => policy.minLength));
  return {
    // Lengths that leave no password between them would lock everyone out: the least length wins.
    minLength, maxLength: Math.max(minLength, Math.min(...policies.map((policy) => policy.maxLength))),
    reuse: policies.every((policy) => policy.reuse), expiryDays: expiries.length ? Math.min(...expiries) : 0,
    enforceAtNextSignIn: policies.some((policy) => policy.enforceAtNextSignIn),
    strong: policies.some((policy) => policy.strong), history: Math.max(...policies.map((policy) => policy.history)),
  };
}

/** How a kept length stands against a policy. */
export function lengthAgainst(policy: PasswordPolicy, length: number | undefined): "compliant" | "short" | "long" | "unknown" {
  if (length === undefined) return "unknown";
  return length < policy.minLength ? "short" : length > policy.maxLength ? "long" : "compliant";
}

/** Whether a password has expired under a policy. */
export const expired = (policy: PasswordPolicy, password: Pick<StoredPassword, "changedAt">, now: number) =>
  policy.expiryDays > 0 && now - password.changedAt > policy.expiryDays * DAY;

export function passwordPolicies(configuration: ConfigurationService | undefined, repository: AccountsRepository) {
  /** One organization's policy. Throws where it cannot be read. */
  async function of(workspace: string): Promise<PasswordPolicy> {
    if (!configuration) return DEFAULT_POLICY;
    const at = { organization: workspace };
    const [minLength, maxLength, reuse, expiryDays, enforceAtNextSignIn, strong, history] = await Promise.all([
      configuration.value<number>(passwordPolicyKeys.minLength, at), configuration.value<number>(passwordPolicyKeys.maxLength, at),
      configuration.value<boolean>(passwordPolicyKeys.reuse, at), configuration.value<number>(passwordPolicyKeys.expiryDays, at),
      configuration.value<boolean>(passwordPolicyKeys.enforceAtNextSignIn, at), configuration.value<boolean>(passwordPolicyKeys.strong, at),
      configuration.value<number>(passwordPolicyKeys.history, at),
    ]);
    return strictest([{
      minLength: minLength ?? DEFAULT_POLICY.minLength, maxLength: maxLength ?? DEFAULT_POLICY.maxLength, reuse: reuse ?? false,
      expiryDays: expiryDays ?? 0, enforceAtNextSignIn: enforceAtNextSignIn ?? false, strong: strong ?? true, history: history ?? PASSWORD_HISTORY,
    }]);
  }
  return {
    of,
    /** The policy that holds for an account in these organizations: the strictest of theirs. */
    async forOrganizations(workspaces: string[]): Promise<PasswordPolicy> {
      return strictest(await Promise.all(workspaces.map(of)));
    },
    /**
     * Why a password is not taken for this person under this policy, or `undefined`: the policy's lengths, its strength
     * check, and, where reuse is refused, the current password and as many before it as the policy remembers.
     */
    async problem(password: string, policy: PasswordPolicy, person: { userId?: string; email?: string; name?: string }): Promise<PasswordProblem | undefined> {
      const length = [...password].length;
      if (length < policy.minLength) return "short";
      if (length > policy.maxLength) return "long";
      const own = passwordProblem(password, person, policy.strong);
      if (own) return own;
      if (policy.reuse || !person.userId) return undefined;
      const current = await repository.password(person.userId);
      // The history counts the current password among those remembered, as Windows' does.
      const remembered = [...current ? [current.hash] : [], ...await repository.passwordHistory(person.userId)].slice(0, policy.history);
      for (const hash of remembered) {
        if ((await verifyPassword(password, hash)).ok) return "reused";
      }
      return undefined;
    },
    /** Whether a password asks to be changed at this sign-in, and why. */
    owed(policy: PasswordPolicy, password: StoredPassword | undefined, now: number): "expired" | "policy" | undefined {
      if (!password) return undefined;
      if (expired(policy, password, now)) return "expired";
      if (policy.enforceAtNextSignIn) {
        const standing = lengthAgainst(policy, password.length);
        if (standing === "short" || standing === "long") return "policy";
      }
      return undefined;
    },
  };
}
