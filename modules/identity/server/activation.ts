import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ACCOUNT_RESOURCE,
  accountCapabilities,
  accountEvents,
  ACTIVATION_CODE_LENGTH,
  activationStatuses,
  type ActivationEmailDelivery,
  type ActivationStatus,
  type ActivationSummary,
  type IssueActivationBatchInput,
  type IssueActivationBatchOutput,
  type IssuedActivationCode,
} from "@open-workspace/core/accounts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import type { AccountsRepository, StoredActivationCode } from "./repository.ts";

/*
 * Bulk / CSV employee one-time activation codes and links.
 *
 * Security invariants:
 * - Plaintext 8-character codes (unambiguous uppercase alphanumeric, excluding 0/O/1/I/L) and
 *   32-byte link tokens are returned ONCE at issuance and NEVER persisted; only SHA-256 hashes
 *   live in `identity_activation_codes`.
 * - Issuance is strictly restricted to active members belonging exclusively to the caller's
 *   organization, and never allowed for deployment administrators or foreign-organization users.
 * - Listing activations never exposes plaintext codes, links, or hashes.
 */

/** Unambiguous uppercase alphanumeric alphabet (excludes 0, O, 1, I, L). */
export const ACTIVATION_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const ACTIVATION_CODE_PATTERN = new RegExp(`^[${ACTIVATION_CODE_ALPHABET}]{${ACTIVATION_CODE_LENGTH}}$`);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DEFAULT_ACTIVATION_HOURS = 72;
export const MIN_ACTIVATION_HOURS = 1;
export const MAX_ACTIVATION_HOURS = 720;
const MAX_BATCH_ITEMS = 500;
const HOUR_MS = 60 * 60 * 1000;

export const hashActivationSecret = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

/** Constant-time normalized comparison for case-insensitive identifiers (email, employeeId). */
export function constantTimeTextEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left.trim().toLowerCase(), "utf8").digest();
  const b = createHash("sha256").update(right.trim().toLowerCase(), "utf8").digest();
  return timingSafeEqual(a, b);
}

/** Generates one cryptographically random 8-character unambiguous uppercase activation code. */
export function generateActivationCode(): string {
  let out = "";
  for (let i = 0; i < ACTIVATION_CODE_LENGTH; i++) {
    out += ACTIVATION_CODE_ALPHABET[randomInt(0, ACTIVATION_CODE_ALPHABET.length)];
  }
  return out;
}

/** Normalizes a user-typed activation code (strips spaces/hyphens, uppercases) and validates its alphabet & length. */
export function normalizeActivationCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().toUpperCase().replace(/[\s-]+/g, "");
  return ACTIVATION_CODE_PATTERN.test(cleaned) ? cleaned : undefined;
}

/** Builds the one-time activation page URL carrying the link token in the hash fragment. */
export const activationLinkUrl = (origin: string, token: string): string =>
  `${origin}/#/activate/${token}`;

/** Derives the lifecycle status of a stored activation record at `now`. */
export function activationStatus(record: StoredActivationCode, now: number): ActivationStatus {
  if (record.usedAt !== undefined) return "used";
  if (record.revokedAt !== undefined) return "revoked";
  if (record.expiresAt <= now) return "expired";
  return "pending";
}

function summarizeActivation(record: StoredActivationCode, now: number): ActivationSummary {
  return {
    id: record.id,
    workspace: record.workspace,
    userId: record.userId,
    email: record.email,
    requireEmployeeId: record.requireEmployeeId,
    status: activationStatus(record, now),
    issuedBy: record.issuedBy,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(record.usedAt !== undefined ? { usedAt: record.usedAt } : {}),
    ...(record.revokedAt !== undefined ? { revokedAt: record.revokedAt } : {}),
  };
}

export interface ActivationServiceOptions {
  page: URL;
  repository: AccountsRepository;
  memberships: Memberships;
  mail?: OutboundMail;
  events?: Events;
  now?: () => number;
}

export type IssueBatchRequest = IssueActivationBatchInput & { sendEmail?: boolean };

