import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  parseScimFilter, SCIM_CONTENT_TYPE, scimAuditActions, scimCapabilities, scimEvents, scimRoutes, scimSchemas, scimSettingKeys,
  type ScimFilterClause, type ScimTokenCreated, type ScimTokenSummary,
} from "@open-workspace/core/scim";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { withScimProvisioning, type AccountProvisioning, type ScimDirectory, type ScimGroupRecord, type ScimUserRecord } from "@open-workspace/server-core/scim";
import type { TransportRequest } from "@open-workspace/server-core/transport";
import type { AppsRepository } from "./apps-repository.ts";
import type { AccountsRepository } from "./repository.ts";
import type { ScimRepository, StoredScimToken } from "./scim-repository.ts";

/*
 * Inbound SCIM 2.0 provisioning server (BP31; RFC 7643 & RFC 7644 — Okta, Microsoft Entra ID, Google Cloud Identity).
 *
 * Security invariants:
 *  - Every SCIM token is strictly bound to one organization (`workspace`), stored only as a per-token salted SHA-256
 *    hash, and verified in constant time (`timingSafeEqual`). Raw tokens are shown once on creation (`oneTimeResult`).
 *  - SCIM HTTP routes authenticate exclusively via `Authorization: Bearer <token>`, never session cookies.
 *  - Cross-organization user/group access is impossible: every lookup, filter, update, and delete is scoped to the
 *    authenticated token's `workspace`.
 *  - Deactivating a user (`active: false` or `DELETE /Users/:id`) suspends their membership and immediately revokes
 *    live web sessions and OAuth app tokens in that organization while protecting the last active owner/administrator.
 */

const DAY = 24 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 60_000;
const DEFAULT_COUNT = 100;
const MAX_COUNT = 200;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const scimSettings: ConfigDefinition[] = [{
  key: scimSettingKeys.ownsDepartmentTree,
  version: 1,
  type: "boolean",
  default: false,
  scopes: ["organization"],
  effect: "live",
  label: "SCIM manages the department tree",
  description: "When enabled with an active SCIM 2.0 provisioning token, inbound SCIM owns the organization's department tree and manual administrator creates, edits, moves, and archives are refused.",
}];

const hashSecret = (salt: string, secret: string) =>
  createHash("sha256").update(`${salt}:${secret}`).digest("hex");

function verifyHash(salt: string, secret: string, expectedHex: string): boolean {
  const actual = Buffer.from(hashSecret(salt, secret), "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function summarizeToken(token: StoredScimToken, now: number): ScimTokenSummary {
  const state = token.revokedAt !== undefined ? "revoked"
    : token.expiresAt !== undefined && token.expiresAt <= now ? "expired"
    : "active";
  return {
    id: token.id,
    workspace: token.workspace,
    name: token.name,
    prefix: token.prefix,
    createdBy: token.createdBy,
    createdAt: token.createdAt,
    ...(token.lastUsedAt !== undefined ? { lastUsedAt: token.lastUsedAt } : {}),
    ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
    ...(token.revokedAt !== undefined ? { revokedAt: token.revokedAt } : {}),
    state,
  };
}

function scimError(reply: FastifyReply, status: number, detail: string, scimType?: string) {
  return reply
    .code(status)
    .type(`${SCIM_CONTENT_TYPE}; charset=utf-8`)
    .header("Cache-Control", "no-store")
    .send({
      schemas: [scimSchemas.error],
      status: String(status),
      ...(scimType ? { scimType } : {}),
      detail,
    });
}

function scimJson(reply: FastifyReply, status: number, body: unknown, location?: string) {
  reply.code(status).type(`${SCIM_CONTENT_TYPE}; charset=utf-8`).header("Cache-Control", "no-store");
  if (location) reply.header("Location", location);
  return reply.send(body);
}

function parseBearer(header: string | undefined): { id: string; secret: string } | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+owscim_([a-f0-9]{16})_([A-Za-z0-9_-]{20,128})$/i.exec(header.trim());
  if (!match) return undefined;
  return { id: match[1].toLowerCase(), secret: match[2] };
}

function parseBooleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return undefined;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function extractNameFromScim(body: Record<string, unknown>, fallbackEmail: string): string {
  const display = textValue(body.displayName);
  if (display) return display.slice(0, 200);
  const nameObj = body.name && typeof body.name === "object" ? body.name as Record<string, unknown> : undefined;
  const formatted = textValue(nameObj?.formatted);
  if (formatted) return formatted.slice(0, 200);
  const parts = [textValue(nameObj?.givenName), textValue(nameObj?.familyName)].filter(Boolean);
  if (parts.length) return parts.join(" ").slice(0, 200);
  return fallbackEmail.split("@")[0] || fallbackEmail;
}

function extractEmailFromScim(body: Record<string, unknown>): string | undefined {
  const userName = textValue(body.userName)?.toLowerCase();
  if (userName && EMAIL_PATTERN.test(userName)) return userName;
  if (Array.isArray(body.emails)) {
    const list = body.emails.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"));
    const primary = list.find((entry) => entry.primary === true && typeof entry.value === "string");
    const chosen = textValue(primary?.value) ?? textValue(list[0]?.value);
    if (chosen && EMAIL_PATTERN.test(chosen.toLowerCase())) return chosen.toLowerCase();
  }
  return undefined;
}

function extractEnterpriseExtension(body: Record<string, unknown>): {
  department?: string | null;
  costCenter?: string | null;
  employeeNumber?: string | null;
  managerId?: string | null;
} {
  const ext = body[scimSchemas.enterpriseUser];
  if (!ext || typeof ext !== "object") return {};
  const obj = ext as Record<string, unknown>;
  const out: { department?: string | null; costCenter?: string | null; employeeNumber?: string | null; managerId?: string | null } = {};
  if ("department" in obj) out.department = obj.department === null ? null : textValue(obj.department) ?? null;
  if ("costCenter" in obj) out.costCenter = obj.costCenter === null ? null : textValue(obj.costCenter) ?? null;
  if ("employeeNumber" in obj) out.employeeNumber = obj.employeeNumber === null ? null : textValue(obj.employeeNumber) ?? null;
  if ("manager" in obj) {
    if (obj.manager === null) out.managerId = null;
    else if (typeof obj.manager === "string") out.managerId = textValue(obj.manager) ?? null;
    else if (typeof obj.manager === "object") {
      const val = textValue((obj.manager as Record<string, unknown>).value);
      out.managerId = val ?? null;
    }
  }
  return out;
}

function formatScimUser(
  user: ScimUserRecord,
  baseUrl: string,
  externalId: string | undefined,
  managerName: string | undefined,
) {
  const nameParts = user.name.trim().split(/\s+/);
  const givenName = nameParts[0] ?? user.name;
  const familyName = nameParts.length > 1 ? nameParts.slice(1).join(" ") : undefined;
  const enterprise: Record<string, unknown> = {};
  if (user.employeeId) enterprise.employeeNumber = user.employeeId;
  if (user.costCenter) enterprise.costCenter = user.costCenter;
  if (user.primaryDepartmentPath) enterprise.department = user.primaryDepartmentPath;
  if (user.managerId) {
    enterprise.manager = {
      value: user.managerId,
      $ref: `${baseUrl}/Users/${encodeURIComponent(user.managerId)}`,
      ...(managerName ? { displayName: managerName } : {}),
    };
  }
  const hasEnterprise = Object.keys(enterprise).length > 0;
  return {
    schemas: hasEnterprise ? [scimSchemas.user, scimSchemas.enterpriseUser] : [scimSchemas.user],
    id: user.userId,
    ...(externalId ? { externalId } : {}),
    userName: user.email ?? user.userId,
    name: {
      formatted: user.name,
      givenName,
      ...(familyName ? { familyName } : {}),
    },
    displayName: user.name,
    ...(user.title ? { title: user.title } : {}),
    ...(user.employeeType ? { userType: user.employeeType } : {}),
    active: user.state === "active",
    ...(user.email ? { emails: [{ value: user.email, type: "work", primary: true }] } : { emails: [] }),
    ...(hasEnterprise ? { [scimSchemas.enterpriseUser]: enterprise } : {}),
    meta: {
      resourceType: "User",
      created: new Date(user.joinedAt).toISOString(),
      location: `${baseUrl}/Users/${encodeURIComponent(user.userId)}`,
    },
  };
}

