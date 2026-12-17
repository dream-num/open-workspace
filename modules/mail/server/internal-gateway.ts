import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { normalizedId, type ExternalPolicy } from "./external.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance } from "fastify";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isSelfHostedProvider, MAILBOX_RESOURCE } from "@open-workspace/mail-contracts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Events } from "@open-workspace/server-core/events";
import type { Identity } from "@open-workspace/server-core/identity";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { extractAppPasswordPrefix, type MailRepository } from "./repository.ts";
import { evaluateOrgRules } from "./security.ts";
import type { MailSettings } from "./settings.ts";
import type { SelfHostedMailboxClient } from "./providers/backend.ts";

/*
 * Internal callbacks from `open-workspace-mail` (gateway / server) back into the Node control plane:
 *
 * - `POST /internal/mail-gateway/v1/route` (inbound RCPT TO address resolution & security policy)
 * - `POST /internal/mail-gateway/v1/auth` (IMAP / POP / SMTP Submission auth: app password + OAuth2)
 * - `POST /internal/mail-gateway/v1/events/arrived` (arrival event publish + RFC 3834 vacation reply)
 *
 * Protected solely by `Authorization: Bearer <WORKSPACE_MAIL_INTERNAL_SECRET>` (`timingSafeEqual`) and
 * hidden from public OpenAPI / capability discovery (`schema: { hide: true }`).
 */

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_VACATION_DEDUP = 10_000;

export type GatewayMailboxKind = "personal" | "shared" | "org_sender";

export interface GatewayRouteRequest {
  address: string;
  senderIp?: string;
  mailFrom?: string;
}

export interface GatewayRoutePolicy {
  spamFilterEnabled: boolean;
  spamThreshold?: number;
  spamAction?: string;
  virusScanEnabled: boolean;
  blockExecutableAttachments: boolean;
  maxInboundBytes?: number;
  maxOutboundAttachmentBytes?: number;
  legalSignature?: string;
  blockedSenders: string[];
  orgRules: unknown[];
}

export interface GatewayRouteEnvelope {
  action: "accept" | "reject" | "quarantine" | "tempfail";
  smtpCode?: number;
  workspaceId?: string;
  mailboxId?: string;
  kind?: GatewayMailboxKind;
  policy?: GatewayRoutePolicy;
}

export interface GatewayAuthRequest {
  protocol: string;
  username?: string;
  credentialType: string;
  secret: string;
  clientIp?: string;
}

export interface GatewayAuthorizedMailbox {
  mailboxId: string;
  address: string;
  kind: GatewayMailboxKind;
  canRead: boolean;
  canSendAs: boolean;
}

export interface OutboundRelayPolicy {
  enabled: boolean;
  host: string;
  port: number;
  security: string;
  user?: string;
  secret?: string;
}

export interface GatewayAuthEnvelope {
  ok: boolean;
  workspaceId?: string;
  userId?: string;
  mailboxes: GatewayAuthorizedMailbox[];
  reason?: string;
  outboundPolicy?: OutboundRelayPolicy;
  securityPolicy?: GatewayRoutePolicy;
}

export interface GatewayEventsArrivedRequest {
  workspaceId: string;
  mailboxId: string;
  address: string;
  messageId: string;
  rfcMessageId?: string;
  folderId: string;
  folderRole?: string;
  from: { email: string; name?: string };
  returnPath?: string;
  subject: string;
  receivedAt: number;
  isSeen?: boolean;
  autoSubmitted?: string;
  precedence?: string;
  listUnsubscribe?: string;
}

export interface MailInternalGatewayOptions {
  external?: ExternalPolicy;
  app: FastifyInstance;
  internalSecret: () => string | undefined;
  repository: MailRepository;
  settings: MailSettings;
  authorization?: () => Authorization | undefined;
  identity?: () => Identity | undefined;
  memberships?: () => Memberships | undefined;
  events?: Events;
  clientOf?: (workspace: string) => Promise<SelfHostedMailboxClient>;
  verifyOAuthToken?: (token: string, workspace?: string) => Promise<{ userId: string; workspaceId?: string } | undefined>;
  now?: () => number;
}

