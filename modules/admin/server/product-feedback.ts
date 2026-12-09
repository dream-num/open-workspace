import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  isProductFeedbackCategory,
  labelsForFeedbackCategory,
  PRODUCT_FEEDBACK_CAPABILITIES,
  PRODUCT_FEEDBACK_CATEGORIES,
  PRODUCT_FEEDBACK_DESCRIPTION_MAX,
  PRODUCT_FEEDBACK_MIMES,
  PRODUCT_FEEDBACK_PAGE_PATH_MAX,
  PRODUCT_FEEDBACK_RESOURCE,
  PRODUCT_FEEDBACK_SUMMARY_MAX,
  productFeedbackSubmittedEvent,
  sanitizeFeedbackClientInfo,
  sanitizeFeedbackPagePath,
  validateFeedbackScreenshotDataUrl,
  type ProductFeedbackCategory,
  type ProductFeedbackIssue,
} from "@open-workspace/core/product-feedback";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Config } from "@open-workspace/server-core/config";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ProductFeedbackRepository } from "@open-workspace/server-core/product-feedback";

/*
 * Product Feedback Capabilities (BP82; RD.3, RDY-BP-003, RDY-BP-AT-02):
 *   - `admin.feedback.submit` (write, all authenticated non-guest members, workspace.core, model-free)
 *   - `admin.feedback.list`   (read, org admins / `admin.reports.read` see all workspace feedback; members see only their own)
 *   - `admin.feedback.get`    (read, org admins / `admin.reports.read` see any workspace issue; members see only their own)
 *
 * Privacy & security guarantees:
 *   - Always attaches the `"feedback"` label plus the category label.
 *   - Strips query parameters, tokens, and email addresses from `pagePath` and `clientInfo`.
 *   - Never stores reporter user ID, display name, email, member lists, cookies, or session headers
 *     unless `includeReporter === true`.
 *   - Validates screenshot data URLs strictly (PNG/JPEG/WebP magic bytes, <= 2 MiB; rejects SVG/HTML/javascript:).
 *   - Persists locally in `product_feedback_issues` with zero external accounts; optionally mirrors
 *     to `WORKSPACE_FEEDBACK_ISSUE_URL` when configured by the deployment operator.
 */

const categorySchema: JsonSchema = {
  type: "string",
  enum: [...PRODUCT_FEEDBACK_CATEGORIES],
  description: "Feedback category: bug, suggestion, usability, or other.",
};

const clientInfoSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    viewport: { type: "string", maxLength: 200, description: "Browser viewport dimensions, e.g. 1440x900." },
    locale: { type: "string", maxLength: 200, description: "Active interface locale, e.g. en-US or zh-CN." },
    theme: { type: "string", maxLength: 100, description: "Active color scheme, e.g. light or dark." },
  },
};

const issueSchema: JsonSchema = {
  type: "object",
  required: [
    "id",
    "workspaceId",
    "category",
    "labels",
    "summary",
    "description",
    "pagePath",
    "hasScreenshot",
    "screenshotEdited",
    "reporterIncluded",
    "reporterUserId",
    "createdAt",
  ],
  additionalProperties: false,
  properties: {
    id: { type: "string", description: "Unique feedback issue identifier." },
    workspaceId: { type: "string", description: "Organization workspace identifier." },
    category: categorySchema,
    labels: { type: "array", items: { type: "string" }, description: "Labels applied to this feedback issue (always includes 'feedback')." },
    summary: { type: "string", description: "Short feedback title or summary." },
    description: { type: "string", description: "Detailed feedback notes written by the member." },
    pagePath: { type: "string", description: "Sanitized route path where the feedback was filed." },
    hasScreenshot: { type: "boolean", description: "Whether a screenshot was attached." },
    screenshotDataUrl: { type: "string", description: "Validated PNG/JPEG/WebP base64 data URL when attached and requested." },
    screenshotMime: { type: "string", enum: [...PRODUCT_FEEDBACK_MIMES], description: "Validated screenshot MIME type." },
    screenshotEdited: { type: "boolean", description: "Whether the member redacted or annotated the screenshot." },
    reporterIncluded: { type: "boolean", description: "True only when the member explicitly opted in to attach their identity." },
    reporterUserId: { type: ["string", "null"], description: "Reporter user ID if opted in, otherwise null." },
    reporterName: { type: ["string", "null"], description: "Reporter display name if opted in, otherwise null." },
    clientInfo: clientInfoSchema,
    externalIssueUrl: { type: ["string", "null"], description: "Optional mirrored external issue URL when WORKSPACE_FEEDBACK_ISSUE_URL is configured." },
    createdAt: { type: "number", description: "Creation timestamp in epoch milliseconds." },
  },
};

