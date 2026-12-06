import { createHash } from "node:crypto";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { appSessionScopes, deviceLabel, deviceParts, sessionCapabilities, sessionEvents, sessionSettingKeys, type AppSessionScope, type MemberSession } from "@open-workspace/core/session-control";
import { ACCOUNT_RESOURCE } from "@open-workspace/core/accounts";
import { grantedAdminPrivilege, isUnrestrictedOrgAdmin, originalWorkspaceRole, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { chosen, type Memberships } from "@open-workspace/server-core/memberships";
import type { AppsRepository, TokenHolder } from "./apps-repository.ts";
import type { AccountsRepository, StoredSession } from "./repository.ts";

/*
 * Session control (BP18; ADP-001 to ADP-003, ../DESIGN.md "Session control").
 *
 *  - A web session lasts as long as the organization it works in allows, counted from when its person signed in.
 *  - An app's sign-in lasts as long as the organization its grant is in allows, counted from when its person approved
 *    that sign-in and carried through every refresh of its tokens: the app length for an app that holds administration,
 *    or for every app where the organization says so, and the web session's length for any other.
 *  - An organization's administrator lists the sessions of a member that work in the organization and ends one or
 *    all. Ending all is kept as a time: a sign-in of the member that began at or before it does not count in that
 *    organization, whatever is minted from it afterwards, and no session of theirs older than it comes over.
 *
 * Each of the two lifetimes fails closed: where the setting cannot be read, or a token does not say when it was
 * signed in, the caller is nobody for that call. Nothing here reads, returns or logs a token.
 */

const HOUR = 60 * 60 * 1000;
/** Google Workspace's web session lasts 14 days by default. */
export const WEB_SESSION_HOURS = 336;
/**
 * Google Cloud session control asks for a new sign-in after 16 hours by default (Workspace Updates, 2023-03). It holds
 * for Google's cloud console and tools, which administer; so here, by default, for the apps that hold administration.
 */
export const APP_SESSION_HOURS = 16;
/** A session's last use is written at most this often, so that a call does not cost a write. */
export const SEEN_EVERY = 5 * 60 * 1000;

/**
 * How long a session may last in an organization (ENT-011, ADP-001), and how long an app a person connected may go on
 * before that person signs it in again (ADP-002). Both count from the sign-in, and both hold at the next call after an
 * administrator changes them. The longest is 30 days, the life of a session's cookie and of a refresh token.
 *
 * Which apps the app length holds for is the lead's reading until the owner changes it (../DESIGN.md, Open): this
 * product is built for agents, so an assistant or the command line that does not administer is not asked daily.
 */
export const sessionSettings: ConfigDefinition[] = [{
  key: sessionSettingKeys.web, version: 1, type: "integer", label: "Longest a session lasts",
  description: "Hours after signing in that a person must sign in again, in this organization. Google Workspace's default is 14 days (336 hours).",
  default: WEB_SESSION_HOURS, minimum: 1, maximum: 720, scopes: ["organization"], effect: "live",
}, {
  key: sessionSettingKeys.apps, version: 1, type: "integer", label: "Longest a connected app goes on without a new sign-in",
  description: "Hours after a person signed an app or program in that they must sign it in again, in this organization, for the apps identity.appSessionScope names: its tokens are refused and its refresh fails until they do. What they allowed the app stands. Google Cloud session control's default is 16 hours. Service accounts sign in with their own credential and are not affected.",
  default: APP_SESSION_HOURS, minimum: 1, maximum: 720, scopes: ["organization"], effect: "live",
}, {
  key: sessionSettingKeys.appScope, version: 1, type: "enum", options: [...appSessionScopes], label: "Which connected apps sign in again that often",
  description: "administration: only the apps a person let administer, as Google Cloud session control holds for the cloud console and its tools; every other connected app follows the web session's length. all: every connected app, a terminal its person trusts included: its trust never lengthens a sign-in.",
  default: "administration", scopes: ["organization"], effect: "live",
}, {
  key: sessionSettingKeys.trustedExempt, version: 1, type: "boolean", label: "Trusted apps need no new sign-in",
  description: "When on, the apps this organization's administrators marked as trusted in App access control go on until their grant ends, as Google Cloud session control exempts trusted apps. Off by default.",
  default: false, scopes: ["organization"], effect: "live",
}];

/** What of a token says how old its person's sign-in is and which length holds for it. */
export type AppSignIn = Pick<TokenHolder, "signedInAt" | "service" | "signIn" | "grant">;

/** `true`: it has outlived its organization's longest. `"unknown"`: the setting could not be read, so nobody is let in on it. */
export type Outlived = boolean | "unknown";

/** What is known of an app beside its token, each read only when it matters. */
export interface AppFacts {
  /** Whether the organization's administrators trust the app, for the exemption. */
  trusted(): Promise<boolean>;
  /** When an administrator last signed the grant's person out of the grant's organization, if ever. */
  signedOutAt(): Promise<number | undefined>;
}

/** Reads the two lifetimes. Without a configuration service the defaults hold; a service that fails answers nothing. */
export function sessionLifetimes(configuration: ConfigurationService | undefined) {
  const read = async <T extends number | boolean | string>(key: string, organization: string | undefined, fallback: T): Promise<T | undefined> => {
    if (!configuration) return fallback;
    try {
      const value = await configuration.value<T>(key, organization ? { organization } : undefined);
      return value === undefined || value === null ? fallback : value;
    } catch {
      return undefined;
    }
  };
  const administers = (held: AppSignIn) => held.grant.scopes.includes("administer");
  /**
   * The length that holds for an app's sign-in: the app length where the app holds administration or the organization
   * asks it of every app, and otherwise the web session's. Nothing where a setting cannot be read.
   */
  async function appHours(held: AppSignIn): Promise<number | undefined> {
    const organization = held.grant.workspace;
    const scope = administers(held) ? "all" : await read<AppSessionScope>(sessionSettingKeys.appScope, organization, "administration");
    if (scope === undefined) return undefined;
    return scope === "all" ? read<number>(sessionSettingKeys.apps, organization, APP_SESSION_HOURS) : read<number>(sessionSettingKeys.web, organization, WEB_SESSION_HOURS);
  }
  /**
   * Why an app's sign-in no longer counts, if it does not: `signed-out` by an administrator, `lapsed` past the
   * organization's length, `unnamed` for a person's token that does not say when it was signed in, `unknown` where
   * that could not be told. A service account's token and a sign-in app's are no person's session of the workspace.
   */
  async function appEnded(held: AppSignIn, app: AppFacts, now: number, lengthFor: "every" | "administering" = "every"): Promise<"signed-out" | "lapsed" | "unnamed" | "unknown" | undefined> {
    if (held.service || held.signIn) return undefined;
    if (held.signedInAt === undefined) return "unnamed";
    try {
      // An administrator's sign-out ends every sign-in that began at or before it, however young.
      const out = await app.signedOutAt();
      if (out !== undefined && held.signedInAt <= out) return "signed-out";
      // No organization allows less than an hour, so a younger sign-in is not asked about further.
      if (now - held.signedInAt <= HOUR || (lengthFor === "administering" && !administers(held))) return undefined;
      const hours = await appHours(held);
      if (hours === undefined) return "unknown";
      if (now - held.signedInAt <= hours * HOUR) return undefined;
      const exempt = await read<boolean>(sessionSettingKeys.trustedExempt, held.grant.workspace, false);
      if (exempt === undefined) return "unknown";
      return exempt && await app.trusted() ? undefined : "lapsed";
    } catch {
      return "unknown";
    }
  }
  return {
    /**
     * Whether a web session that began at `signedInAt` has ended in the organization it works in: an administrator
     * signed its person out of that organization at or after it began, or it has outlived the organization's longest.
     */
    async web(signedInAt: number, organization: string | undefined, now: number, signedOutAt?: number): Promise<Outlived> {
      if (signedOutAt !== undefined && signedInAt <= signedOutAt) return true;
      // No organization allows less than an hour, so a younger session is not asked about.
      if (now - signedInAt <= HOUR) return false;
      const hours = await read<number>(sessionSettingKeys.web, organization, WEB_SESSION_HOURS);
      return hours === undefined ? "unknown" : now - signedInAt > hours * HOUR;
    },
    /** The web session's longest in an organization, in milliseconds, or the default where it cannot be read. */
    async webLongest(organization: string | undefined): Promise<number> {
      return (await read<number>(sessionSettingKeys.web, organization, WEB_SESSION_HOURS) ?? WEB_SESSION_HOURS) * HOUR;
    },
    /** Whether the sign-in a person's app token descends from has ended in the organization of its grant. */
    async app(held: AppSignIn, app: AppFacts, now: number): Promise<Outlived> {
      const ended = await appEnded(held, app, now);
      return ended === "unknown" ? "unknown" : ended !== undefined;
    },
    /**
     * Whether what an app holds without a token has ended: work it queued, a session it opened for a WebView. It
     * stands on the app's latest sign-in. An administrator's sign-out ends it for every app; the length is asked of an
     * app that holds administration alone, since other work runs while its grant stands (AG-04).
     */
    async delegated(held: AppSignIn, app: AppFacts, now: number): Promise<Outlived> {
      const ended = await appEnded(held, app, now, "administering");
      return ended === "unknown" ? "unknown" : ended !== undefined;
    },
    /** The words of a refresh's refusal, or nothing while the sign-in counts. */
    async appRefusal(held: AppSignIn, app: AppFacts, now: number): Promise<string | undefined> {
      const ended = await appEnded(held, app, now);
      if (ended === "signed-out") return "An administrator of the organization signed you out. Sign in again.";
      if (ended === "lapsed") return `The organization asks this app to be signed in again every ${await appHours(held) ?? APP_SESSION_HOURS} hours. Sign in again.`;
      if (ended === "unnamed") return "This refresh token does not say when its person signed in, so it cannot be shown to be within the organization's sign-in length. Sign in again.";
      if (ended === "unknown") return "The organization's sign-in policy could not be read now. Try again, or sign in again.";
      return undefined;
    },
    /** The hours an organization allows this app's sign-in. */
    async appHours(held: AppSignIn): Promise<number> {
      return await appHours(held) ?? APP_SESSION_HOURS;
    },
  };
}

/** The name an administrator ends a session by: made from the id it is kept under, which is the SHA-256 of its token. */
export const sessionName = (storedId: string) => createHash("sha256").update(`session-name:${storedId}`).digest("base64url").slice(0, 24);

export interface SessionControlOptions {
  repository: AccountsRepository;
  apps?: AppsRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  events?: Events;
  adminPrivileges?: AdminPrivilegeService;
  now?(): number;
}

/** `identity.session.list` and `identity.session.end`, for an organization's administrators. */
export function sessionControl(options: SessionControlOptions): Capability[] {
  const { repository, apps, memberships, events, adminPrivileges } = options;
  const clock = options.now ?? (() => Date.now());
  const lifetimes = sessionLifetimes(options.configuration);
  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

  /**
   * An organization's administrator, never its service account: who signs people out answers for it in person, as
   * for the organization's sign-in apps. An administrator's app or own agent is the administrator, asked first.
   */
  function administering(context: ExecutionContext) {
    const deptGranted = grantedAdminPrivilege(context)?.mode === "department";
    if (!administers(context.role) && !context.scopes.includes("admin") && !deptGranted) {
      throw new WorkspaceError("forbidden", "Only the organization's administrators or department administrators with identity.sessions.manage see where its members are signed in and sign them out.");
    }
    if (context.actor.kind === "service") throw new WorkspaceError("forbidden", "A service account signs nobody out. An administrator does that.");
  }
  /**
   * The member's organizations as they are now, once the caller may act on them here: a member of the caller's
   * organization, active or suspended, who is not its guest, and not someone above the caller.
   */
  async function memberOf(context: ExecutionContext, user: string) {
    const organizations = await memberships.of(user);
    // The member's place whatever their state: a suspended member is still the organization's, and still in their role.
    const here = memberships.membership ? await memberships.membership(context.workspace, user)
      : organizations.find((entry) => entry.id === context.workspace);
    // The same answer for someone of another organization, for a guest and for nobody: an administrator learns nothing
    // of any of them.
    if (!here || here.role === "guest") throw new WorkspaceError("not_found", "There is no member with this id in your organization.");
    // Nobody signs out someone above them: an owner is another owner's, an administrator is an unrestricted org admin's,
    // and a deployment's administrator is the deployment's.
    const deployment = context.scopes.includes("admin");
    const callerRole = originalWorkspaceRole(context);
    if (here.role === "owner" && callerRole !== "owner" && !deployment) {
      throw new WorkspaceError("forbidden", "Only an owner sees where an owner is signed in or signs them out.");
    }
    const fullAdmin = isUnrestrictedOrgAdmin(context) || Boolean(await adminPrivileges?.isUnrestrictedAdmin(context));
    if (here.role === "admin" && !fullAdmin) {
      throw new WorkspaceError("forbidden", "Only an organization owner or Super administrator sees where an administrator is signed in or signs them out.");
    }
    if (!deployment && await repository.isAdministrator(user)) {
      throw new WorkspaceError("forbidden", "Only a deployment administrator sees where a deployment administrator is signed in or signs them out.");
    }
    const grant = grantedAdminPrivilege(context);
    if (grant?.mode === "department") {
      if (administers(here.role)) {
        throw new WorkspaceError("forbidden", "Department administrators cannot inspect or end sessions for organization administrators.");
      }
      const scoped = await adminPrivileges?.scopedMemberIdsForPrivilege(context.workspace, context.actor.id, ["identity.sessions.manage"]);
      if (!scoped || !scoped.includes(user)) {
        throw new WorkspaceError("forbidden", "This member is outside your assigned administrative scope.");
      }
    }
    if (!fullAdmin && adminPrivileges) {
      const targetAssignments = await adminPrivileges.assignmentsForUser(context.workspace, user, { includeInactive: true });
      for (const assignment of targetAssignments) {
        await adminPrivileges.assertCanManageAssignment(context, assignment);
      }
    }
    // The audit names whose sessions were read or ended: the member's account, never a session.
    noteAudit(context, { resource: { workspace: context.workspace, type: ACCOUNT_RESOURCE, id: user } });
    return organizations;
  }
  /** The apps the member connected in the caller's organization whose grant stands: not service accounts, which are no person's. */
  async function connected(context: ExecutionContext, user: string) {
    if (!apps) return [];
    const found = [];
    for (const { grant } of await apps.grantsOf(user)) {
      if (grant.workspace !== context.workspace || grant.revokedAt !== undefined) continue;
      if (await apps.serviceAccount(grant.clientId)) continue;
      found.push(grant);
    }
    return found;
  }
  /**
   * The member's sessions that work in the caller's organization and have not ended there. One that works in another
   * of their organizations is that organization's: it is neither shown nor ended here.
   */
  async function working(context: ExecutionContext, user: string, organizations: Awaited<ReturnType<Memberships["of"]>>, now: number) {
    const signedOutAt = await repository.signedOutAt(context.workspace, user);
    const found: StoredSession[] = [];
    for (const session of await repository.sessionsOf(user, now)) {
      if (chosen(organizations, session.workspace)?.id !== context.workspace) continue;
      // One the organization's longest, or an earlier sign-out, already ended is not there: its next call removes it.
      if (await lifetimes.web(session.createdAt, context.workspace, now, signedOutAt) === true) continue;
      found.push(session);
    }
    return found;
  }

  return [
    capability<{ user: string }>(sessionCapabilities.list, async (input, context) => {
      administering(context);
      const organizations = await memberOf(context, input.user);
      const now = clock();
      const longest = await lifetimes.webLongest(context.workspace);
      const sessions: MemberSession[] = (await working(context, input.user, organizations, now)).map((session) => {
        const device = deviceLabel(session.userAgent);
        return {
          id: sessionName(session.id), ...(device ? { device, ...deviceParts(session.userAgent) } : {}), signedInAt: session.createdAt,
          ...(session.seenAt !== undefined ? { lastUsedAt: session.seenAt } : {}), endsAt: Math.min(session.expiresAt, session.createdAt + longest),
        };
      });
      return { user: input.user, sessions, apps: (await connected(context, input.user)).length };
    }),
    capability<{ user: string; session?: string; all?: boolean }>(sessionCapabilities.end, async (input, context) => {
      administering(context);
      if ((input.session === undefined) === (input.all !== true)) throw new WorkspaceError("invalid_input", "Give either session, to end one, or all: true, to end every session and app token of the member in this organization.");
      const organizations = await memberOf(context, input.user);
      const now = clock();
      const here = await working(context, input.user, organizations, now);
      let sessions = 0;
      let ended = 0;
      if (input.all) {
        // The time is what ends them: a sign-in of the member that began at or before it does not count here, whether
        // it is a session that comes over later or a token a refresh under way mints from an old one. Removing the
        // rows only makes it show at once.
        await repository.signOut(context.workspace, input.user, now);
        for (const session of here) await repository.removeSession(session.id);
        sessions = here.length;
        // Their tokens end as if run out, not as revoked: a refresh token presented afterwards is then not taken for a
        // copied one, which would end the grant. The grant stands, and the app works again once the member signs it in.
        for (const grant of await connected(context, input.user)) {
          if (await apps!.expireTokensOf(grant.id, now)) ended++;
        }
      } else {
        const found = here.find((entry) => sessionName(entry.id) === input.session);
        // Ending it twice does what ending it once does.
        if (found) {
          await repository.removeSession(found.id);
          sessions = 1;
        }
      }
      // `organization`: every sign-in of the member in this organization, their apps' included; `session`: the one named.
      noteAudit(context, { ending: input.all ? "organization" : "session" });
      const result = { sessions, apps: ended };
      await events?.publish(context, sessionEvents.ended.type, { user: input.user, ...result, all: input.all === true }, { subject: input.user });
      return result;
    }),
  ];
}