function verifyBearerSecret(header: string | undefined, expected: string | undefined): boolean {
  if (!expected || !header) return false;
  const match = header.match(/^\s*Bearer\s+(.+?)\s*$/i);
  if (!match) return false;
  const providedDigest = createHash("sha256").update(match[1], "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function headerValue(raw: string | string[] | undefined): string | undefined {
  if (typeof raw === "string") return raw.trim() || undefined;
  if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
  return undefined;
}

function shouldSkipVacationReply(body: GatewayEventsArrivedRequest): boolean {
  if (body.folderRole && body.folderRole !== "inbox") return true;
  const sender = (body.from?.email ?? "").trim().toLowerCase();
  const self = body.address.trim().toLowerCase();
  if (!sender || sender === self) return true;
  if (sender.startsWith("mailer-daemon@") || sender.startsWith("postmaster@")
    || sender.startsWith("noreply@") || sender.startsWith("no-reply@")) return true;
  if (body.returnPath !== undefined) {
    const rp = body.returnPath.trim();
    if (rp === "" || rp === "<>") return true;
  }
  if (body.autoSubmitted && body.autoSubmitted.trim().toLowerCase() !== "no") return true;
  if (body.precedence && /^(bulk|junk|list)$/i.test(body.precedence.trim())) return true;
  if (body.listUnsubscribe && body.listUnsubscribe.trim().length > 0) return true;
  return false;
}

export function registerMailInternalGateway(options: MailInternalGatewayOptions): void {
  const now = options.now ?? (() => Date.now());
  const vacationSent = new Map<string, number>();

  function pruneVacationDedup(nowMs: number): void {
    for (const [key, timestamp] of vacationSent) {
      if (nowMs - timestamp >= SEVEN_DAYS_MS) vacationSent.delete(key);
    }
    while (vacationSent.size >= MAX_VACATION_DEDUP) {
      const oldest = vacationSent.keys().next().value;
      if (oldest === undefined) break;
      vacationSent.delete(oldest);
    }
  }

  async function resolveRouteTarget(address: string, workspaceHint?: string): Promise<{
    workspace: string;
    mailboxAddress: string;
    kind: GatewayMailboxKind;
    ownerUser?: string;
    groupId?: string;
    active: boolean;
  } | undefined> {
    const normalized = address.trim().toLowerCase();
    if (!normalized) return undefined;

    let workspace = workspaceHint;
    let targetAddress = normalized;

    const alias = workspace
      ? await options.repository.alias(workspace, normalized)
      : (await options.repository.aliasByAddress?.(normalized))?.[0];
    if (alias) {
      workspace = alias.workspace;
      targetAddress = alias.mailbox.trim().toLowerCase();
    }

    const shared = workspace
      ? await options.repository.sharedMailbox(workspace, targetAddress)
      : (await options.repository.sharedMailboxByAddress?.(targetAddress))?.[0];
    if (shared) {
      return {
        workspace: shared.workspace,
        mailboxAddress: shared.address.toLowerCase(),
        kind: "shared",
        active: true,
      };
    }

    const bindings = workspace
      ? (await options.repository.bindings(workspace)).filter((b) => b.address.toLowerCase() === targetAddress)
      : (await options.repository.bindingsByAddress?.(targetAddress) ?? []);
    const selfHosted = bindings.filter((b) => isSelfHostedProvider(b.provider));
    if (selfHosted.length === 0) {
      const route = await options.repository.groupRoute?.(targetAddress);
      if (!route || route.active === false || (workspace && workspace !== route.workspace)) return undefined;
      const group = await options.memberships?.()?.mailGroup?.(route.workspace, route.groupId);
      if (group?.email !== targetAddress) return undefined;
      return { workspace: route.workspace, mailboxAddress: targetAddress, kind: "shared", active: true, groupId: route.groupId };
    }

    const active = selfHosted.find((b) => b.state === "active") ?? selfHosted[0]!;
    return {
      workspace: active.workspace,
      mailboxAddress: active.address.toLowerCase(),
      kind: active.kind === "organization-sender" ? "org_sender" : "personal",
      ownerUser: active.user,
      active: selfHosted.some((b) => b.state === "active"),
    };
  }

  async function buildPolicy(workspace: string, ownerUser?: string): Promise<{
    policy: GatewayRoutePolicy;
    blocked: Awaited<ReturnType<MailRepository["blockedSenders"]>>;
    rules: Awaited<ReturnType<MailRepository["orgRules"]>>;
  }> {
    const [sec, rules, blocked] = await Promise.all([
      options.settings.securityPolicy(workspace),
      options.repository.orgRules(workspace),
      ownerUser ? options.repository.blockedSenders(workspace, ownerUser) : Promise.resolve([]),
    ]);
    return {
      blocked,
      rules,
      policy: {
        spamFilterEnabled: sec.spamFilterEnabled,
        spamThreshold: sec.spamThreshold,
        spamAction: sec.spamAction,
        virusScanEnabled: sec.virusScanEnabled,
        blockExecutableAttachments: sec.blockExecutableAttachments,
        maxInboundBytes: sec.maxInboundAttachmentBytes,
        maxOutboundAttachmentBytes: sec.maxOutboundAttachmentBytes,
        ...(sec.legalSignature ? { legalSignature: sec.legalSignature } : {}),
        blockedSenders: blocked.map((b) => b.sender),
        orgRules: rules.filter((r) => r.enabled),
      },
    };
  }

  function requireInternalAuth(request: { headers: Record<string, string | string[] | undefined> }): boolean {
    return verifyBearerSecret(headerValue(request.headers.authorization), options.internalSecret());
  }

  // The SMTP server calls after DATA, when both envelope and message headers
  // are available. A local fan-out has already passed the list's own policy.
  options.app.post<{ Body: {
    workspace: string; address: string; sender: string; author: string; messageId: string;
    inReplyTo: string[]; subject: string; text: string; inbox: boolean; authenticationFailed: boolean;
    submittingUser?: string; recipients: string[]; verifiedSender?: boolean; submitted?: boolean; visible?: string[];
    messageDigest?: string; listReplyTo?: string; directRecipients?: string[]; discussion?: { groupId: string; topicId: string };
  } }>("/internal/mail-gateway/v1/message", { schema: { hide: true } }, async (request, reply) => {
    if (!requireInternalAuth(request)) return reply.code(401).send({ error: "unauthorized" });
    const { external, repository } = options;
    const denied = { allowed: false };
    const data = request.body;
    const { workspace } = data;
    if (!external || !workspace) return denied;
    try {
      if (data.submittingUser) {
        const user = data.submittingUser;
        const address = data.address.toLowerCase();
        const directory = options.memberships?.();
        const active = (await directory?.of(user))?.find(entry => entry.id === workspace);
        if (!active || active.role === "guest") return denied;
        if (data.submitted) {
          const messageId = normalizedId(data.messageId);
          if (!messageId || !data.recipients.length) return { allowed: true };
          const peers = data.recipients.map(value => value.toLowerCase());
          await repository.putReplyRoute({ workspace, address, messageId, peers, createdAt: now() });
          const list = data.listReplyTo;
          const direct = new Set(data.directRecipients?.map(value => value.toLowerCase()));
          if (list && data.visible?.includes(list) && direct.has(list)) {
            const route = await repository.groupRoute(list);
            if (route?.workspace === workspace && route.active !== false && route.reply === "group" && data.discussion?.groupId === route.groupId) {
              await repository.putReplyRoute({
                workspace, address: list, messageId, ...data.discussion, peers: peers.filter(peer => direct.has(peer)), createdAt: now(),
              });
            }
          }
          return { allowed: true };
        }
        // SMTP AUTH grants the envelope mailbox, never an unrelated From group.
        if (data.author.toLowerCase() !== address && await repository.groupRoute(data.author.toLowerCase())) return denied;
        const context: ExecutionContext = {
          workspace, role: active.role, actor: { kind: "person", id: user, name: user },
          scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
        };
        const result = await directory?.expandGroupAddresses?.(context, data.recipients, candidate => external.ownsAddress(workspace, candidate));
        if (!result?.matchedGroups.length) {
          await external.checkOutbound(workspace, user, data.recipients);
          return { allowed: true };
        }
        const lists = new Map(result.matchedGroups.map(group => [group.email, group.id]));
        const addresses = await external.recipientMap(workspace, lists);
        const members = [...new Set(result.expanded.map(addr => addresses.get(addr) ?? addr))];
        await external.checkOutbound(workspace, user, members);
        const { rules } = await buildPolicy(workspace, user);
        const terminal = evaluateOrgRules(rules, "outbound", { from: address, to: members, subject: data.subject }).terminal;
        if (terminal?.action.type === "reject" || terminal?.action.type === "quarantine") return denied;
        const replyTo = await external.replyDestination(workspace, lists, data.visible ?? []);
        let discussion: { groupId: string; topicId: string } | undefined;
        for (const [groupEmail, groupId] of lists) {
          const parentId = normalizedId(data.inReplyTo[0]);
          const parent = parentId && await repository.replyRoute(workspace, groupEmail, parentId);
          const archived = await directory?.deliverToGroup?.(context, {
            groupEmail, subject: data.subject, body: data.text,
            ...(parent && parent.groupId === groupId && { topicId: parent.topicId }),
          });
          if (!archived || archived.groupId !== groupId) return denied;
          if (replyTo === groupEmail && members.length) {
            discussion = { groupId, topicId: archived.topicId };
          } else if (data.messageId) await repository.putReplyRoute({
            workspace, address: groupEmail, messageId: normalizedId(data.messageId), peers: [], groupId,
            topicId: archived.topicId, createdAt: now(),
          });
        }
        return { allowed: true, members, replyTo, discussion };
      }
      const resolved = await resolveRouteTarget(data.address, workspace);
      if (!resolved?.active || resolved.workspace !== workspace) return denied;
      const address = resolved.mailboxAddress;
      const route = resolved.groupId ? await repository.groupRoute(address) : undefined;
      if (resolved.groupId && (route?.groupId !== resolved.groupId || route.active === false || route.workspace !== workspace)) return denied;
      const policy = await external.values(workspace, resolved.ownerUser, route);
      if (policy.inbound === "internal") return denied;
      const sender = data.sender.trim().toLowerCase();
      const author = data.author.trim().toLowerCase();
      const aligned = !data.authenticationFailed && !!sender && author === sender;
      if (policy.inbound !== "all" && !data.verifiedSender && await options.settings.mode(workspace) !== "test") return denied;
      if (policy.inbound === "domains" && (!aligned || !policy.domains.includes(sender.split("@")[1]))) return denied;
      const parent = data.inReplyTo.length === 1 && normalizedId(data.inReplyTo[0]);
      const previous = parent ? await repository.replyRoute(workspace, address, parent) : undefined;
      const authenticReply = aligned && previous && previous.groupId === route?.groupId && previous.peers.includes(sender)
        && previous.createdAt >= now() - await options.settings.deliveryDays(workspace) * 86_400_000;
      if (policy.inbound === "replies" && !authenticReply) return denied;
      if (!route) return { allowed: true };
      if (!data.inbox || data.authenticationFailed || !sender || !author) return denied;
      const directory = options.memberships?.();
      const group = await directory?.mailGroup?.(workspace, route.groupId);
      if (!directory?.deliverToGroup || group?.email !== address || group.recipients.length > 500) return denied;
      await external.checkAddress(workspace, address);
      const messageId = normalizedId(data.messageId);
      const known = messageId && await repository.replyRoute(workspace, address, messageId);
      const mailboxes = await external.localMailboxes(workspace);
      const members = [...new Set(group.recipients.flatMap(person => mailboxes.get(person.user) ?? []))];
      if (!known) {
        const context: ExecutionContext = {
          workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
        };
        const archived = await directory.deliverToGroup(context, {
          groupEmail: address, subject: data.subject, body: data.text, externalSender: author,
          ...(authenticReply && previous?.topicId && { topicId: previous.topicId }),
        });
        if (!archived || archived.groupId !== route.groupId) return denied;
        if (messageId && !await repository.putReplyRoute({
          workspace, address, messageId, peers: [], externalSender: author, groupId: archived.groupId,
          ...(archived.moderationState === "approved" && { topicId: archived.topicId, messageDigest: data.messageDigest, members }),
          createdAt: now(),
        })) return denied;
        return { allowed: true, members: archived.moderationState === "approved" ? members : [] };
      }
      // A 451 can follow a partial fan-out. Native per-mailbox idempotency fills only
      // missing copies. Reuse neither approval nor audience for a changed message.
      if (!known.topicId || known.externalSender !== author || known.groupId !== route.groupId ||
          !data.messageDigest || known.messageDigest !== data.messageDigest) return { allowed: true, members: [] };
      const original = new Set(known.members);
      return { allowed: true, members: members.filter(member => original.has(member)) };
    } catch (error) {
      if (error instanceof WorkspaceError && ["invalid_input", "forbidden", "conflict"].includes(error.code)) return denied;
      throw error;
    }
  });

  options.app.post<{ Body: GatewayRouteRequest }>(
    "/internal/mail-gateway/v1/route",
    { schema: { hide: true } },
    async (request, reply): Promise<GatewayRouteEnvelope | unknown> => {
      if (!requireInternalAuth(request)) {
        return reply.code(401).send({ error: "unauthorized", message: "Valid internal bearer secret required." });
      }
      const body = request.body ?? ({} as GatewayRouteRequest);
      const workspaceHint = headerValue(request.headers["x-workspace-id"]);
      const resolved = await resolveRouteTarget(body.address ?? "", workspaceHint);
      if (!resolved) {
        return { action: "reject", smtpCode: 550 };
      }

      const mailFrom = (body.mailFrom ?? "").trim().toLowerCase();
      const { policy, rules } = await buildPolicy(resolved.workspace, resolved.ownerUser);

      const ruleMatch = evaluateOrgRules(rules, "inbound", {
        from: mailFrom,
        to: [resolved.mailboxAddress],
        subject: "",
      });
      if (ruleMatch.terminal?.action.type === "reject") {
        return {
          action: "reject",
          smtpCode: 550,
          workspaceId: resolved.workspace,
          mailboxId: resolved.mailboxAddress,
          kind: resolved.kind,
        };
      }
      if (ruleMatch.terminal?.action.type === "quarantine") {
        return {
          action: "quarantine",
          workspaceId: resolved.workspace,
          mailboxId: resolved.mailboxAddress,
          kind: resolved.kind,
          policy,
        };
      }

      let finalMailbox = resolved.mailboxAddress;
      let finalKind = resolved.kind;
      if (ruleMatch.routeTo) {
        const rerouted = await resolveRouteTarget(ruleMatch.routeTo, resolved.workspace);
        if (rerouted) {
          finalMailbox = rerouted.mailboxAddress;
          finalKind = rerouted.kind;
        }
      }

      return {
        action: "accept",
        workspaceId: resolved.workspace,
        mailboxId: finalMailbox,
        kind: finalKind,
        policy,
      };
    },
  );

  options.app.post<{ Body: GatewayAuthRequest }>(
    "/internal/mail-gateway/v1/auth",
    { schema: { hide: true } },
    async (request, reply): Promise<GatewayAuthEnvelope | unknown> => {
      if (!requireInternalAuth(request)) {
        return reply.code(401).send({ error: "unauthorized", message: "Valid internal bearer secret required." });
      }
      const body = request.body ?? ({} as GatewayAuthRequest);
      const protocol = (body.protocol ?? "").trim().toLowerCase();
      const credentialType = (body.credentialType ?? "").trim().toLowerCase();
      const secret = body.secret ?? "";
      const username = (body.username ?? "").trim().toLowerCase();
      const workspaceHint = headerValue(request.headers["x-workspace-id"]);

      if (!secret) {
        return { ok: false, mailboxes: [], reason: "Credential secret is required." };
      }

      let workspaceId: string | undefined;
      let userId: string | undefined;
      let matchedAppPasswordId: string | undefined;

      if (credentialType === "app_password" || credentialType === "password") {
        const prefix = extractAppPasswordPrefix(secret);
        if (!prefix) {
          return { ok: false, mailboxes: [], reason: "Invalid application password." };
        }
        const matched = await options.repository.verifyAppPassword(prefix, secret);
        if (!matched) {
          return { ok: false, mailboxes: [], reason: "Invalid application password." };
        }
        if (workspaceHint && workspaceHint !== matched.workspace) {
          return { ok: false, mailboxes: [], reason: "workspace_mismatch" };
        }
        workspaceId = matched.workspace;
        userId = matched.user;
        matchedAppPasswordId = matched.id;
      } else if (credentialType === "oauthbearer" || credentialType === "xoauth2") {
        let verified: { userId: string; workspaceId?: string } | undefined;
        if (options.verifyOAuthToken) {
          verified = await options.verifyOAuthToken(secret, workspaceHint);
        } else {
          const idService = options.identity?.();
          if (!idService || typeof idService.delegation !== "function") {
            return { ok: false, mailboxes: [], reason: "OAuth bearer verification is unavailable." };
          }
          const principal = await idService.identify({
            headers: { authorization: `Bearer ${secret}` },
          } as unknown as IncomingMessage).catch(() => undefined);
          if (principal?.user?.id) {
            verified = { userId: principal.user.id, workspaceId: principal.workspace?.id };
          }
        }
        if (!verified) {
          return { ok: false, mailboxes: [], reason: "Invalid or expired OAuth bearer token." };
        }
        userId = verified.userId;
        if (verified.workspaceId) {
          if (workspaceHint && workspaceHint !== verified.workspaceId) {
            return { ok: false, mailboxes: [], reason: "workspace_mismatch" };
          }
          workspaceId = verified.workspaceId;
        } else {
          workspaceId = workspaceHint;
          if (!workspaceId && username) {
            const candidates = await options.repository.bindingsByAddress?.(username) ?? [];
            const owned = candidates.find((b) => b.user === userId && isSelfHostedProvider(b.provider) && b.state === "active");
            workspaceId = owned?.workspace;
          }
        }
        if (!workspaceId) {
          return { ok: false, mailboxes: [], reason: "Workspace could not be determined for OAuth bearer token." };
        }
      } else {
        return { ok: false, mailboxes: [], reason: `Unsupported credential type "${credentialType}".` };
      }

      const membershipService = options.memberships?.();
      if (membershipService) {
        const orgs = await membershipService.of(userId);
        if (!orgs.some((org) => org.id === workspaceId)) {
          return { ok: false, mailboxes: [], reason: "not_a_member" };
        }
      }

      if (protocol === "imap" && !(await options.settings.imapEnabled(workspaceId))) {
        return { ok: false, workspaceId, userId, mailboxes: [], reason: "IMAP access is disabled by your administrator." };
      }
      if (protocol === "pop" && !(await options.settings.popEnabled(workspaceId))) {
        return { ok: false, workspaceId, userId, mailboxes: [], reason: "POP access is disabled by your administrator." };
      }

      const [userBindings, sharedMemberships, allAliases] = await Promise.all([
        options.repository.bindings(workspaceId, userId),
        options.repository.memberships(workspaceId, userId),
        options.repository.aliases(workspaceId),
      ]);

      const activeBindings = userBindings.filter(
        (b) => isSelfHostedProvider(b.provider) && b.state === "active" && (!b.kind || b.kind === "personal" || b.kind === "organization-sender"),
      );

      const authService = options.authorization?.();
      const authContext: ExecutionContext = {
        workspace: workspaceId,
        actor: { kind: "person", id: userId, name: userId },
        scopes: ["read", "write"],
        channel: "http",
        requestId: randomUUID(),
      };

      const mailboxes: GatewayAuthorizedMailbox[] = [];
      const seenAddresses = new Set<string>();

      for (const binding of activeBindings) {
        const addr = binding.address.toLowerCase();
        if (seenAddresses.has(addr)) continue;
        seenAddresses.add(addr);
        let canRead = true;
        if (authService) {
          canRead = await authService
            .check(authContext, { workspace: workspaceId, type: MAILBOX_RESOURCE, id: addr }, "read")
            .then(() => true)
            .catch(() => false);
        }
        if (!canRead) continue;
        mailboxes.push({
          mailboxId: addr,
          address: addr,
          kind: binding.kind === "organization-sender" ? "org_sender" : "personal",
          canRead,
          canSendAs: canRead,
        });
      }

      for (const member of sharedMemberships) {
        const addr = member.address.toLowerCase();
        if (seenAddresses.has(addr)) continue;
        seenAddresses.add(addr);
        if (!member.read && !member.sendAs) continue;
        let authorized = true;
        if (authService) {
          authorized = await authService
            .check(authContext, { workspace: workspaceId, type: MAILBOX_RESOURCE, id: addr }, "read")
            .then(() => true)
            .catch(() => false);
        }
        const canRead = authorized && member.read;
        const canSendAs = authorized && member.sendAs;
        if (!canRead && !canSendAs) continue;
        mailboxes.push({
          mailboxId: addr,
          address: addr,
          kind: "shared",
          canRead,
          canSendAs,
        });
      }

      if (!mailboxes.some((m) => m.canRead || m.canSendAs)) {
        return { ok: false, mailboxes: [], reason: "forbidden" };
      }

      if (username) {
        const aliasTarget = allAliases.find((a) => a.alias.toLowerCase() === username)?.mailbox.toLowerCase();
        const matchesUser = username === userId.toLowerCase();
        const matchesMailbox = mailboxes.some((m) => m.address === username || (aliasTarget !== undefined && m.address === aliasTarget));
        if (!matchesUser && !matchesMailbox) {
          return { ok: false, workspaceId, userId, mailboxes: [], reason: "The requested login identity is not authorized." };
        }
      }

      if (matchedAppPasswordId) {
        await options.repository.touchAppPassword(workspaceId, matchedAppPasswordId, now()).catch(() => undefined);
      }

      const [gateway, built] = await Promise.all([
        options.settings.gateway(workspaceId),
        buildPolicy(workspaceId, userId),
      ]);

      return {
        ok: true,
        workspaceId,
        userId,
        mailboxes,
        ...(gateway.enabled && gateway.host ? {
          outboundPolicy: {
            enabled: gateway.enabled,
            host: gateway.host,
            port: gateway.port,
            security: gateway.security,
            ...(gateway.user ? { user: gateway.user } : {}),
            ...(gateway.secret ? { secret: gateway.secret } : {}),
          },
        } : {}),
        securityPolicy: built.policy,
      };
    },
  );

  options.app.post<{ Body: GatewayEventsArrivedRequest }>(
    "/internal/mail-gateway/v1/events/arrived",
    { schema: { hide: true } },
    async (request, reply) => {
      if (!requireInternalAuth(request)) {
        return reply.code(401).send({ error: "unauthorized", message: "Valid internal bearer secret required." });
      }
      const body = request.body;
      const context: ExecutionContext = {
        workspace: body.workspaceId,
        actor: SYSTEM_ACTOR,
        scopes: [],
        channel: "automation",
        requestId: randomUUID(),
      };
      if (options.events) {
        await options.events.publish(
          context,
          "mail.message.arrived",
          { mailbox: body.address, messages: [body.messageId] },
          { subject: body.address },
        );
      }

      let vacationReplied = false;
      if (options.clientOf && !shouldSkipVacationReply(body)) {
        const nowMs = now();
        const self = body.address.trim().toLowerCase();
        const sender = body.from.email.trim().toLowerCase();
        const dedupKey = `${body.workspaceId}\0${self}\0${sender}`;
        const lastSent = vacationSent.get(dedupKey);
        if (lastSent === undefined || nowMs - lastSent >= SEVEN_DAYS_MS) {
          try {
            const client = await options.clientOf(body.workspaceId);
            const vacationApi = await client.vacation(body.address);
            const vacation = await vacationApi.get();
            const replyText = vacation.text?.trim() ?? "";
            const inWindow = vacation.enabled
              && replyText.length > 0
              && (!vacation.start || nowMs >= Date.parse(vacation.start))
              && (!vacation.end || nowMs <= Date.parse(vacation.end));
            if (inWindow) {
              const domain = body.address.includes("@") ? body.address.slice(body.address.indexOf("@") + 1) : "localhost";
              await client.send(
                { address: body.address },
                {
                  send: `vacation-${randomUUID()}`,
                  messageId: `<${randomUUID()}@${domain}>`,
                  from: body.address,
                  to: [sender],
                  subject: (vacation.subject?.trim() || `Re: ${body.subject || "Out of office"}`).slice(0, 200),
                  text: replyText,
                  headers: { "Auto-Submitted": "auto-replied" },
                  ...(body.rfcMessageId ? { inReplyTo: body.rfcMessageId, references: [body.rfcMessageId] } : {}),
                },
              );
              pruneVacationDedup(nowMs);
              vacationSent.set(dedupKey, nowMs);
              vacationReplied = true;
            }
          } catch {
            // Vacation auto-reply failures must never fail the arrival acknowledgement.
          }
        }
      }

      return { ok: true, vacationReplied };
    },
  );
}