const base = {
  version: 1,
  module: "admin",
  channels: ["http", "mcp", "cli", "automation"] as const,
  openWorld: false,
  execution: "inline" as const,
};

const submitDefinition: CapabilityDefinition = {
  ...base,
  id: PRODUCT_FEEDBACK_CAPABILITIES.submit,
  kind: "command",
  effect: "write",
  idempotent: false,
  requires: { scopes: ["write"] },
  acts: [{ act: "create", resource: PRODUCT_FEEDBACK_RESOURCE }],
  description: "Submits product feedback with an optional edited PNG/JPEG/WebP screenshot. Always applies the 'feedback' label, sanitizes pagePath/clientInfo, and omits reporter identity unless includeReporter is true.",
  input: {
    type: "object",
    required: ["category", "summary", "description", "pagePath"],
    additionalProperties: false,
    properties: {
      category: categorySchema,
      summary: { type: "string", minLength: 1, maxLength: PRODUCT_FEEDBACK_SUMMARY_MAX, description: "Short feedback summary." },
      description: { type: "string", minLength: 1, maxLength: PRODUCT_FEEDBACK_DESCRIPTION_MAX, description: "Detailed description of the bug or suggestion." },
      pagePath: { type: "string", minLength: 1, maxLength: PRODUCT_FEEDBACK_PAGE_PATH_MAX * 2, description: "Current workspace route path (query parameters and tokens are stripped server-side)." },
      screenshotDataUrl: { type: "string", description: "Optional base64 PNG/JPEG/WebP screenshot data URL (<= 2 MB)." },
      screenshotEdited: { type: "boolean", description: "True when the user drew redactions or highlights on the screenshot." },
      includeReporter: { type: "boolean", description: "Opt-in flag to attach the caller's user ID and name for admin follow-up. Defaults to false (anonymous)." },
      clientInfo: clientInfoSchema,
    },
  },
  output: issueSchema,
};

const listDefinition: CapabilityDefinition = {
  ...base,
  id: PRODUCT_FEEDBACK_CAPABILITIES.list,
  kind: "query",
  effect: "none",
  idempotent: true,
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: PRODUCT_FEEDBACK_RESOURCE }],
  description: "Lists submitted product feedback issues in the caller's workspace. Organization administrators and admin.reports.read holders see all workspace issues; other members see only issues they opted to sign with their own user ID.",
  input: {
    type: "object",
    additionalProperties: false,
    properties: {
      category: categorySchema,
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of issues to return (default 50)." },
      includeScreenshotData: { type: "boolean", description: "Include base64 screenshotDataUrl in list items (default false)." },
    },
  },
  output: {
    type: "object",
    required: ["issues"],
    additionalProperties: false,
    properties: {
      issues: { type: "array", items: issueSchema, description: "Matching product feedback issues, newest first." },
    },
  },
};

const getDefinition: CapabilityDefinition = {
  ...base,
  id: PRODUCT_FEEDBACK_CAPABILITIES.get,
  kind: "query",
  effect: "none",
  idempotent: true,
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: PRODUCT_FEEDBACK_RESOURCE }],
  description: "Gets one product feedback issue (including its validated screenshot if attached). Organization administrators and admin.reports.read holders can inspect any workspace issue; other members can inspect only their own opted-in issues.",
  input: {
    type: "object",
    required: ["id"],
    additionalProperties: false,
    properties: {
      id: { type: "string", minLength: 1, maxLength: 128, description: "Feedback issue identifier." },
    },
  },
  output: issueSchema,
};

async function requireActiveNonGuestMember(context: ExecutionContext, memberships?: Memberships): Promise<void> {
  if (context.actor?.kind === "system") return;
  if (context.role === "guest" || context.actor?.kind !== "person") {
    throw new WorkspaceError("forbidden", "Only active non-guest organization members can submit or read workspace product feedback.");
  }
  if (memberships?.membership && context.actor?.id && context.actor.id !== "local-user") {
    const member = await memberships.membership(context.workspace, context.actor.id).catch(() => undefined);
    if (member && (member.state !== "active" || member.role === "guest")) {
      throw new WorkspaceError("forbidden", "Only active non-guest workspace members can access product feedback.");
    }
  }
}