function formatScimGroup(group: ScimGroupRecord, baseUrl: string, externalId: string | undefined) {
  return {
    schemas: [scimSchemas.group],
    id: group.id,
    ...(externalId ? { externalId } : {}),
    displayName: group.name,
    members: group.members.filter((member) => member.kind === "user").map((member) => ({
      value: member.id,
      $ref: `${baseUrl}/Users/${encodeURIComponent(member.id)}`,
      display: member.name,
    })),
    meta: {
      resourceType: "Group",
      created: new Date(group.createdAt).toISOString(),
      location: `${baseUrl}/Groups/${encodeURIComponent(group.id)}`,
    },
  };
}

function matchesString(actual: string | undefined, clause: ScimFilterClause): boolean {
  if (clause.operator === "pr") return Boolean(actual);
  if (typeof actual !== "string" || typeof clause.value !== "string") return false;
  const left = actual.toLowerCase();
  const right = clause.value.toLowerCase();
  if (clause.operator === "eq") return left === right;
  if (clause.operator === "co") return left.includes(right);
  if (clause.operator === "sw") return left.startsWith(right);
  return false;
}

function matchesUserFilter(user: ScimUserRecord, externalId: string | undefined, clauses: ScimFilterClause[]): boolean {
  for (const clause of clauses) {
    switch (clause.attribute) {
      case "username":
      case "emails.value":
      case "emails":
        if (!matchesString(user.email ?? user.userId, clause)) return false;
        break;
      case "externalid":
        if (!matchesString(externalId, clause)) return false;
        break;
      case "displayname":
      case "name.formatted":
        if (!matchesString(user.name, clause)) return false;
        break;
      case "id":
        if (!matchesString(user.userId, clause)) return false;
        break;
      case "active": {
        const active = user.state === "active";
        if (clause.operator === "pr") break;
        const target = parseBooleanValue(clause.value);
        if (target === undefined || active !== target) return false;
        break;
      }
      default:
        return false;
    }
  }
  return true;
}

