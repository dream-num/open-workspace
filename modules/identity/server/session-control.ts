import { createHash } from "node:crypto";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { appSessionScopes, deviceLabel, deviceParts, sessionCapabilities, sessionEvents, sessionSettingKeys, type AppSessionScope, type MemberSession } from "@open-workspace/core/session-control";
import { ACCOUNT_RESOURCE } from "@open-workspace/core/accounts";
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
 *    or for every app where the organization says so, and the web session's length for any other. A terminal its
 *    person trusts keeps its trust's own limit, unless it holds administration.
 *  - An organization's administrator lists a member's sessions and ends one or all.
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
  description: "administration: only the apps a person let administer, as Google Cloud session control holds for the cloud console and its tools; every other connected app follows the web session's length. all: every connected app. A terminal its person trusts keeps its trust's own limit unless it holds administration.",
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
  return {
    /** Whether a web session that began at `signedInAt` has outlived the organization it works in. */
    async web(signedInAt: number, organization: string | undefined, now: number): Promise<Outlived> {
      // No organization allows less than an hour, so a younger session is not asked about.
      if (now - signedInAt <= HOUR) return false;
      const hours = await read<number>(sessionSettingKeys.web, organization, WEB_SESSION_HOURS);
      return hours === undefined ? "unknown" : now - signedInAt > hours * HOUR;
    },
    /** The web session's longest in an organization, in milliseconds, or the default where it cannot be read. */
    async webLongest(organization: string | undefined): Promise<number> {
      return (await read<number>(sessionSettingKeys.web, organization, WEB_SESSION_HOURS) ?? WEB_SESSION_HOURS) * HOUR;
    },
    /**
     * Whether the sign-in a person's app token descends from has outlived the organization of its grant. A service
     * account's token and a sign-in app's are no person's session of the workspace and are not asked about. `app` says
     * what is read only when it matters: whether the organization's administrators trust the app, for the exemption,
     * and whether the token is a terminal's whose trust holds now.
     */
    async app(held: AppSignIn, app: { trusted(): Promise<boolean>; trustedTerminal(): Promise<boolean> }, now: number): Promise<Outlived> {
      if (held.service || held.signIn) return false;
      // A person's token that does not say when it was signed in cannot be shown to be young.
      if (held.signedInAt === undefined) return true;
      if (now - held.signedInAt <= HOUR) return false;
      try {
        // A terminal its person trusts keeps its trust's own limit, which is shorter than any here, unless it administers.
        if (!administers(held) && await app.trustedTerminal()) return false;
        const hours = await appHours(held);
        if (hours === undefined) return "unknown";
        if (now - held.signedInAt <= hours * HOUR) return false;
        const exempt = await read<boolean>(sessionSettingKeys.trustedExempt, held.grant.workspace, false);
        if (exempt === undefined) return "unknown";
        return !(exempt && await app.trusted());
      } catch {
        return "unknown";
      }
    },
    /** The hours an organization allows this app's sign-in, for the words of a refusal. */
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
  now?(): number;
}

/** `identity.session.list` and `identity.session.end`, for an organization's administrators. */
export function sessionControl(options: SessionControlOptions): Capability[] {
  const { repository, apps, memberships, events } = options;
  const clock = options.now ?? (() => Date.now());
  const lifetimes = sessionLifetimes(options.configuration);
  const capability = <Input,>(definition: Capability["definition"], run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

  /** An organization's administrator, never its service account: who signs people out answers for it in person. */
  function administering(context: ExecutionContext) {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators see where its members are signed in and sign them out.");
    if (context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", "A service account or an agent on its own signs nobody out. An administrator does that.");
  }
  /** The member's organizations, once they are known to be an active member of the caller's. */
  async function memberOf(context: ExecutionContext, user: string) {
    const organizations = await memberships.of(user);
    // The same answer for someone of another organization and for nobody: an administrator learns nothing of either.
    if (!organizations.some((entry) => entry.id === context.workspace)) throw new WorkspaceError("not_found", "There is no active member with this id in your organization.");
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
  const shown = async (session: StoredSession, organizations: Awaited<ReturnType<Memberships["of"]>>, context: ExecutionContext, now: number): Promise<MemberSession | undefined> => {
    const works = chosen(organizations, session.workspace);
    // One its organization's longest already ended is not listed: its next call removes it.
    if (await lifetimes.web(session.createdAt, works?.id, now) === true) return undefined;
    const device = deviceLabel(session.userAgent);
    return {
      id: sessionName(session.id), ...(device ? { device, ...deviceParts(session.userAgent) } : {}), signedInAt: session.createdAt,
      ...(session.seenAt !== undefined ? { lastUsedAt: session.seenAt } : {}),
      endsAt: Math.min(session.expiresAt, session.createdAt + await lifetimes.webLongest(works?.id)), here: works?.id === context.workspace,
    };
  };

  return [
    capability<{ user: string }>(sessionCapabilities.list, async (input, context) => {
      administering(context);
      const organizations = await memberOf(context, input.user);
      const now = clock();
      const sessions: MemberSession[] = [];
      for (const session of await repository.sessionsOf(input.user, now)) {
        const entry = await shown(session, organizations, context, now);
        if (entry) sessions.push(entry);
      }
      return { user: input.user, sessions, apps: (await connected(context, input.user)).length };
    }),
    capability<{ user: string; session?: string; all?: boolean }>(sessionCapabilities.end, async (input, context) => {
      administering(context);
      if ((input.session === undefined) === (input.all !== true)) throw new WorkspaceError("invalid_input", "Give either session, to end one, or all: true, to end every session and app token of the member.");
      await memberOf(context, input.user);
      const now = clock();
      let sessions = 0;
      let ended = 0;
      if (input.all) {
        sessions = (await repository.sessionsOf(input.user, now)).length;
        await repository.removeSessionsOf(input.user);
        // Their tokens end as if run out, not as revoked: a refresh token presented afterwards is then not taken for a
        // copied one, which would end the grant. The grant stands, and the app works again once the member signs it in.
        for (const grant of await connected(context, input.user)) {
          if (await apps!.expireTokensOf(grant.id, now)) ended++;
        }
      } else {
        const found = (await repository.sessionsOf(input.user, now)).find((entry) => sessionName(entry.id) === input.session);
        // Ending it twice does what ending it once does.
        if (found) {
          await repository.removeSession(found.id);
          sessions = 1;
        }
      }
      // `everywhere`: every session of the member, in whichever of their organizations it worked, since a session may
      // switch among them; `session`: the one named.
      noteAudit(context, { ending: input.all ? "everywhere" : "session" });
      const result = { sessions, apps: ended };
      await events?.publish(context, sessionEvents.ended.type, { user: input.user, ...result, all: input.all === true }, { subject: input.user });
      return result;
    }),
  ];
}