async function canReadAllWorkspaceFeedback(
  context: ExecutionContext,
  adminPrivileges?: AdminPrivilegeService,
): Promise<boolean> {
  if (context.delegation && !context.delegation.administer) return false;
  if (isUnrestrictedOrgAdmin(context)) return true;
  if (!adminPrivileges) return false;
  if (await adminPrivileges.isUnrestrictedAdmin(context)) return true;
  const scope = await adminPrivileges.scopeForPrivileges(context, ["admin.reports.read"]);
  return scope?.mode === "organization";
}

function stripScreenshotForList(issue: ProductFeedbackIssue, includeData: boolean): ProductFeedbackIssue {
  if (includeData) return issue;
  const { screenshotDataUrl: _omit, ...rest } = issue;
  return rest;
}

const WEBHOOK_RESPONSE_MAX_BYTES = 64 * 1024;
const EXTERNAL_ISSUE_URL_MAX_LENGTH = 2048;

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

function validateExternalIssueUrl(candidate: unknown): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > EXTERNAL_ISSUE_URL_MAX_LENGTH || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function mirrorFeedbackToWebhook(
  config: Config | undefined,
  issue: ProductFeedbackIssue,
): Promise<string | null> {
  const endpoint = config?.feedbackIssueUrl?.trim();
  if (!endpoint) return null;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config?.feedbackIssueToken) {
      headers.authorization = `Bearer ${config.feedbackIssueToken}`;
    }
    const response = await fetch(parsed.toString(), {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({
        id: issue.id,
        labels: issue.labels,
        category: issue.category,
        summary: issue.summary,
        description: issue.description,
        pagePath: issue.pagePath,
        hasScreenshot: issue.hasScreenshot,
        screenshotEdited: issue.screenshotEdited,
        reporterIncluded: issue.reporterIncluded,
        ...(issue.clientInfo ? { clientInfo: issue.clientInfo } : {}),
        createdAt: issue.createdAt,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const text = await readBoundedResponseText(response, WEBHOOK_RESPONSE_MAX_BYTES);
    if (!text) return null;
    const body = JSON.parse(text) as Record<string, unknown> | undefined;
    return validateExternalIssueUrl(body?.html_url ?? body?.url);
  } catch {
    return null;
  }
}

export function productFeedbackCapabilities(options: {
  repository: ProductFeedbackRepository | undefined;
  events: Events | undefined;
  memberships: Memberships | undefined;
  adminPrivileges: AdminPrivilegeService | undefined;
  config: Config | undefined;
  now?: () => number;
}): Capability[] {
  const { repository, events, memberships, adminPrivileges, config, now = Date.now } = options;

  const availability = (context: ExecutionContext) => {
    if (!repository) return { state: "unavailable" as const, reason: "Product feedback store is not configured on this server." };
    if (context.role === "guest" || (context.actor?.kind !== "person" && context.actor?.kind !== "system")) {
      return { state: "not_enabled" as const, reason: "Product feedback is only available to active organization members." };
    }
    return { state: "ready" as const };
  };

  return [
    {
      definition: submitDefinition,
      availability,
      async run(input, context) {
        if (!repository) throw new WorkspaceError("unavailable", "Product feedback store is not configured.");
        await requireActiveNonGuestMember(context, memberships);

        const raw = input as {
          category: unknown;
          summary: unknown;
          description: unknown;
          pagePath: unknown;
          screenshotDataUrl?: unknown;
          screenshotEdited?: unknown;
          includeReporter?: unknown;
          clientInfo?: unknown;
        };

        if (!isProductFeedbackCategory(raw.category)) {
          throw new WorkspaceError("invalid_input", "Category must be one of bug, suggestion, usability, or other.");
        }
        const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
        if (!summary || summary.length > PRODUCT_FEEDBACK_SUMMARY_MAX) {
          throw new WorkspaceError("invalid_input", `Summary must be between 1 and ${PRODUCT_FEEDBACK_SUMMARY_MAX} characters.`);
        }
        const description = typeof raw.description === "string" ? raw.description.trim() : "";
        if (!description || description.length > PRODUCT_FEEDBACK_DESCRIPTION_MAX) {
          throw new WorkspaceError("invalid_input", `Description must be between 1 and ${PRODUCT_FEEDBACK_DESCRIPTION_MAX} characters.`);
        }
        const pagePath = sanitizeFeedbackPagePath(typeof raw.pagePath === "string" ? raw.pagePath : "#/");
        const clientInfo = sanitizeFeedbackClientInfo(raw.clientInfo);

        let screenshotDataUrl: string | undefined;
        let screenshotMime: ProductFeedbackIssue["screenshotMime"];
        let hasScreenshot = false;
        if (raw.screenshotDataUrl !== undefined && raw.screenshotDataUrl !== "") {
          if (typeof raw.screenshotDataUrl !== "string") {
            throw new WorkspaceError("invalid_input", "screenshotDataUrl must be a base64 image data URL.");
          }
          const validated = validateFeedbackScreenshotDataUrl(raw.screenshotDataUrl);
          if (!validated.ok) {
            throw new WorkspaceError("invalid_input", validated.reason);
          }
          hasScreenshot = true;
          screenshotDataUrl = validated.normalizedDataUrl;
          screenshotMime = validated.mime;
        }
        const screenshotEdited = hasScreenshot && raw.screenshotEdited === true;

        // Strictly omit reporter identity unless caller explicitly opts in with `includeReporter: true`.
        const includeReporter = raw.includeReporter === true;
        const reporterUserId = includeReporter && context.actor?.id ? context.actor.id : null;
        const reporterName = includeReporter && typeof context.actor?.name === "string" && context.actor.name.trim()
          ? context.actor.name.trim().slice(0, 120)
          : null;

        const labels = labelsForFeedbackCategory(raw.category);
        const id = `fb_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const createdAt = now();

        const draft: ProductFeedbackIssue = {
          id,
          workspaceId: context.workspace,
          category: raw.category,
          labels,
          summary,
          description,
          pagePath,
          hasScreenshot,
          ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
          ...(screenshotMime ? { screenshotMime } : {}),
          screenshotEdited,
          reporterIncluded: includeReporter,
          reporterUserId,
          reporterName,
          ...(clientInfo ? { clientInfo } : {}),
          externalIssueUrl: null,
          createdAt,
        };

        const externalIssueUrl = await mirrorFeedbackToWebhook(config, draft);
        const stored = await repository.create(context.workspace, {
          ...draft,
          externalIssueUrl,
        });

        await events?.publish(
          context,
          productFeedbackSubmittedEvent.type,
          {
            id: stored.id,
            category: stored.category,
            labels: stored.labels,
            pagePath: stored.pagePath,
            hasScreenshot: stored.hasScreenshot,
            screenshotEdited: stored.screenshotEdited,
            reporterIncluded: stored.reporterIncluded,
          },
          { subject: stored.id },
        );

        return stored;
      },
    },
    {
      definition: listDefinition,
      availability,
      async run(input, context) {
        if (!repository) throw new WorkspaceError("unavailable", "Product feedback store is not configured.");
        await requireActiveNonGuestMember(context, memberships);

        const raw = (input ?? {}) as {
          category?: ProductFeedbackCategory;
          limit?: number;
          includeScreenshotData?: boolean;
        };
        if (raw.category !== undefined && !isProductFeedbackCategory(raw.category)) {
          throw new WorkspaceError("invalid_input", "Unknown feedback category.");
        }
        const canReadAll = await canReadAllWorkspaceFeedback(context, adminPrivileges);
        const includeData = raw.includeScreenshotData === true;
        if (!canReadAll && !context.actor?.id) {
          return { issues: [] };
        }
        const issues = await repository.list(context.workspace, {
          ...(canReadAll ? {} : { reporterUserId: context.actor.id }),
          ...(raw.category ? { category: raw.category } : {}),
          ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
        });
        return {
          issues: issues.map((issue) => stripScreenshotForList(issue, includeData)),
        };
      },
    },
    {
      definition: getDefinition,
      availability,
      async run(input, context) {
        if (!repository) throw new WorkspaceError("unavailable", "Product feedback store is not configured.");
        await requireActiveNonGuestMember(context, memberships);

        const { id } = input as { id: string };
        const issue = await repository.get(context.workspace, id);
        if (!issue) {
          throw new WorkspaceError("not_found", `Feedback issue ${id} was not found.`);
        }
        const canReadAll = await canReadAllWorkspaceFeedback(context, adminPrivileges);
        if (!canReadAll) {
          if (!issue.reporterUserId || issue.reporterUserId !== context.actor?.id) {
            throw new WorkspaceError("forbidden", "You can only view product feedback issues that you submitted with your identity attached.");
          }
        }
        return issue;
      },
    },
  ];
}