function matchesGroupFilter(group: ScimGroupRecord, externalId: string | undefined, clauses: ScimFilterClause[]): boolean {
  for (const clause of clauses) {
    switch (clause.attribute) {
      case "displayname":
        if (!matchesString(group.name, clause)) return false;
        break;
      case "externalid":
        if (!matchesString(externalId, clause)) return false;
        break;
      case "id":
        if (!matchesString(group.id, clause)) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

function paginate<T>(items: T[], query: { startIndex?: string; count?: string }) {
  const parsedStart = query.startIndex ? Number.parseInt(query.startIndex, 10) : 1;
  const startIndex = Number.isFinite(parsedStart) && parsedStart >= 1 ? parsedStart : 1;
  const parsedCount = query.count ? Number.parseInt(query.count, 10) : DEFAULT_COUNT;
  const count = Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.min(parsedCount, MAX_COUNT) : DEFAULT_COUNT;
  const slice = items.slice(startIndex - 1, startIndex - 1 + count);
  return {
    schemas: [scimSchemas.listResponse],
    totalResults: items.length,
    startIndex,
    itemsPerPage: slice.length,
    Resources: slice,
  };
}

function extractMemberIdsFromValue(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
      else if (item && typeof item === "object") {
        const id = textValue((item as Record<string, unknown>).value);
        if (id) out.push(id);
      }
    }
    return out;
  }
  if (value && typeof value === "object") {
    const id = textValue((value as Record<string, unknown>).value);
    if (id) return [id];
  }
  return [];
}

/** Shared account provisioning helper used by both SCIM 2.0 and Bulk CSV Import via `ACCOUNT_PROVISIONING`. */
export function createAccountProvisioning(options: {
  accounts: AccountsRepository;
  apps?: AppsRepository;
  memberships?: Memberships | (() => Memberships | undefined);
  ownAccountsEnabled: boolean;
}): AccountProvisioning {
  const { accounts, apps, ownAccountsEnabled } = options;
  const resolveMemberships = (): Memberships | undefined =>
    typeof options.memberships === "function" ? options.memberships() : options.memberships;

  async function findAccountRecord(rawEmail: string): Promise<{ userId: string; email: string; name: string; picture?: string } | undefined> {
    const email = rawEmail.trim().toLowerCase();
    const own = await accounts.ownAccount(email);
    if (own) {
      const user = await accounts.scim?.userById(own.userId);
      return { userId: own.userId, email, name: user?.name ?? email, ...(user?.picture ? { picture: user.picture } : {}) };
    }
    const existing = await accounts.scim?.userByEmail(email);
    if (existing) {
      return { userId: existing.id, email: existing.email ?? email, name: existing.name, ...(existing.picture ? { picture: existing.picture } : {}) };
    }
    const verified = (await accounts.verifiedAccounts([email])).get(email) ?? [];
    if (verified.length > 0) {
      const user = await accounts.scim?.userById(verified[0]);
      return { userId: verified[0], email, name: user?.name ?? email, ...(user?.picture ? { picture: user.picture } : {}) };
    }
    return undefined;
  }

  return {
    async findAccountByEmail(rawEmail) {
      const found = await findAccountRecord(rawEmail);
      return found ? { userId: found.userId, email: found.email, name: found.name } : undefined;
    },
    async assertNotProtectedAccount(workspace, userId, checkOptions = {}) {
      if (await accounts.isAdministrator(userId)) {
        throw new WorkspaceError("forbidden", "Deployment administrator accounts cannot be modified or deactivated through organization provisioning.");
      }
      const memberships = resolveMemberships();
      if (memberships) {
        const orgs = await memberships.of(userId);
        if (!checkOptions.allowMultiOrg && orgs.some((entry) => entry.id !== workspace)) {
          throw new WorkspaceError("forbidden", "Accounts belonging to another organization cannot have their global identity modified through this organization's provisioning.");
        }
        if (!checkOptions.allowOwner) {
          const ownMembership = await memberships.membership?.(workspace, userId);
          if (ownMembership?.role === "owner" || orgs.some((entry) => entry.id === workspace && entry.role === "owner")) {
            throw new WorkspaceError("forbidden", "Organization owner accounts cannot be modified or deactivated through SCIM provisioning.");
          }
        }
      }
    },
    async ensureAccount(workspace, { email: rawEmail, name }, now) {
      const email = rawEmail.trim().toLowerCase();
      const existing = await findAccountRecord(email);
      if (existing) {
        if (await accounts.isAdministrator(existing.userId)) {
          throw new WorkspaceError("forbidden", "Deployment administrator accounts cannot be provisioned or modified through organization provisioning.");
        }
        const memberships = resolveMemberships();
        let belongsElsewhere = false;
        let inTargetOrg = false;
        if (memberships) {
          const orgs = await memberships.of(existing.userId);
          belongsElsewhere = orgs.some((entry) => entry.id !== workspace);
          inTargetOrg = Boolean(await memberships.membership?.(workspace, existing.userId)) || orgs.some((entry) => entry.id === workspace);
        }
        if (belongsElsewhere && !inTargetOrg) {
          throw new WorkspaceError("forbidden", "An account with this email already belongs to another organization and cannot be provisioned here.");
        }
        // Never overwrite global name, picture, or email_verified on an existing account during lookup/ensure.
        return { userId: existing.userId, email: existing.email, name: existing.name, created: false };
      }
      const userId = randomUUID();
      const displayName = name.trim() || email.split("@")[0] || email;
      await accounts.atomically(async (store) => {
        await store.putUser({ id: userId, name: displayName, email }, now, false);
        if (ownAccountsEnabled) {
          const created = await store.createOwnAccount(email, userId, now);
          if (!created) {
            throw new WorkspaceError("conflict", `An account with email "${email}" already exists.`);
          }
        }
      });
      return { userId, email, name: displayName, created: true };
    },
    async updateAccount(workspace, userId, input, now) {
      await this.assertNotProtectedAccount(workspace, userId, { allowOwner: input.allowOwner });
      const existing = await accounts.scim?.userById(userId);
      if (!existing) return;
      const nextName = input.name?.trim() || existing.name;
      const nextEmail = input.email?.trim().toLowerCase() || existing.email;
      const emailChanged = Boolean(nextEmail && nextEmail !== existing.email?.toLowerCase());
      if (emailChanged && nextEmail) {
        const collision = await findAccountRecord(nextEmail);
        if (collision && collision.userId !== userId) {
          throw new WorkspaceError("conflict", `The email address "${nextEmail}" is already in use by another account.`);
        }
      }
      await accounts.atomically(async (store) => {
        const wasVerified = existing.email
          ? ((await store.verifiedAccounts([existing.email])).get(existing.email.toLowerCase()) ?? []).includes(userId)
          : false;
        if (ownAccountsEnabled && emailChanged && nextEmail) {
          const currentLogin = await store.ownAccountOf(userId);
          if (currentLogin !== undefined) {
            const moved = await store.readdressOwnAccount(userId, nextEmail);
            if (!moved) {
              throw new WorkspaceError("conflict", `The email address "${nextEmail}" is already in use by another account.`);
            }
          }
        }
        await store.putUser({
          id: userId,
          name: nextName,
          email: nextEmail,
          ...(existing.picture ? { picture: existing.picture } : {}),
        }, now, emailChanged ? false : wasVerified);
      });
    },
    async revokeMemberSessions(workspace, userId, now) {
      // Per-organization sign-out watermark invalidates every web session and app refresh/access token in this org.
      await accounts.signOut(workspace, userId, now);
      // Only delete web sessions pinned to `workspace`, or unscoped sessions when the user belongs to no other active org.
      const memberships = resolveMemberships();
      const hasOtherActiveOrg = memberships
        ? (await memberships.of(userId)).some((entry) => entry.id !== workspace)
        : false;
      const sessions = await accounts.sessionsOf(userId, now);
      for (const session of sessions) {
        if (session.workspace === workspace || (!session.workspace && !hasOtherActiveOrg)) {
          await accounts.removeSession(session.id);
        }
      }
      if (apps) {
        const grants = await apps.grantsOf(userId);
        for (const { grant } of grants) {
          if (grant.workspace === workspace) {
            await apps.revokeTokensOf(grant.id, now);
          }
        }
      }
    },
    async hasActiveScimConnection(workspace, at = Date.now()) {
      const tokens = await accounts.scim?.listTokens(workspace) ?? [];
      return tokens.some((token) => token.revokedAt === undefined && (token.expiresAt === undefined || token.expiresAt > at));
    },
  };
}

export interface ScimServiceOptions {
  page: URL;
  scim: ScimRepository;
  accounts: AccountsRepository;
  provisioning: AccountProvisioning;
  directory: () => ScimDirectory | undefined;
  events?: Events;
  audit?: AuditRepository;
  requireEncrypted?: (workspace: string, request?: TransportRequest) => Promise<void>;
  now?: () => number;
}

export function scimService(options: ScimServiceOptions) {
  const { page, scim, provisioning, directory, events, audit, requireEncrypted } = options;
  const clock = options.now ?? (() => Date.now());
  const baseUrl = `${page.origin}${scimRoutes.base}`;

  function requireOrgAdmin(context: ExecutionContext) {
    if (!administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", "Only organization administrators can manage SCIM 2.0 provisioning tokens.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot manage SCIM 2.0 provisioning tokens.");
    }
  }

  const capabilities: Capability[] = [
    {
      definition: scimCapabilities.list,
      run: async (_input, context) => {
        requireOrgAdmin(context);
        const now = clock();
        const tokens = (await scim.listTokens(context.workspace)).map((entry) => summarizeToken(entry, now));
        return { baseUrl, tokens };
      },
    },
    {
      definition: scimCapabilities.create,
      run: async (rawInput, context): Promise<ScimTokenCreated> => {
        requireOrgAdmin(context);
        const input = rawInput as { name: string; expiresInDays?: number };
        const name = input.name.trim();
        if (!name || name.length > 100) {
          throw new WorkspaceError("invalid_input", "A token name of 1 to 100 characters is required.");
        }
        const now = clock();
        const id = randomBytes(8).toString("hex");
        const secret = randomBytes(32).toString("base64url");
        const salt = randomBytes(16).toString("hex");
        const tokenHash = hashSecret(salt, secret);
        const bearerToken = `owscim_${id}_${secret}`;
        const prefix = `owscim_${id.slice(0, 8)}`;
        const expiresAt = input.expiresInDays !== undefined ? now + input.expiresInDays * DAY : undefined;
        const stored: StoredScimToken = {
          id, workspace: context.workspace, name, prefix, salt, tokenHash,
          createdBy: context.actor.id, createdAt: now, ...(expiresAt !== undefined ? { expiresAt } : {}),
        };
        await scim.createToken(stored);
        await events?.publish(context, scimEvents.tokenCreated.type, { tokenId: id, name }, { subject: id });
        return { token: summarizeToken(stored, now), bearerToken, baseUrl };
      },
    },
    {
      definition: scimCapabilities.revoke,
      run: async (rawInput, context) => {
        requireOrgAdmin(context);
        const { id } = rawInput as { id: string };
        const now = clock();
        const revoked = await scim.revokeToken(context.workspace, id, now);
        if (!revoked) throw new WorkspaceError("not_found", "No active SCIM token with that id exists in this organization.");
        await events?.publish(context, scimEvents.tokenRevoked.type, { tokenId: id }, { subject: id });
        return { revoked: true };
      },
    },
  ];

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<{ token: StoredScimToken; context: ExecutionContext } | undefined> {
    const parsed = parseBearer(request.headers.authorization);
    if (!parsed) {
      scimError(reply, 401, "A valid SCIM 2.0 Bearer token is required.");
      return undefined;
    }
    const now = clock();
    const token = await scim.getToken(parsed.id);
    if (!token || token.revokedAt !== undefined || (token.expiresAt !== undefined && token.expiresAt <= now) || !verifyHash(token.salt, parsed.secret, token.tokenHash)) {
      if (token) {
        await audit?.add({
          id: randomUUID(), workspace: token.workspace, at: now,
          actor: { id: `scim:${token.id}`, name: `SCIM (${token.name})`, kind: "system" },
          channel: "http", capability: scimAuditActions.authFailed, outcome: "unauthenticated",
          requestId: request.id, operation: { service: "identity", resource: { workspace: token.workspace, type: "identity.scim.token", id: token.id } },
        }).catch(() => undefined);
      }
      scimError(reply, 401, "The SCIM 2.0 Bearer token is invalid, expired, or revoked.");
      return undefined;
    }
    if (requireEncrypted) {
      try {
        await requireEncrypted(token.workspace, request.raw);
      } catch (error) {
        const message = isWorkspaceError(error) ? error.message : "Encrypted connection required.";
        scimError(reply, 403, message);
        return undefined;
      }
    }
    if (token.lastUsedAt === undefined || now - token.lastUsedAt >= TOUCH_INTERVAL_MS) {
      await scim.touchToken(token.id, now).catch(() => undefined);
    }
    const context: ExecutionContext = withScimProvisioning({
      workspace: token.workspace,
      role: "admin",
      actor: { id: `scim:${token.id}`, name: `SCIM (${token.name})`, kind: "system" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: request.id,
    });
    return { token, context };
  }

  async function recordAudit(context: ExecutionContext, capability: string, resourceType: string, resourceId: string, outcome: "done" | ErrorCode = "done") {
    const profileChange = resourceType === "organization.member"
      ? { targetUserId: resourceId, changeKind: "scim_sync", source: "scim" as const }
      : undefined;
    const groupChange = resourceType === "organization.group"
      ? {
        groupId: resourceId,
        action: capability.endsWith(".create") ? "create" : capability.endsWith(".delete") ? "delete" : "update",
      }
      : undefined;
    await audit?.add({
      id: randomUUID(), workspace: context.workspace, at: clock(),
      actor: context.actor, channel: "http", capability, outcome,
      requestId: context.requestId,
      operation: {
        service: "identity",
        resource: { workspace: context.workspace, type: resourceType, id: resourceId },
        ...(profileChange ? { profileChange } : {}),
        ...(groupChange ? { groupChange } : {}),
      },
    }).catch(() => undefined);
  }

  function handleDirectoryError(reply: FastifyReply, error: unknown) {
    if (isWorkspaceError(error)) {
      if (error.code === "not_found") return scimError(reply, 404, error.message);
      if (error.code === "conflict") return scimError(reply, 409, error.message, "mutability");
      if (error.code === "forbidden") return scimError(reply, 403, error.message, "mutability");
      if (error.code === "invalid_input") return scimError(reply, 400, error.message, "invalidValue");
    }
    return scimError(reply, 500, "An internal SCIM provisioning error occurred.");
  }

  const serviceProviderConfigBody = () => ({
    schemas: [scimSchemas.serviceProviderConfig],
    documentationUri: `${page.origin}/#/admin/p/identity.scim`,
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_COUNT },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{
      type: "oauthbearertoken",
      name: "OAuth Bearer Token",
      description: "Organization-scoped SCIM 2.0 Bearer token created in Admin > Security > SCIM provisioning.",
      specUri: "https://www.rfc-editor.org/info/rfc6750",
      primary: true,
    }],
    meta: { resourceType: "ServiceProviderConfig", location: `${baseUrl}/ServiceProviderConfig` },
  });

  const schemaDefinitions = () => [
    {
      schemas: [scimSchemas.schema],
      id: scimSchemas.user,
      name: "User",
      description: "User Account",
      attributes: [
        { name: "userName", type: "string", multiValued: false, required: true, caseExact: false, mutability: "readWrite", returned: "default", uniqueness: "server" },
        { name: "name", type: "complex", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "displayName", type: "string", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "title", type: "string", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "active", type: "boolean", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "emails", type: "complex", multiValued: true, required: false, mutability: "readWrite", returned: "default" },
      ],
      meta: { resourceType: "Schema", location: `${baseUrl}/Schemas/${encodeURIComponent(scimSchemas.user)}` },
    },
    {
      schemas: [scimSchemas.schema],
      id: scimSchemas.enterpriseUser,
      name: "EnterpriseUser",
      description: "Enterprise User Extension",
      attributes: [
        { name: "employeeNumber", type: "string", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "costCenter", type: "string", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "department", type: "string", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
        { name: "manager", type: "complex", multiValued: false, required: false, mutability: "readWrite", returned: "default" },
      ],
      meta: { resourceType: "Schema", location: `${baseUrl}/Schemas/${encodeURIComponent(scimSchemas.enterpriseUser)}` },
    },
    {
      schemas: [scimSchemas.schema],
      id: scimSchemas.group,
      name: "Group",
      description: "Group",
      attributes: [
        { name: "displayName", type: "string", multiValued: false, required: true, mutability: "readWrite", returned: "default" },
        { name: "members", type: "complex", multiValued: true, required: false, mutability: "readWrite", returned: "default" },
      ],
      meta: { resourceType: "Schema", location: `${baseUrl}/Schemas/${encodeURIComponent(scimSchemas.group)}` },
    },
  ];

  const resourceTypeDefinitions = () => [
    {
      schemas: [scimSchemas.resourceType],
      id: "User",
      name: "User",
      endpoint: "/Users",
      description: "Organization user account",
      schema: scimSchemas.user,
      schemaExtensions: [{ schema: scimSchemas.enterpriseUser, required: false }],
      meta: { resourceType: "ResourceType", location: `${baseUrl}/ResourceTypes/User` },
    },
    {
      schemas: [scimSchemas.resourceType],
      id: "Group",
      name: "Group",
      endpoint: "/Groups",
      description: "Organization group",
      schema: scimSchemas.group,
      meta: { resourceType: "ResourceType", location: `${baseUrl}/ResourceTypes/Group` },
    },
  ];

  async function resolveManagerReference(dir: ScimDirectory, workspace: string, ref: string | null | undefined): Promise<string | null | undefined> {
    if (ref === undefined) return undefined;
    if (ref === null) return null;
    const direct = await dir.getMember(workspace, ref);
    if (direct) return direct.userId;
    const byExternal = await scim.mappingByExternalId(workspace, "User", ref);
    if (byExternal) return byExternal.resourceId;
    if (EMAIL_PATTERN.test(ref)) {
      const byEmail = await dir.findMemberByEmail(workspace, ref);
      if (byEmail) return byEmail.userId;
    }
    throw new WorkspaceError("invalid_input", `SCIM manager "${ref}" was not found in this organization.`);
  }

  function serve(app: FastifyInstance) {
    void app.register(async (scope) => {
      // RFC 7644 clients send `application/scim+json` (optionally with `; charset=utf-8`).
      scope.addContentTypeParser(SCIM_CONTENT_TYPE, { parseAs: "string" }, (_request, body, done) => {
        const text = typeof body === "string" ? body : body.toString("utf8");
        if (!text.trim()) return done(null, {});
        try {
          done(null, JSON.parse(text));
        } catch {
          done(new WorkspaceError("invalid_input", "The SCIM request body is not valid JSON."));
        }
      });

      /* ---- Discovery endpoints ---- */
      scope.get(scimRoutes.serviceProviderConfig, { schema: { hide: true } }, async (request, reply) => {
        if (!await authenticate(request, reply)) return;
        return scimJson(reply, 200, serviceProviderConfigBody());
      });

      scope.get(scimRoutes.schemas, { schema: { hide: true } }, async (request, reply) => {
        if (!await authenticate(request, reply)) return;
        const defs = schemaDefinitions();
        return scimJson(reply, 200, {
          schemas: [scimSchemas.listResponse], totalResults: defs.length, startIndex: 1, itemsPerPage: defs.length, Resources: defs,
        });
      });

      scope.get<{ Params: { id: string } }>(`${scimRoutes.schemas}/:id`, { schema: { hide: true } }, async (request, reply) => {
        if (!await authenticate(request, reply)) return;
        const found = schemaDefinitions().find((entry) => entry.id === request.params.id);
        return found ? scimJson(reply, 200, found) : scimError(reply, 404, "Schema not found.");
      });

      scope.get(scimRoutes.resourceTypes, { schema: { hide: true } }, async (request, reply) => {
        if (!await authenticate(request, reply)) return;
        const defs = resourceTypeDefinitions();
        return scimJson(reply, 200, {
          schemas: [scimSchemas.listResponse], totalResults: defs.length, startIndex: 1, itemsPerPage: defs.length, Resources: defs,
        });
      });

      scope.get<{ Params: { id: string } }>(`${scimRoutes.resourceTypes}/:id`, { schema: { hide: true } }, async (request, reply) => {
        if (!await authenticate(request, reply)) return;
        const found = resourceTypeDefinitions().find((entry) => entry.id.toLowerCase() === request.params.id.toLowerCase());
        return found ? scimJson(reply, 200, found) : scimError(reply, 404, "ResourceType not found.");
      });

      /* ---- Users endpoints ---- */
      scope.get<{ Querystring: { filter?: string; startIndex?: string; count?: string } }>(scimRoutes.users, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        let clauses: ScimFilterClause[] | undefined;
        if (request.query.filter) {
          clauses = parseScimFilter(request.query.filter);
          if (!clauses) return scimError(reply, 400, "Unsupported or invalid SCIM filter expression.", "invalidFilter");
        }
        const [members, mappings] = await Promise.all([
          dir.listMembers(auth.token.workspace),
          scim.listMappings(auth.token.workspace, "User"),
        ]);
        const extByUser = new Map(mappings.map((m) => [m.resourceId, m.externalId]));
        const nameByUser = new Map(members.map((m) => [m.userId, m.name]));
        const filtered = clauses
          ? members.filter((member) => matchesUserFilter(member, extByUser.get(member.userId), clauses!))
          : members;
        const resources = filtered.map((member) =>
          formatScimUser(member, baseUrl, extByUser.get(member.userId), member.managerId ? nameByUser.get(member.managerId) : undefined));
        return scimJson(reply, 200, paginate(resources, request.query));
      });

      scope.get<{ Params: { id: string } }>(`${scimRoutes.users}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const member = await dir.getMember(auth.token.workspace, request.params.id);
        if (!member) return scimError(reply, 404, "User not found in this organization.");
        const mapping = await scim.mappingByResource(auth.token.workspace, "User", member.userId);
        const manager = member.managerId ? await dir.getMember(auth.token.workspace, member.managerId) : undefined;
        return scimJson(reply, 200, formatScimUser(member, baseUrl, mapping?.externalId, manager?.name));
      });

      scope.post(scimRoutes.users, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : undefined;
        if (!body) return scimError(reply, 400, "A SCIM User JSON body is required.", "invalidSyntax");
        const email = extractEmailFromScim(body);
        if (!email) return scimError(reply, 400, "A valid email address in userName or emails is required.", "invalidValue");
        const existingMember = await dir.findMemberByEmail(auth.token.workspace, email);
        if (existingMember) {
          return scimError(reply, 409, `A user with userName "${email}" already exists in this organization.`, "uniqueness");
        }
        const externalId = textValue(body.externalId);
        if (externalId) {
          const dupExt = await scim.mappingByExternalId(auth.token.workspace, "User", externalId);
          if (dupExt) return scimError(reply, 409, `A user with externalId "${externalId}" already exists in this organization.`, "uniqueness");
        }
        const now = clock();
        const name = extractNameFromScim(body, email);
        const active = parseBooleanValue(body.active) ?? true;
        const title = textValue(body.title);
        const userType = textValue(body.userType);
        const ext = extractEnterpriseExtension(body);
        try {
          const managerId = await resolveManagerReference(dir, auth.token.workspace, ext.managerId);
          const account = await provisioning.ensureAccount(auth.token.workspace, { email, name }, now);
          const member = await dir.upsertMember(auth.context, {
            userId: account.userId,
            role: "member",
            state: active ? "active" : "suspended",
            source: "scim",
            ...(title !== undefined ? { title } : {}),
            ...(userType !== undefined ? { employeeType: userType } : {}),
            ...(managerId !== undefined ? { managerId } : {}),
            ...(ext.employeeNumber !== undefined ? { employeeId: ext.employeeNumber } : {}),
            ...(ext.costCenter !== undefined ? { costCenter: ext.costCenter } : {}),
            ...(ext.department !== undefined ? { departmentPath: ext.department, createDepartments: true } : {}),
          }, now);
          if (externalId) {
            await scim.putMapping({ workspace: auth.token.workspace, resourceType: "User", resourceId: member.userId, externalId, updatedAt: now });
          }
          if (!active) {
            await provisioning.revokeMemberSessions(auth.token.workspace, member.userId, now);
          }
          await recordAudit(auth.context, scimAuditActions.userCreated, "organization.member", member.userId);
          await events?.publish(auth.context, scimEvents.userProvisioned.type, {
            userId: member.userId, tokenId: auth.token.id, ...(externalId ? { externalId } : {}),
          }, { subject: member.userId });
          const manager = member.managerId ? await dir.getMember(auth.token.workspace, member.managerId) : undefined;
          const formatted = formatScimUser(member, baseUrl, externalId, manager?.name);
          return scimJson(reply, 201, formatted, formatted.meta.location);
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      scope.put<{ Params: { id: string } }>(`${scimRoutes.users}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const existing = await dir.getMember(auth.token.workspace, request.params.id);
        if (!existing) return scimError(reply, 404, "User not found in this organization.");
        const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : undefined;
        if (!body) return scimError(reply, 400, "A SCIM User JSON body is required.", "invalidSyntax");
        const email = extractEmailFromScim(body) ?? existing.email;
        if (!email) return scimError(reply, 400, "A valid email address in userName or emails is required.", "invalidValue");
        const now = clock();
        const name = extractNameFromScim(body, email);
        const active = parseBooleanValue(body.active) ?? true;
        const title = "title" in body ? (textValue(body.title) ?? null) : null;
        const userType = "userType" in body ? (textValue(body.userType) ?? null) : null;
        const ext = extractEnterpriseExtension(body);
        const externalId = textValue(body.externalId);
        try {
          const identityChanged = name !== existing.name || email !== existing.email?.toLowerCase();
          await provisioning.assertNotProtectedAccount(auth.token.workspace, existing.userId, { allowOwner: false, allowMultiOrg: !identityChanged });
          if (externalId) {
            const dupExt = await scim.mappingByExternalId(auth.token.workspace, "User", externalId);
            if (dupExt && dupExt.resourceId !== existing.userId) {
              return scimError(reply, 409, `A user with externalId "${externalId}" already exists in this organization.`, "uniqueness");
            }
          }
          if (email !== existing.email?.toLowerCase()) {
            const conflict = await dir.findMemberByEmail(auth.token.workspace, email);
            if (conflict && conflict.userId !== existing.userId) {
              return scimError(reply, 409, `Another user with userName "${email}" already exists.`, "uniqueness");
            }
            const globalConflict = await provisioning.findAccountByEmail(email);
            if (globalConflict && globalConflict.userId !== existing.userId) {
              return scimError(reply, 409, `The email address "${email}" is already in use by another account.`, "uniqueness");
            }
          }
          const managerId = await resolveManagerReference(dir, auth.token.workspace, ext.managerId ?? null);
          await dir.upsertMember(auth.context, {
            userId: existing.userId,
            state: active ? "active" : "suspended",
            source: "scim",
            title,
            employeeType: userType,
            managerId: managerId ?? null,
            employeeId: ext.employeeNumber ?? null,
            costCenter: ext.costCenter ?? null,
            departmentPath: ext.department ?? null,
            createDepartments: true,
          }, now);
          if (identityChanged) {
            await provisioning.updateAccount(auth.token.workspace, existing.userId, { name, email, allowOwner: false }, now);
          }
          const updated = (await dir.getMember(auth.token.workspace, existing.userId))!;
          if (externalId) {
            await scim.putMapping({ workspace: auth.token.workspace, resourceType: "User", resourceId: updated.userId, externalId, updatedAt: now });
          } else {
            await scim.removeMapping(auth.token.workspace, "User", updated.userId);
          }
          if (!active) {
            await provisioning.revokeMemberSessions(auth.token.workspace, updated.userId, now);
            await recordAudit(auth.context, scimAuditActions.userDeactivated, "organization.member", updated.userId);
            await events?.publish(auth.context, scimEvents.userDeactivated.type, { userId: updated.userId, tokenId: auth.token.id }, { subject: updated.userId });
          } else {
            await recordAudit(auth.context, scimAuditActions.userUpdated, "organization.member", updated.userId);
            await events?.publish(auth.context, scimEvents.userUpdated.type, { userId: updated.userId, tokenId: auth.token.id, active: true }, { subject: updated.userId });
          }
          const manager = updated.managerId ? await dir.getMember(auth.token.workspace, updated.managerId) : undefined;
          return scimJson(reply, 200, formatScimUser(updated, baseUrl, externalId, manager?.name));
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      scope.patch<{ Params: { id: string } }>(`${scimRoutes.users}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const existing = await dir.getMember(auth.token.workspace, request.params.id);
        if (!existing) return scimError(reply, 404, "User not found in this organization.");
        const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : undefined;
        const operations = Array.isArray(body?.Operations) ? body.Operations : undefined;
        if (!operations) return scimError(reply, 400, "SCIM PatchOp requires an Operations array.", "invalidSyntax");

        const existingMapping = await scim.mappingByResource(auth.token.workspace, "User", existing.userId);
        let nextName = existing.name;
        let nextEmail = existing.email;
        let nextActive = existing.state === "active";
        let nextExternalId = existingMapping?.externalId;
        let nextTitle: string | null | undefined = undefined;
        let nextEmployeeType: string | null | undefined = undefined;
        let nextDepartment: string | null | undefined = undefined;
        let nextCostCenter: string | null | undefined = undefined;
        let nextEmployeeNumber: string | null | undefined = undefined;
        let nextManagerRaw: string | null | undefined = undefined;

        const applyField = (path: string, op: string, value: unknown) => {
          const normalized = path.toLowerCase();
          const isRemove = op === "remove";
          if (normalized === "active") {
            const parsed = parseBooleanValue(value);
            if (parsed !== undefined) nextActive = parsed;
          } else if (normalized === "displayname" || normalized === "name.formatted") {
            const v = textValue(value);
            if (v) nextName = v.slice(0, 200);
          } else if (normalized === "name" && value && typeof value === "object") {
            const obj = value as Record<string, unknown>;
            const formatted = textValue(obj.formatted) ?? [textValue(obj.givenName), textValue(obj.familyName)].filter(Boolean).join(" ");
            if (formatted) nextName = formatted.slice(0, 200);
          } else if (normalized === "name.givenname" || normalized === "name.familyname") {
            const parts = nextName.split(/\s+/);
            const v = textValue(value) ?? "";
            if (normalized === "name.givenname") nextName = [v, ...parts.slice(1)].filter(Boolean).join(" ") || nextName;
            else nextName = [parts[0], v].filter(Boolean).join(" ") || nextName;
          } else if (normalized === "username" || normalized === "emails" || normalized.startsWith("emails[")) {
            if (typeof value === "string" && EMAIL_PATTERN.test(value.trim())) nextEmail = value.trim().toLowerCase();
            else if (Array.isArray(value)) {
              const found = extractEmailFromScim({ emails: value });
              if (found) nextEmail = found;
            }
          } else if (normalized === "externalid") {
            nextExternalId = isRemove ? undefined : textValue(value);
          } else if (normalized === "title") {
            nextTitle = isRemove ? null : (textValue(value) ?? null);
          } else if (normalized === "usertype") {
            nextEmployeeType = isRemove ? null : (textValue(value) ?? null);
          } else if (normalized === `${scimSchemas.enterpriseUser.toLowerCase()}:department` || normalized === "department") {
            nextDepartment = isRemove ? null : (textValue(value) ?? null);
          } else if (normalized === `${scimSchemas.enterpriseUser.toLowerCase()}:costcenter` || normalized === "costcenter") {
            nextCostCenter = isRemove ? null : (textValue(value) ?? null);
          } else if (normalized === `${scimSchemas.enterpriseUser.toLowerCase()}:employeenumber` || normalized === "employeenumber") {
            nextEmployeeNumber = isRemove ? null : (textValue(value) ?? null);
          } else if (normalized === `${scimSchemas.enterpriseUser.toLowerCase()}:manager` || normalized === `${scimSchemas.enterpriseUser.toLowerCase()}:manager.value` || normalized === "manager") {
            if (isRemove || value === null) nextManagerRaw = null;
            else if (typeof value === "string") nextManagerRaw = textValue(value) ?? null;
            else if (typeof value === "object") nextManagerRaw = textValue((value as Record<string, unknown>).value) ?? null;
          } else if (normalized === scimSchemas.enterpriseUser.toLowerCase() && value && typeof value === "object") {
            const ext = extractEnterpriseExtension({ [scimSchemas.enterpriseUser]: value });
            if (ext.department !== undefined) nextDepartment = ext.department;
            if (ext.costCenter !== undefined) nextCostCenter = ext.costCenter;
            if (ext.employeeNumber !== undefined) nextEmployeeNumber = ext.employeeNumber;
            if (ext.managerId !== undefined) nextManagerRaw = ext.managerId;
          }
        };

        for (const rawOp of operations) {
          if (!rawOp || typeof rawOp !== "object") return scimError(reply, 400, "Invalid PatchOp operation.", "invalidSyntax");
          const entry = rawOp as Record<string, unknown>;
          const op = typeof entry.op === "string" ? entry.op.toLowerCase() : "";
          if (op !== "add" && op !== "replace" && op !== "remove") {
            return scimError(reply, 400, `Unsupported PatchOp operation "${String(entry.op)}".`, "invalidValue");
          }
          const path = textValue(entry.path);
          if (path) {
            applyField(path, op, entry.value);
          } else if (entry.value && typeof entry.value === "object" && !Array.isArray(entry.value)) {
            for (const [key, val] of Object.entries(entry.value as Record<string, unknown>)) {
              applyField(key, op, val);
            }
          }
        }

        const now = clock();
        try {
          const identityChanged = nextName !== existing.name || nextEmail !== existing.email;
          await provisioning.assertNotProtectedAccount(auth.token.workspace, existing.userId, { allowOwner: false, allowMultiOrg: !identityChanged });
          if (nextExternalId) {
            const dupExt = await scim.mappingByExternalId(auth.token.workspace, "User", nextExternalId);
            if (dupExt && dupExt.resourceId !== existing.userId) {
              return scimError(reply, 409, `A user with externalId "${nextExternalId}" already exists in this organization.`, "uniqueness");
            }
          }
          if (nextEmail && nextEmail !== existing.email?.toLowerCase()) {
            const conflict = await dir.findMemberByEmail(auth.token.workspace, nextEmail);
            if (conflict && conflict.userId !== existing.userId) {
              return scimError(reply, 409, `Another user with userName "${nextEmail}" already exists.`, "uniqueness");
            }
            const globalConflict = await provisioning.findAccountByEmail(nextEmail);
            if (globalConflict && globalConflict.userId !== existing.userId) {
              return scimError(reply, 409, `The email address "${nextEmail}" is already in use by another account.`, "uniqueness");
            }
          }
          const managerId = await resolveManagerReference(dir, auth.token.workspace, nextManagerRaw);
          await dir.upsertMember(auth.context, {
            userId: existing.userId,
            state: nextActive ? "active" : "suspended",
            source: "scim",
            ...(nextTitle !== undefined ? { title: nextTitle } : {}),
            ...(nextEmployeeType !== undefined ? { employeeType: nextEmployeeType } : {}),
            ...(managerId !== undefined ? { managerId } : {}),
            ...(nextEmployeeNumber !== undefined ? { employeeId: nextEmployeeNumber } : {}),
            ...(nextCostCenter !== undefined ? { costCenter: nextCostCenter } : {}),
            ...(nextDepartment !== undefined ? { departmentPath: nextDepartment, createDepartments: true } : {}),
          }, now);
          if (identityChanged) {
            await provisioning.updateAccount(auth.token.workspace, existing.userId, { name: nextName, email: nextEmail, allowOwner: false }, now);
          }
          const updated = (await dir.getMember(auth.token.workspace, existing.userId))!;
          if (nextExternalId) {
            await scim.putMapping({ workspace: auth.token.workspace, resourceType: "User", resourceId: updated.userId, externalId: nextExternalId, updatedAt: now });
          } else if (existingMapping) {
            await scim.removeMapping(auth.token.workspace, "User", updated.userId);
          }
          if (!nextActive) {
            await provisioning.revokeMemberSessions(auth.token.workspace, updated.userId, now);
            await recordAudit(auth.context, scimAuditActions.userDeactivated, "organization.member", updated.userId);
            await events?.publish(auth.context, scimEvents.userDeactivated.type, { userId: updated.userId, tokenId: auth.token.id }, { subject: updated.userId });
          } else {
            await recordAudit(auth.context, scimAuditActions.userUpdated, "organization.member", updated.userId);
            await events?.publish(auth.context, scimEvents.userUpdated.type, { userId: updated.userId, tokenId: auth.token.id, active: true }, { subject: updated.userId });
          }
          const manager = updated.managerId ? await dir.getMember(auth.token.workspace, updated.managerId) : undefined;
          return scimJson(reply, 200, formatScimUser(updated, baseUrl, nextExternalId, manager?.name));
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      scope.delete<{ Params: { id: string } }>(`${scimRoutes.users}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const existing = await dir.getMember(auth.token.workspace, request.params.id);
        if (!existing) return scimError(reply, 404, "User not found in this organization.");
        const now = clock();
        try {
          await provisioning.assertNotProtectedAccount(auth.token.workspace, existing.userId, { allowOwner: false, allowMultiOrg: true });
          await dir.deactivateMember(auth.context, existing.userId, now);
          await provisioning.revokeMemberSessions(auth.token.workspace, existing.userId, now);
          await scim.removeMapping(auth.token.workspace, "User", existing.userId);
          await recordAudit(auth.context, scimAuditActions.userDeactivated, "organization.member", existing.userId);
          await events?.publish(auth.context, scimEvents.userDeactivated.type, { userId: existing.userId, tokenId: auth.token.id }, { subject: existing.userId });
          return reply.code(204).header("Cache-Control", "no-store").send();
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      /* ---- Groups endpoints ---- */
      scope.get<{ Querystring: { filter?: string; startIndex?: string; count?: string } }>(scimRoutes.groups, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        let clauses: ScimFilterClause[] | undefined;
        if (request.query.filter) {
          clauses = parseScimFilter(request.query.filter);
          if (!clauses) return scimError(reply, 400, "Unsupported or invalid SCIM filter expression.", "invalidFilter");
        }
        const [groups, mappings] = await Promise.all([
          dir.listGroups(auth.token.workspace),
          scim.listMappings(auth.token.workspace, "Group"),
        ]);
        const extByGroup = new Map(mappings.map((m) => [m.resourceId, m.externalId]));
        const filtered = clauses
          ? groups.filter((group) => matchesGroupFilter(group, extByGroup.get(group.id), clauses!))
          : groups;
        const resources = filtered.map((group) => formatScimGroup(group, baseUrl, extByGroup.get(group.id)));
        return scimJson(reply, 200, paginate(resources, request.query));
      });

      scope.get<{ Params: { id: string } }>(`${scimRoutes.groups}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const group = await dir.getGroup(auth.token.workspace, request.params.id);
        if (!group) return scimError(reply, 404, "Group not found in this organization.");
        const mapping = await scim.mappingByResource(auth.token.workspace, "Group", group.id);
        return scimJson(reply, 200, formatScimGroup(group, baseUrl, mapping?.externalId));
      });

      scope.post(scimRoutes.groups, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : undefined;
        const displayName = textValue(body?.displayName);
        if (!displayName) return scimError(reply, 400, "A SCIM Group displayName is required.", "invalidValue");
        const existing = await dir.findGroupByName(auth.token.workspace, displayName);
        if (existing) return scimError(reply, 409, `A group named "${displayName}" already exists in this organization.`, "uniqueness");
        const externalId = textValue(body?.externalId);
        if (externalId) {
          const dupExt = await scim.mappingByExternalId(auth.token.workspace, "Group", externalId);
          if (dupExt) return scimError(reply, 409, `A group with externalId "${externalId}" already exists in this organization.`, "uniqueness");
        }
        const now = clock();
        try {
          const memberIds = extractMemberIdsFromValue(body?.members);
          const created = await dir.createGroup(auth.token.workspace, { name: displayName, memberIds }, now);
          if (externalId) {
            await scim.putMapping({ workspace: auth.token.workspace, resourceType: "Group", resourceId: created.id, externalId, updatedAt: now });
          }
          await recordAudit(auth.context, scimAuditActions.groupCreated, "organization.group", created.id);
          await events?.publish(auth.context, scimEvents.groupSynced.type, { groupId: created.id, tokenId: auth.token.id, action: "created" }, { subject: created.id });
          const formatted = formatScimGroup(created, baseUrl, externalId);
          return scimJson(reply, 201, formatted, formatted.meta.location);
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      scope.put<{ Params: { id: string } }>(`${scimRoutes.groups}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const existing = await dir.getGroup(auth.token.workspace, request.params.id);
        if (!existing) return scimError(reply, 404, "Group not found in this organization.");
        if (existing.kind === "department") {
          return scimError(reply, 403, "Department groups are managed automatically from the department tree and cannot be edited via SCIM.", "mutability");
        }
        if (existing.kind === "dynamic") {
          return scimError(reply, 409, "Dynamic groups are managed automatically by their rule and cannot be edited via SCIM.", "mutability");
        }
        const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : undefined;
        const displayName = textValue(body?.displayName);
        if (!displayName) return scimError(reply, 400, "A SCIM Group displayName is required.", "invalidValue");
        const externalId = textValue(body?.externalId);
        const now = clock();
        try {
          if (externalId) {
            const dupExt = await scim.mappingByExternalId(auth.token.workspace, "Group", externalId);
            if (dupExt && dupExt.resourceId !== existing.id) {
              return scimError(reply, 409, `A group with externalId "${externalId}" already exists in this organization.`, "uniqueness");
            }
          }
          const nameConflict = await dir.findGroupByName(auth.token.workspace, displayName);
          if (nameConflict && nameConflict.id !== existing.id) {
            return scimError(reply, 409, `A group named "${displayName}" already exists in this organization.`, "uniqueness");
          }
          const memberIds = extractMemberIdsFromValue(body?.members);
          const updated = await dir.updateGroup(auth.token.workspace, existing.id, { name: displayName, memberIds });
          if (externalId) {
            await scim.putMapping({ workspace: auth.token.workspace, resourceType: "Group", resourceId: updated.id, externalId, updatedAt: now });
          } else {
            await scim.removeMapping(auth.token.workspace, "Group", updated.id);
          }
          await recordAudit(auth.context, scimAuditActions.groupUpdated, "organization.group", updated.id);
          await events?.publish(auth.context, scimEvents.groupSynced.type, { groupId: updated.id, tokenId: auth.token.id, action: "updated" }, { subject: updated.id });
          return scimJson(reply, 200, formatScimGroup(updated, baseUrl, externalId));
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      scope.patch<{ Params: { id: string } }>(`${scimRoutes.groups}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        const existing = await dir.getGroup(auth.token.workspace, request.params.id);
        if (!existing) return scimError(reply, 404, "Group not found in this organization.");
        if (existing.kind === "department") {
          return scimError(reply, 403, "Department groups are managed automatically from the department tree and cannot be edited via SCIM.", "mutability");
        }
        if (existing.kind === "dynamic") {
          return scimError(reply, 409, "Dynamic groups are managed automatically by their rule and cannot be edited via SCIM.", "mutability");
        }
        const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : undefined;
        const operations = Array.isArray(body?.Operations) ? body.Operations : undefined;
        if (!operations) return scimError(reply, 400, "SCIM PatchOp requires an Operations array.", "invalidSyntax");

        const existingMapping = await scim.mappingByResource(auth.token.workspace, "Group", existing.id);
        let nextName = existing.name;
        let nextExternalId = existingMapping?.externalId;
        const adds: string[] = [];
        const removes: string[] = [];
        let replaceMembers: string[] | undefined;

        for (const rawOp of operations) {
          if (!rawOp || typeof rawOp !== "object") return scimError(reply, 400, "Invalid PatchOp operation.", "invalidSyntax");
          const entry = rawOp as Record<string, unknown>;
          const op = typeof entry.op === "string" ? entry.op.toLowerCase() : "";
          const path = textValue(entry.path) ?? "";
          const lowerPath = path.toLowerCase();
          if (op !== "add" && op !== "replace" && op !== "remove") {
            return scimError(reply, 400, `Unsupported PatchOp operation "${String(entry.op)}".`, "invalidValue");
          }
          if (lowerPath === "displayname") {
            const v = textValue(entry.value);
            if (v) nextName = v;
          } else if (lowerPath === "externalid") {
            nextExternalId = op === "remove" ? undefined : textValue(entry.value);
          } else if (lowerPath === "members") {
            const ids = extractMemberIdsFromValue(entry.value);
            if (op === "add") adds.push(...ids);
            else if (op === "remove") {
              if (ids.length) removes.push(...ids);
              else replaceMembers = [];
            } else if (op === "replace") replaceMembers = ids;
          } else if (lowerPath.startsWith("members[")) {
            const match = /value\s+eq\s+"([^"]+)"/i.exec(path);
            if (match && op === "remove") removes.push(match[1]);
          } else if (!path && entry.value && typeof entry.value === "object" && !Array.isArray(entry.value)) {
            const obj = entry.value as Record<string, unknown>;
            if (textValue(obj.displayName)) nextName = textValue(obj.displayName)!;
            if ("externalId" in obj) nextExternalId = textValue(obj.externalId);
            if ("members" in obj) {
              const ids = extractMemberIdsFromValue(obj.members);
              if (op === "add") adds.push(...ids);
              else if (op === "remove") removes.push(...ids);
              else replaceMembers = ids;
            }
          }
        }

        const now = clock();
        try {
          if (nextExternalId) {
            const dupExt = await scim.mappingByExternalId(auth.token.workspace, "Group", nextExternalId);
            if (dupExt && dupExt.resourceId !== existing.id) {
              return scimError(reply, 409, `A group with externalId "${nextExternalId}" already exists in this organization.`, "uniqueness");
            }
          }
          if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
            const nameConflict = await dir.findGroupByName(auth.token.workspace, nextName);
            if (nameConflict && nameConflict.id !== existing.id) {
              return scimError(reply, 409, `A group named "${nextName}" already exists in this organization.`, "uniqueness");
            }
          }
          if (nextName !== existing.name) {
            await dir.updateGroup(auth.token.workspace, existing.id, { name: nextName });
          }
          const hasMemberOps = replaceMembers !== undefined || adds.length > 0 || removes.length > 0;
          const updated = hasMemberOps
            ? await dir.patchGroupMembers(auth.token.workspace, existing.id, {
              ...(replaceMembers !== undefined ? { replace: replaceMembers } : {}),
              ...(adds.length ? { add: adds } : {}),
              ...(removes.length ? { remove: removes } : {}),
            })
            : (await dir.getGroup(auth.token.workspace, existing.id))!;
          if (nextExternalId) {
            await scim.putMapping({ workspace: auth.token.workspace, resourceType: "Group", resourceId: updated.id, externalId: nextExternalId, updatedAt: now });
          } else if (existingMapping) {
            await scim.removeMapping(auth.token.workspace, "Group", updated.id);
          }
          await recordAudit(auth.context, scimAuditActions.groupUpdated, "organization.group", updated.id);
          await events?.publish(auth.context, scimEvents.groupSynced.type, { groupId: updated.id, tokenId: auth.token.id, action: "updated" }, { subject: updated.id });
          return scimJson(reply, 200, formatScimGroup(updated, baseUrl, nextExternalId));
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });

      scope.delete<{ Params: { id: string } }>(`${scimRoutes.groups}/:id`, { schema: { hide: true } }, async (request, reply) => {
        const auth = await authenticate(request, reply);
        if (!auth) return;
        const dir = directory();
        if (!dir) return scimError(reply, 503, "Organization directory is unavailable.");
        try {
          const deleted = await dir.deleteGroup(auth.token.workspace, request.params.id);
          if (!deleted) return scimError(reply, 404, "Group not found in this organization.");
          await scim.removeMapping(auth.token.workspace, "Group", request.params.id);
          await recordAudit(auth.context, scimAuditActions.groupDeleted, "organization.group", request.params.id);
          await events?.publish(auth.context, scimEvents.groupSynced.type, { groupId: request.params.id, tokenId: auth.token.id, action: "deleted" }, { subject: request.params.id });
          return reply.code(204).header("Cache-Control", "no-store").send();
        } catch (error) {
          return handleDirectoryError(reply, error);
        }
      });
    });
  }

  return { capabilities, serve };
}
