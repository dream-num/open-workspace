import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { signInRequirementKeys } from "@open-workspace/core/accounts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { SignInWay, StoredPasskey } from "./repository.ts";

/*
 * What an organization requires of how its members sign in (BP18; ADP-010, ADP-011; ../DESIGN.md "Sign-in
 * requirements"): a second step, and for chosen people a security key.
 *
 * Each requirement is a limit an organization sets for everyone and a group may only make stricter, so that the
 * strictest of a member's groups holds for them. It is checked where a session is read: a session that did not
 * present what is required is nobody's until its person enrolls or signs in again with it. A session of the company's
 * sign-in service is not asked: the provider answers for how its people sign in.
 *
 * Whether a passkey is a security key is what its authenticator said of itself when it was made and says again at
 * each sign-in (WebAuthn's backup-eligible flag). The workspace takes passkeys without attestation, so this is the
 * authenticator's word and not a manufacturer's certificate (../DESIGN.md, Open).
 */

export const requirementKeys = signInRequirementKeys;

const DAY = 24 * 60 * 60 * 1000;

export const requirementSettings: ConfigDefinition[] = [{
  key: requirementKeys.secondStep, version: 1, type: "enum", options: ["required", "optional"], label: "Second step when signing in",
  description: "required: a member who signs in with a workspace password must also give a code from their authenticator app, or sign in with a passkey; one who has no second step sets it up at their next sign-in before anything else. optional: each person decides. A group may require it where the organization does not. Members who sign in through the company's sign-in service are not affected: it answers for how they sign in.",
  default: "optional", scopes: ["organization", "group"], narrows: true, effect: "live",
}, {
  // Google lets a group's setting override the organization's, turning 2-Step Verification off for that group. Group
  // values here may only narrow, so the exemption is a switch a group turns off; a member of any exempt group is exempt.
  key: requirementKeys.secondStepApplies, version: 1, type: "boolean", label: "Second step asked of this group",
  description: "Off for a group: its members are not asked the second step even where the organization requires it, as in Google Workspace a group's setting overrides the organization's. On unless changed. A member of any group that turns it off is not asked. It does not touch a security key a group requires.",
  default: true, scopes: ["group"], narrows: true, effect: "live",
}, {
  key: requirementKeys.from, version: 1, type: "string", label: "Second step required from",
  description: "A date as YYYY-MM-DD from which the requirement holds, so that people can be told first. Not set: at once. A value that is not a date counts as at once.",
  scopes: ["organization"], effect: "live",
}, {
  // Google's "New user enrollment period" offers none, a day, a week, two weeks and one, three or six months.
  key: requirementKeys.enrollmentDays, version: 1, type: "integer", label: "Days a new member has to set up the second step",
  description: "Days after their account was made that a new member may sign in without the second step or a security key, to set it up. 0, the default as in Google Workspace: none.",
  default: 0, minimum: 0, maximum: 180, scopes: ["organization"], effect: "live",
}, {
  key: requirementKeys.securityKey, version: 1, type: "enum", options: ["required", "optional"], label: "Security key when signing in",
  description: "required: a member signs in with a security key, a passkey whose authenticator says it cannot be backed up or synced; a password, a code or a synced passkey is not enough. optional: not asked. Set it for a group to require it of chosen people. Members who sign in through the company's sign-in service are not affected.",
  default: "optional", scopes: ["organization", "group"], narrows: true, effect: "live",
}];

/** What a session still owes before it counts. */
/** `password-change` is the password policy's (password-policy.ts), asked after the requirements here. */
export type Owed = "second-step" | "security-key" | "password-change";
/** What a session owes, nothing, or `"unknown"` where the requirement could not be read: then it does not count either. */
export type OwedAnswer = Owed | undefined | "unknown";

/** Whether a passkey is a security key: its authenticator said it may not be backed up. One that did not say is not taken for one. */
export const isSecurityKey = (passkey: Pick<StoredPasskey, "backupEligible">) => passkey.backupEligible === false;

/** The ways of signing in that present a second step: a code after the password, or a passkey, which verifies its person. */
const withSecondStep: readonly (SignInWay | undefined)[] = ["code", "passkey", "key"];

/** When a date setting says the requirement starts: the start of that day in UTC, or at once for anything else. */
function startOf(value: string | undefined): number {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return 0;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) ? time : 0;
}

export function signInRequirements(configuration: ConfigurationService | undefined) {
  return {
    /**
     * What a session of an account of the workspace's own owes in the organization it works in. `accountSince` is when
     * the account was made. A session of the company's provider owes nothing here.
     */
    async owed(session: { method?: SignInWay }, member: { organization: string; user: string; accountSince?: number }, now: number): Promise<OwedAnswer> {
      if (session.method === "provider") return undefined;
      if (!configuration) return undefined;
      let step: string | undefined, key: string | undefined, from: string | undefined, days: number | undefined, applies: boolean | undefined;
      try {
        // The person is named so that the strictest of their groups holds for them.
        const at = { organization: member.organization, user: member.user };
        [step, key, from, days, applies] = await Promise.all([
          configuration.value<string>(requirementKeys.secondStep, at), configuration.value<string>(requirementKeys.securityKey, at),
          configuration.value<string>(requirementKeys.from, { organization: member.organization }), configuration.value<number>(requirementKeys.enrollmentDays, { organization: member.organization }),
          configuration.value<boolean>(requirementKeys.secondStepApplies, at),
        ]);
      } catch {
        return "unknown";
      }
      const wantsKey = key === "required";
      const wantsStep = step === "required" && applies !== false;
      if (!wantsKey && !wantsStep) return undefined;
      // A new member's enrollment period: time to set it up, counted from when their account was made.
      if (member.accountSince !== undefined && now < member.accountSince + (days ?? 0) * DAY) return undefined;
      if (wantsKey && session.method !== "key") return "security-key";
      // The date holds for the second step alone: a security key is asked of chosen people, at once.
      if (wantsStep && now >= startOf(from) && !withSecondStep.includes(session.method)) return "second-step";
      return undefined;
    },
  };
}