export function activationService(options: ActivationServiceOptions) {
  const { page, repository, memberships, mail, events } = options;
  const clock = options.now ?? (() => Date.now());

  const capability = <Input,>(
    definition: Capability["definition"],
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({ definition, run: run as Capability["run"] });

  const requireAdministrator = (context: ExecutionContext, action: string) => {
    if (context.actor.kind === "service" || context.actor.agent) {
      throw new WorkspaceError("forbidden", `An administrator ${action} in person.`);
    }
    if (!administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", `Only the organization's administrators ${action}.`);
    }
  };

  const capabilities: Capability[] = [
    capability<IssueBatchRequest>(accountCapabilities.issueActivationBatch, async (input, context) => {
      requireAdministrator(context, "issue account activation codes");
      if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_BATCH_ITEMS) {
        throw new WorkspaceError("invalid_input", `Provide between 1 and ${MAX_BATCH_ITEMS} members to issue activation codes for.`);
      }
      const expiresInHours = input.expiresInHours ?? DEFAULT_ACTIVATION_HOURS;
      if (!Number.isInteger(expiresInHours) || expiresInHours < MIN_ACTIVATION_HOURS || expiresInHours > MAX_ACTIVATION_HOURS) {
        throw new WorkspaceError("invalid_input", `expiresInHours must be an integer between ${MIN_ACTIVATION_HOURS} and ${MAX_ACTIVATION_HOURS}.`);
      }
      const defaultRequireEmployeeId = Boolean(input.requireEmployeeId);
      const deploymentAdmin = context.scopes.includes("admin");

      // Pre-validate every member before persisting anything so the batch fails cleanly on invalid input.
      const seenUsers = new Set<string>();
      const prepared: { userId: string; email: string; requireEmployeeId: boolean }[] = [];
      for (const item of input.items) {
        const userId = typeof item.userId === "string" ? item.userId.trim() : "";
        const email = typeof item.email === "string" ? item.email.trim().toLowerCase() : "";
        if (!userId) throw new WorkspaceError("invalid_input", "Each activation item requires a userId.");
        if (seenUsers.has(userId)) throw new WorkspaceError("invalid_input", `Duplicate userId "${userId}" in activation batch.`);
        seenUsers.add(userId);
        if (!email || email.length > 320 || !EMAIL_PATTERN.test(email)) {
          throw new WorkspaceError("invalid_input", `"${String(item.email)}" is not a valid email address.`);
        }
        if (!(await repository.hasUser(userId))) {
          throw new WorkspaceError("not_found", `Member "${userId}" was not found.`);
        }
        if (await repository.isAdministrator(userId)) {
          throw new WorkspaceError("forbidden", "Activation codes cannot be issued for deployment administrators.");
        }
        const theirs = await memberships.of(userId);
        const here = theirs.find((org) => org.id === context.workspace);
        if (!here) {
          throw new WorkspaceError("not_found", `User "${userId}" is not an active member of this organization.`);
        }
        if (theirs.some((org) => org.id !== context.workspace)) {
          throw new WorkspaceError("forbidden", "Activation codes cannot be issued for members who belong to other organizations.");
        }
        if (here.role === "owner" && context.role !== "owner" && !deploymentAdmin) {
          throw new WorkspaceError("forbidden", "Only an organization owner may issue an activation code for an owner.");
        }
        const profile = await repository.userProfile(userId);
        if (profile?.email && profile.email.trim().toLowerCase() !== email) {
          throw new WorkspaceError("invalid_input", `Email "${item.email}" does not match member "${userId}".`);
        }
        prepared.push({
          userId,
          email,
          requireEmployeeId: item.requireEmployeeId ?? defaultRequireEmployeeId,
        });
      }

      const now = clock();
      const expiresAt = now + expiresInHours * HOUR_MS;
      const issued: IssuedActivationCode[] = [];

      await repository.atomically(async (store) => {
        for (const item of prepared) {
          const id = randomUUID();
          const code = generateActivationCode();
          const linkToken = randomBytes(32).toString("base64url");
          await store.putActivationCode({
            id,
            workspace: context.workspace,
            userId: item.userId,
            email: item.email,
            codeHash: hashActivationSecret(code),
            linkHash: hashActivationSecret(linkToken),
            requireEmployeeId: item.requireEmployeeId,
            issuedBy: context.actor.id,
            createdAt: now,
            expiresAt,
          });
          await events?.publish(
            context,
            accountEvents.activationIssued.type,
            {
              account: item.userId,
              activationId: id,
              expiresAt,
              requireEmployeeId: item.requireEmployeeId,
            },
            { subject: item.userId },
          );
          issued.push({
            id,
            userId: item.userId,
            email: item.email,
            code,
            link: activationLinkUrl(page.origin, linkToken),
            requireEmployeeId: item.requireEmployeeId,
            createdAt: now,
            expiresAt,
          });
        }
      });

      noteAudit(context, {
        resource: { workspace: context.workspace, type: ACCOUNT_RESOURCE, id: context.workspace },
      });

      let emailDelivery: ActivationEmailDelivery | undefined;
      if (input.sendEmail === true) {
        const mailConfigured = Boolean(mail) && (await mail!.ready?.(context.workspace).catch(() => false) ?? true);
        let sent = 0;
        let failed = 0;
        if (mailConfigured && mail) {
          for (const entry of issued) {
            try {
              await mail.send({
                workspace: context.workspace,
                to: entry.email,
                subject: "Activate your Open Workspace account",
                text: `Your organization prepared your Open Workspace account (${entry.email}).\n\nOpen this one-time activation link within ${expiresInHours} hours:\n${entry.link}\n\nOr open ${page.origin}, choose "Activate a new account", and enter your email with this one-time activation code:\n${entry.code}\n\nIf you did not expect this message, contact your organization's administrator.\n`,
              }, { idempotencyKey: `activation:${entry.id}` });
              sent += 1;
            } catch {
              failed += 1;
            }
          }
        }
        emailDelivery = { requested: true, mailConfigured, sent, failed };
      }

      return { issued, ...(emailDelivery ? { emailDelivery } : {}) } satisfies IssueActivationBatchOutput;
    }),

    capability<{ userId?: string; status?: ActivationStatus }>(accountCapabilities.listActivations, async (input, context) => {
      requireAdministrator(context, "list account activation codes");
      if (input.status !== undefined && !(activationStatuses as readonly string[]).includes(input.status)) {
        throw new WorkspaceError("invalid_input", "Invalid activation status filter.");
      }
      const now = clock();
      const rows = await repository.activationCodes(context.workspace, input.userId);
      const summaries = rows.map((row) => summarizeActivation(row, now));
      return {
        activations: input.status ? summaries.filter((entry) => entry.status === input.status) : summaries,
      };
    }),

    capability<{ id: string }>(accountCapabilities.revokeActivation, async (input, context) => {
      requireAdministrator(context, "revoke account activation codes");
      const id = typeof input.id === "string" ? input.id.trim() : "";
      if (!id) throw new WorkspaceError("invalid_input", "An activation record id is required.");
      const revoked = await repository.revokeActivationCode(context.workspace, id, clock());
      noteAudit(context, {
        resource: { workspace: context.workspace, type: ACCOUNT_RESOURCE, id },
      });
      return { revoked };
    }),
  ];

  return { capabilities };
}
