import { randomUUID } from "node:crypto";
import {
  AI_DISCLOSURE_RESOURCE,
  ALLOWED_STYLES_BY_KIND,
  aiContentKinds,
  aiDisclosureRegimes,
  aiExplicitPlacements,
  aiExplicitStyles,
  aiProvenanceStandards,
  aiSourceOrigins,
  containsAiLabel,
  defaultDisclosurePolicy,
  defaultExplicitLabel,
  effectiveDisclosurePolicy,
  normalizeStyles,
  validateDisclosurePolicyUpdate,
  type AiContentKind,
  type AiDisclosurePolicy,
  type AiDisclosureRecord,
  type AiDisclosureStyleConfig,
  type AiDisclosureUserPreferences,
  type AiProvenanceStandard,
  type AiSourceOrigin,
  type EffectiveAiDisclosurePolicy,
  type FileAiDisclosureSummary,
} from "@open-workspace/core/ai-disclosure";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { agentCall } from "@open-workspace/server-core/agents";
import {
  embedAiProvenance,
  inspectAiProvenance,
  MAX_AI_INSPECT_BYTES,
  type AiDisclosurePort,
} from "@open-workspace/server-core/ai-disclosure";
import { recordedFirst, type AuditRecord, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { RegionPolicyService } from "@open-workspace/server-core/region";
import type { BlobStores } from "@open-workspace/server-core/storage";
import type { AiDisclosureRepository } from "./disclosure-repository.ts";

/*
 * AI-Generated Content Disclosure Service (BP65; Supplementary Requirement W.1 - W.6).
 *
 * - Resolves jurisdiction-mandatory legal locks directly from the organization's G9 region (`REGION_POLICY`).
 * - Enforces non-disableable explicit/implicit/interaction disclosures in mainland China (CN) and
 *   interaction/implicit/published disclosures in EU/EEA (EU), while allowing full customization in JP/US/CA/OTHER.
 * - Stamps C2PA JUMBF, China GB 45438-2025 `AIGC`, IPTC/XMP, and visible PNG corner badges automatically.
 * - Inspects incoming uploaded/received files for C2PA / GB 45438 provenance.
 * - Audits generation & provenance strictly by `modelUse` (NEVER storing `userId` or person names in disclosure records).
 * - Exposes NO mark-removal capability anywhere.
 */

const MAX_INSPECT_BYTES = MAX_AI_INSPECT_BYTES;
const MAX_INSPECT_BASE64 = Math.ceil((MAX_INSPECT_BYTES * 4) / 3) + 64;

async function readStreamBounded(stream: AsyncIterable<Uint8Array | Buffer>, maxBytes: number): Promise<Uint8Array | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      const destroyable = stream as { destroy?: () => void };
      if (typeof destroyable.destroy === "function") destroyable.destroy();
      return undefined;
    }
    chunks.push(buf);
  }
  const merged = Buffer.concat(chunks, total);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

export const DISCLOSURE_PRIVILEGE_ID = "models.disclosure.manage";

const styleConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    style: { type: "string", enum: [...aiExplicitStyles], description: "Explicit visual or spoken style for this content kind." },
    label: { type: "string", maxLength: 64, description: "Optional custom explicit disclosure label text." },
    placement: { type: "string", enum: [...aiExplicitPlacements], description: "Placement for visible labels or banners." },
  },
};

const stylesMapSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    media: styleConfigSchema,
    audio: styleConfigSchema,
    text: styleConfigSchema,
    published: styleConfigSchema,
    interaction: styleConfigSchema,
  },
};

const effectivePolicySchema: JsonSchema = {
  type: "object",
  required: ["workspace", "explicitEnabled", "implicitEnabled", "interactionEnabled", "styles", "jurisdiction", "locks", "updatedAt"],
  properties: {
    workspace: { type: "string", description: "Workspace identifier." },
    explicitEnabled: { type: "boolean", description: "Whether explicit visible or spoken AI labels are active." },
    implicitEnabled: { type: "boolean", description: "Whether C2PA and China GB 45438-2025 implicit metadata is embedded." },
    interactionEnabled: { type: "boolean", description: "Whether AI interaction disclosures are shown in chat, mail, meetings, and external chat platforms." },
    styles: stylesMapSchema,
    serviceProviderCode: { type: "string", description: "Optional organization service provider identifier for GB 45438-2025 ContentProducer and C2PA issuer." },
    updatedAt: { type: "integer", description: "Unix millisecond timestamp of last update (0 when default)." },
    updatedBy: { type: "string", description: "Administrator who last changed the policy." },
    jurisdiction: {
      type: "object",
      required: ["regime", "regionId", "label", "citation", "explicitMandatory", "implicitMandatory", "interactionMandatory", "publishedTextAndMediaExplicitMandatory", "serviceProviderCodeRequired", "mandatoryStandards"],
      properties: {
        regime: { type: "string", enum: [...aiDisclosureRegimes] },
        regionId: { type: "string" },
        regionPlace: { type: "string" },
        label: { type: "string" },
        citation: { type: "string" },
        effectiveDate: { type: "string" },
        explicitMandatory: { type: "boolean" },
        implicitMandatory: { type: "boolean" },
        interactionMandatory: { type: "boolean" },
        publishedTextAndMediaExplicitMandatory: { type: "boolean" },
        serviceProviderCodeRequired: { type: "boolean" },
        mandatoryStandards: { type: "array", items: { type: "string", enum: [...aiProvenanceStandards] } },
      },
    },
    locks: {
      type: "object",
      required: ["explicitLocked", "implicitLocked", "interactionLocked", "publishedExplicitLocked", "serviceProviderCodeRequired"],
      properties: {
        explicitLocked: { type: "boolean" },
        implicitLocked: { type: "boolean" },
        interactionLocked: { type: "boolean" },
        publishedExplicitLocked: { type: "boolean" },
        serviceProviderCodeRequired: { type: "boolean" },
      },
    },
    allowedStylesByKind: {
      type: "object",
      additionalProperties: { type: "array", items: { type: "string" } },
      description: "Permitted explicit label styles for each content kind.",
    },
  },
};

const disclosureRecordSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "resourceType", "resourceId", "contentKind", "modelUse", "standards", "humanEdited", "sourceOrigin", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    resourceType: { type: "string" },
    resourceId: { type: "string" },
    contentKind: { type: "string", enum: [...aiContentKinds] },
    modelUse: { type: "string" },
    standards: { type: "array", items: { type: "string", enum: [...aiProvenanceStandards] } },
    humanEdited: { type: "boolean" },
    sourceOrigin: { type: "string", enum: [...aiSourceOrigins] },
    explicitLabel: { type: "string" },
    serviceProviderCode: { type: "string" },
    details: { type: "object", additionalProperties: true },
    createdAt: { type: "integer" },
    updatedAt: { type: "integer" },
  },
};

const inspectionSchema: JsonSchema = {
  type: "object",
  required: ["containsAiGenerated", "standards", "details"],
  properties: {
    containsAiGenerated: { type: "boolean" },
    standards: { type: "array", items: { type: "string", enum: [...aiProvenanceStandards] } },
    modelUse: { type: "string" },
    generatedAt: { type: "string" },
    humanEdited: { type: "boolean" },
    serviceProviderCode: { type: "string" },
    generator: { type: "string" },
    contentKind: { type: "string", enum: [...aiContentKinds] },
    produceId: { type: "string" },
    label: { type: "string" },
    details: { type: "object", additionalProperties: true },
    records: { type: "array", items: disclosureRecordSchema },
    textMarks: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "fileId", "blockKey", "modelUse", "generatedAt", "humanEdited"],
        properties: {
          id: { type: "string" },
          fileId: { type: "string" },
          blockKey: { type: "string" },
          excerpt: { type: "string" },
          modelUse: { type: "string" },
          generatedAt: { type: "string" },
          humanEdited: { type: "boolean" },
          humanEditedAt: { type: "string" },
          revision: { type: "integer" },
        },
      },
    },
  },
};

export interface AiDisclosureServiceOptions {
  repository: AiDisclosureRepository;
  audit: AuditRepository;
  events?: Events;
  region?: RegionPolicyService;
  adminPrivileges?: AdminPrivilegeService;
  documents?: () => Documents | undefined;
  blobs?: () => BlobStores | undefined;
  now?: () => number;
}

export interface AiDisclosureService {
  port: AiDisclosurePort;
  capabilities: Capability[];
  onModelMediaGenerated(input: {
    workspace: string;
    useId: string;
    bytes: Uint8Array;
    mediaType: string;
    contentKind: "media" | "audio";
    locale?: string;
  }): Promise<{ bytes: Uint8Array; mediaType: string }>;
  onModelTextGenerated(input: {
    workspace: string;
    useId: string;
  }): Promise<void>;
}

const leftOutAdmin = administrationLeftOut;

export function createAiDisclosureService(options: AiDisclosureServiceOptions): AiDisclosureService {
  const { repository, audit, events, region, adminPrivileges } = options;
  const now = options.now ?? Date.now;

  async function requireDisclosureAdmin(context: ExecutionContext) {
    if (context.role === "guest" || (context.actor.kind === "service" && !context.scopes.includes("admin"))) {
      throw new WorkspaceError("forbidden", "Managing AI-generated content disclosure policies requires organization administrator privileges (models.disclosure.manage).");
    }
    if (isUnrestrictedOrgAdmin(context)) return;
    if (adminPrivileges) {
      if (await adminPrivileges.isUnrestrictedAdmin(context)) return;
      const scope = await adminPrivileges.scopeForPrivileges(context, [DISCLOSURE_PRIVILEGE_ID]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError("forbidden", "Managing AI-generated content disclosure policies requires organization administrator privileges (models.disclosure.manage).");
  }

  async function resolveRegion(workspace: string): Promise<{ id: string; place?: string }> {
    if (region?.regionInfo) {
      const info = await region.regionInfo(workspace).catch(() => undefined);
      if (info?.id) return { id: info.id, ...(info.place ? { place: info.place } : {}) };
    }
    const id = await region?.regionOf(workspace).catch(() => undefined) ?? region?.homeRegion?.() ?? "local-primary";
    return { id };
  }

  async function effectivePolicy(workspace: string): Promise<EffectiveAiDisclosurePolicy> {
    const [stored, reg] = await Promise.all([
      repository.getPolicy(workspace),
      resolveRegion(workspace),
    ]);
    return effectiveDisclosurePolicy(stored ?? defaultDisclosurePolicy(workspace), reg.id, reg.place);
  }

  async function userPreferences(workspace: string, userId: string): Promise<AiDisclosureUserPreferences> {
    return (await repository.getUserPreferences(workspace, userId)) ?? {
      workspace,
      userId,
      hideBadgesOwnView: false,
      updatedAt: 0,
    };
  }

  async function recordDisclosure(input: Parameters<AiDisclosurePort["recordDisclosure"]>[0]): Promise<AiDisclosureRecord> {
    const at = now();
    const policy = await effectivePolicy(input.workspace);
    const record: AiDisclosureRecord = {
      id: randomUUID(),
      workspace: input.workspace,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      contentKind: input.contentKind,
      modelUse: input.modelUse,
      standards: input.standards?.length ? [...new Set(input.standards)] : (policy.implicitEnabled ? ["c2pa", "gb45438"] : []),
      humanEdited: Boolean(input.humanEdited),
      sourceOrigin: input.sourceOrigin ?? "generated",
      ...(input.explicitLabel ? { explicitLabel: input.explicitLabel } : {}),
      ...(policy.serviceProviderCode ? { serviceProviderCode: policy.serviceProviderCode } : {}),
      ...(input.details ? { details: input.details } : {}),
      createdAt: at,
      updatedAt: at,
    };
    await repository.putRecord(record);
    return record;
  }

  async function stampMedia(input: Parameters<AiDisclosurePort["stampMedia"]>[0]) {
    const policy = await effectivePolicy(input.workspace);
    const kindStyle = policy.styles[input.contentKind];
    const explicitLabel = kindStyle?.label?.trim() || defaultExplicitLabel(input.locale);
    const shouldStampVisible = input.forceVisibleLabel !== undefined
      ? input.forceVisibleLabel
      : (policy.explicitEnabled && (input.contentKind === "media" || input.contentKind === "published"));
    const shouldEmbedImplicit = policy.implicitEnabled;

    let bytes = input.bytes;
    let standards: AiProvenanceStandard[] = [];
    if (shouldEmbedImplicit || shouldStampVisible) {
      bytes = embedAiProvenance(input.bytes, {
        modelUse: input.modelUse,
        generatedAt: new Date(now()).toISOString(),
        humanEdited: Boolean(input.humanEdited),
        contentKind: input.contentKind,
        mediaType: input.mediaType,
        serviceProviderCode: policy.serviceProviderCode,
      }, {
        mediaType: input.mediaType,
        filename: input.filename,
        implicitMetadata: shouldEmbedImplicit,
        stampVisibleLabel: shouldStampVisible,
        explicitLabel,
        explicitPlacement: kindStyle?.placement,
      });
      if (bytes !== input.bytes && shouldEmbedImplicit) {
        const verified = inspectAiProvenance(bytes, input.mediaType, input.filename);
        standards = [...verified.standards];
      }
    }

    if (input.resourceType && input.resourceId) {
      await recordDisclosure({
        workspace: input.workspace,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        contentKind: input.contentKind,
        modelUse: input.modelUse,
        standards,
        humanEdited: Boolean(input.humanEdited),
        sourceOrigin: input.sourceOrigin ?? "generated",
        ...(shouldStampVisible ? { explicitLabel } : {}),
        details: {
          ...(input.mediaType ? { mediaType: input.mediaType } : {}),
          ...(input.filename ? { filename: input.filename } : {}),
          explicitApplied: shouldStampVisible,
        },
      }).catch(() => undefined);
    }

    return {
      bytes,
      standards,
      explicitApplied: shouldStampVisible,
      ...(shouldStampVisible ? { explicitLabel } : {}),
    };
  }

  async function inspectAndRecord(input: Parameters<AiDisclosurePort["inspectAndRecord"]>[0]) {
    const inspected = inspectAiProvenance(input.bytes, input.mediaType, input.filename);
    if (inspected.containsAiGenerated) {
      const at = now();
      const existing = await repository.listRecords(input.workspace, {
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        limit: 5,
      });
      const prev = existing[0];
      const mergedStandards = [...new Set([...(prev?.standards ?? []), ...inspected.standards])];
      await repository.putRecord({
        id: prev?.id ?? randomUUID(),
        workspace: input.workspace,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        contentKind: inspected.contentKind ?? prev?.contentKind ?? "media",
        modelUse: inspected.modelUse ?? prev?.modelUse ?? "external.detected",
        standards: mergedStandards,
        humanEdited: Boolean(inspected.humanEdited ?? prev?.humanEdited),
        sourceOrigin: prev?.sourceOrigin === "generated" ? "generated" : (input.sourceOrigin ?? "uploaded"),
        explicitLabel: prev?.explicitLabel ?? containsAiLabel(),
        ...(inspected.serviceProviderCode || prev?.serviceProviderCode
          ? { serviceProviderCode: inspected.serviceProviderCode ?? prev?.serviceProviderCode }
          : {}),
        details: {
          ...(prev?.details ?? {}),
          ...(inspected.generator ? { generator: inspected.generator } : {}),
          ...(inspected.produceId ? { produceId: inspected.produceId } : {}),
          ...(inspected.details.embeddedMediaCount ? { embeddedMediaCount: inspected.details.embeddedMediaCount } : {}),
        },
        createdAt: prev?.createdAt ?? at,
        updatedAt: at,
      });
    }
    return inspected;
  }

  async function copyDisclosure(workspace: string, resourceType: string, fromResourceId: string, toResourceId: string) {
    const [existing, marks] = await Promise.all([
      repository.listRecords(workspace, { resourceType, resourceId: fromResourceId, limit: 50 }),
      resourceType === "drive.file" ? repository.listTextMarks(workspace, fromResourceId) : Promise.resolve([]),
    ]);
    const at = now();
    for (const row of existing) {
      await repository.putRecord({
        ...row,
        id: randomUUID(),
        resourceId: toResourceId,
        createdAt: at,
        updatedAt: at,
      });
    }
    for (const mark of marks) {
      await repository.putTextMark(workspace, {
        ...mark,
        id: randomUUID(),
        fileId: toResourceId,
      }, { createdAt: at, updatedAt: at });
    }
  }

  async function markHumanEdited(workspace: string, resourceType: string, resourceId: string, blockKey?: string) {
    const at = now();
    await repository.markRecordsHumanEdited(workspace, resourceType, resourceId, at);
    if (resourceType === "drive.file") {
      await repository.markTextMarksHumanEdited(workspace, resourceId, blockKey, new Date(at).toISOString(), at);
    }
  }

  async function recordTextMark(workspace: string, mark: Parameters<AiDisclosurePort["recordTextMark"]>[1]) {
    const at = now();
    const created = {
      ...mark,
      id: randomUUID(),
      humanEdited: false,
    };
    await repository.putTextMark(workspace, created, { createdAt: at, updatedAt: at });
    // Also ensure a disclosure provenance record exists for this file!
    const existing = await repository.listRecords(workspace, {
      resourceType: "drive.file",
      resourceId: mark.fileId,
      limit: 1,
    });
    if (!existing.length) {
      await recordDisclosure({
        workspace,
        resourceType: "drive.file",
        resourceId: mark.fileId,
        contentKind: "text",
        modelUse: mark.modelUse,
        sourceOrigin: "generated",
        explicitLabel: defaultExplicitLabel(),
        details: { blockKey: mark.blockKey },
      });
    }
    return created;
  }

  async function markTextEdited(workspace: string, fileId: string, blockKey?: string) {
    const at = now();
    const updated = await repository.markTextMarksHumanEdited(workspace, fileId, blockKey, new Date(at).toISOString(), at);
    await repository.markRecordsHumanEdited(workspace, "drive.file", fileId, at);
    return updated;
  }

  async function listTextMarks(workspace: string, fileId: string) {
    return repository.listTextMarks(workspace, fileId);
  }

  async function summariesFor(workspace: string, resourceType: string, resourceIds: readonly string[]): Promise<Map<string, FileAiDisclosureSummary>> {
    const out = new Map<string, FileAiDisclosureSummary>();
    if (!resourceIds.length) return out;
    const rows = await repository.listRecordsForResources(workspace, resourceType, resourceIds);
    for (const row of rows) {
      const prev = out.get(row.resourceId);
      if (!prev) {
        out.set(row.resourceId, {
          containsAiGenerated: true,
          standards: [...row.standards],
          sourceOrigin: row.sourceOrigin,
          contentKind: row.contentKind,
          modelUse: row.modelUse,
          label: row.explicitLabel ?? (row.sourceOrigin === "uploaded" ? containsAiLabel() : defaultExplicitLabel()),
          humanEdited: row.humanEdited,
          createdAt: row.createdAt,
          generatedAt: new Date(row.createdAt).toISOString(),
        });
      } else {
        for (const std of row.standards) {
          if (!prev.standards.includes(std)) prev.standards.push(std);
        }
        if (row.humanEdited) prev.humanEdited = true;
      }
    }
    return out;
  }

  const port: AiDisclosurePort = {
    effectivePolicy,
    userPreferences,
    stampMedia,
    inspectAndRecord,
    recordDisclosure,
    copyDisclosure,
    markHumanEdited,
    recordTextMark,
    markTextEdited,
    listTextMarks,
    summariesFor,
  };

  /* ---- Capabilities (HTTP + MCP + CLI) ---- */

  const policyGet: Capability<Record<string, never>, EffectiveAiDisclosurePolicy & { allowedStylesByKind: typeof ALLOWED_STYLES_BY_KIND }> = {
    definition: {
      id: "models.disclosure.policy.get",
      version: 1,
      module: "models",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      requires: { scopes: ["read"] },
      channels: ["http", "cli"],
      leftOut: leftOutAdmin,
      acts: [{ act: "read", resource: AI_DISCLOSURE_RESOURCE }],
      description: "Reads the organization's effective AI-generated content disclosure policy, including its G9 region's legal regime (China GB 45438-2025, EU AI Act Article 50, Japan, North America, or default), mandatory locks, explicit label styles per content kind, and service provider code.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: effectivePolicySchema,
    } satisfies CapabilityDefinition,
    async run(_input, context) {
      await requireDisclosureAdmin(context);
      const effective = await effectivePolicy(context.workspace);
      return { ...effective, allowedStylesByKind: ALLOWED_STYLES_BY_KIND };
    },
  };

  interface PolicySetInput {
    explicitEnabled?: boolean;
    implicitEnabled?: boolean;
    interactionEnabled?: boolean;
    styles?: Partial<Record<AiContentKind, Partial<AiDisclosureStyleConfig>>>;
    serviceProviderCode?: string | null;
  }

  const policySet: Capability<PolicySetInput, EffectiveAiDisclosurePolicy & { allowedStylesByKind: typeof ALLOWED_STYLES_BY_KIND }> = {
    definition: {
      id: "models.disclosure.policy.set",
      version: 1,
      module: "models",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      requires: { scopes: ["write"] },
      channels: ["http", "cli"],
      leftOut: leftOutAdmin,
      acts: [{ act: "set_policy", resource: AI_DISCLOSURE_RESOURCE }],
      description: "Updates the organization's AI-generated content disclosure policy, label styles, placement, and service provider code. Enforces legal floors from the organization's G9 region: mainland China (CN) refuses disabling explicit, implicit, or interaction disclosures; EU/EEA refuses disabling interaction, implicit C2PA, or published explicit disclosures; Japan, US, Canada, and other regions allow full customization.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          explicitEnabled: { type: "boolean", description: "Whether explicit visible or spoken labels are enabled (locked ON in CN and for published media/text in EU)." },
          implicitEnabled: { type: "boolean", description: "Whether C2PA and GB 45438-2025 implicit metadata is embedded (locked ON in CN and EU)." },
          interactionEnabled: { type: "boolean", description: "Whether AI interaction disclosures are shown in Chat, Mail, Meet, and chat platforms (locked ON in CN and EU)." },
          styles: stylesMapSchema,
          serviceProviderCode: { type: ["string", "null"], maxLength: 128, description: "Organization service provider code written into GB 45438-2025 ContentProducer and C2PA issuer. Pass null to clear." },
        },
      },
      output: effectivePolicySchema,
    } satisfies CapabilityDefinition,
    async run(input, context) {
      await requireDisclosureAdmin(context);
      const reg = await resolveRegion(context.workspace);
      const check = validateDisclosurePolicyUpdate(input, reg.id, reg.place);
      if (!check.ok) {
        throw new WorkspaceError(check.code, check.reason, check.citation ? { detail: { citation: check.citation, regionId: reg.id } } : {});
      }

      const existing = (await repository.getPolicy(context.workspace)) ?? defaultDisclosurePolicy(context.workspace);
      const next: AiDisclosurePolicy = {
        workspace: context.workspace,
        explicitEnabled: input.explicitEnabled ?? existing.explicitEnabled,
        implicitEnabled: input.implicitEnabled ?? existing.implicitEnabled,
        interactionEnabled: input.interactionEnabled ?? existing.interactionEnabled,
        styles: normalizeStyles(input.styles, existing.styles),
        ...(input.serviceProviderCode === null
          ? {}
          : input.serviceProviderCode !== undefined
            ? (input.serviceProviderCode.trim() ? { serviceProviderCode: input.serviceProviderCode.trim() } : {})
            : (existing.serviceProviderCode ? { serviceProviderCode: existing.serviceProviderCode } : {})),
        updatedAt: now(),
        updatedBy: context.actor.id,
      };
      const effective = effectiveDisclosurePolicy(next, reg.id, reg.place);

      const auditEntry: AuditRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        at: next.updatedAt,
        actor: context.actor,
        channel: context.channel,
        capability: "models.disclosure.policy.set",
        requestId: context.requestId,
        ...(context.correlationId ? { correlationId: context.correlationId } : {}),
        ...(context.delegation ? { delegation: context.delegation } : {}),
        outcome: "done",
        operation: {
          service: "models",
          resource: { workspace: context.workspace, type: AI_DISCLOSURE_RESOURCE, id: context.workspace },
        },
      };
      if (audit && recordedFirst(context)) {
        try {
          await audit.add(auditEntry);
        } catch {
          throw new WorkspaceError("unavailable", "Could not record the audit entry for this AI disclosure policy change.");
        }
      }
      await repository.putPolicy(next);
      await events?.publish(context, "models.disclosure.policy.changed", {
        workspace: context.workspace,
        regime: effective.jurisdiction.regime,
        explicitEnabled: effective.explicitEnabled,
        implicitEnabled: effective.implicitEnabled,
        interactionEnabled: effective.interactionEnabled,
      }, { subject: context.workspace });
      if (audit && !recordedFirst(context)) {
        await audit.add(auditEntry).catch(() => undefined);
      }

      return { ...effective, allowedStylesByKind: ALLOWED_STYLES_BY_KIND };
    },
  };

  interface InspectInput {
    fileId?: string;
    contentBase64?: string;
    mediaType?: string;
    filename?: string;
  }

  const inspectCap: Capability<InspectInput, Record<string, unknown>> = {
    definition: {
      id: "models.disclosure.inspect",
      version: 1,
      module: "models",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      requires: { scopes: ["read"] },
      channels: ["http", "mcp", "cli", "automation"],
      acts: [
        { act: "read", resource: "drive.file", target: "fileId", when: "fileId" },
        { act: "read", resource: AI_DISCLOSURE_RESOURCE, unless: "fileId" },
      ],
      description: "Inspects either a readable Drive file (by fileId) or base64-encoded file bytes for C2PA Content Credentials, China GB 45438-2025 AIGC metadata, IPTC/XMP provenance, and recorded editor AI text marks. Verifies caller read access before inspecting any Drive file and never removes provenance marks.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          fileId: { type: "string", minLength: 1, maxLength: 128, description: "Drive file identifier to inspect (caller must have read access)." },
          contentBase64: { type: "string", minLength: 1, maxLength: MAX_INSPECT_BASE64 * 2, description: "Base64-encoded raw bytes to inspect directly (PNG, JPEG, WebP, WAV, MP3, MP4, WebM/OGG, PDF, PPTX/DOCX/XLSX, or HTML)." },
          mediaType: { type: "string", maxLength: 128, description: "Optional MIME media type hint when passing contentBase64." },
          filename: { type: "string", maxLength: 256, description: "Optional filename hint when passing contentBase64." },
        },
      },
      output: inspectionSchema,
    } satisfies CapabilityDefinition,
    async run(input, context) {
      if (!input.fileId && !input.contentBase64) {
        throw new WorkspaceError("invalid_input", "Provide either fileId or contentBase64 to inspect for AI-generated content provenance.");
      }
      if (input.fileId && input.contentBase64) {
        throw new WorkspaceError("invalid_input", "Provide either fileId or contentBase64, not both.");
      }

      if (input.fileId) {
        const docs = options.documents?.();
        if (!docs) throw new WorkspaceError("not_configured", "Drive documents service is unavailable for file inspection.");
        const caller = callerOf(context);
        const file = await docs.find(caller, input.fileId);
        if (!file || !await docs.allowed(caller, input.fileId, "read")) {
          throw new WorkspaceError("not_found", "File not found or you do not have permission to read it.");
        }
        let inspected = inspectAiProvenance(new Uint8Array(0));
        const byteInfo = await docs.bytes?.(caller, input.fileId).catch(() => undefined);
        const blobStore = options.blobs?.()?.area("blobs");
        if (byteInfo?.key && blobStore && (byteInfo.size === undefined || byteInfo.size <= MAX_INSPECT_BYTES)) {
          const stream = await blobStore.read(byteInfo.key).catch(() => undefined);
          if (stream) {
            const bytes = await readStreamBounded(stream, MAX_INSPECT_BYTES).catch(() => undefined);
            if (bytes) {
              inspected = inspectAiProvenance(bytes, byteInfo.type || file.mediaType, file.name);
            }
          }
        }
        const [records, textMarks] = await Promise.all([
          repository.listRecords(context.workspace, { resourceType: "drive.file", resourceId: input.fileId, limit: 50 }),
          repository.listTextMarks(context.workspace, input.fileId),
        ]);
        const standards = new Set<AiProvenanceStandard>(inspected.standards);
        let contains = inspected.containsAiGenerated;
        let modelUse = inspected.modelUse;
        let humanEdited = inspected.humanEdited;
        let serviceProviderCode = inspected.serviceProviderCode;
        let label = contains ? containsAiLabel(context.localization?.uiLocale) : undefined;
        for (const rec of records) {
          contains = true;
          for (const s of rec.standards) standards.add(s);
          if (!modelUse && rec.modelUse) modelUse = rec.modelUse;
          if (rec.humanEdited) humanEdited = true;
          else if (humanEdited === undefined) humanEdited = false;
          if (!serviceProviderCode && rec.serviceProviderCode) serviceProviderCode = rec.serviceProviderCode;
          if (rec.explicitLabel) label = rec.explicitLabel;
        }
        if (textMarks.length > 0) {
          contains = true;
          if (!modelUse) modelUse = textMarks[0].modelUse;
          if (textMarks.every((m) => m.humanEdited)) humanEdited = true;
        }
        return {
          ...inspected,
          containsAiGenerated: contains,
          standards: [...standards],
          ...(modelUse ? { modelUse } : {}),
          ...(humanEdited !== undefined ? { humanEdited } : {}),
          ...(serviceProviderCode ? { serviceProviderCode } : {}),
          ...(label ? { label } : {}),
          records,
          textMarks,
        };
      }

      if (input.contentBase64!.length > MAX_INSPECT_BASE64 * 2) {
        throw new WorkspaceError("invalid_input", "contentBase64 must be valid base64 up to 25 MB.");
      }
      const compact = input.contentBase64!.replace(/\s+/g, "");
      if (compact.length > MAX_INSPECT_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
        throw new WorkspaceError("invalid_input", "contentBase64 must be valid base64 up to 25 MB.");
      }
      const bytes = Uint8Array.from(Buffer.from(compact, "base64"));
      const inspected = inspectAiProvenance(bytes, input.mediaType, input.filename);
      return {
        ...inspected,
        ...(inspected.containsAiGenerated ? { label: containsAiLabel(context.localization?.uiLocale) } : {}),
      };
    },
  };

  interface AuditListInput {
    modelUse?: string;
    contentKind?: AiContentKind;
    sourceOrigin?: AiSourceOrigin;
    resourceType?: string;
    resourceId?: string;
    from?: number;
    to?: number;
    limit?: number;
  }

  const auditList: Capability<AuditListInput, { records: AiDisclosureRecord[]; byModelUse: Record<string, number>; byContentKind: Record<string, number>; total: number }> = {
    definition: {
      id: "models.disclosure.audit.list",
      version: 1,
      module: "models",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      requires: { scopes: ["read"] },
      channels: ["http", "cli"],
      leftOut: leftOutAdmin,
      acts: [{ act: "read", resource: AI_DISCLOSURE_RESOURCE }],
      description: "Lists privacy-safe AI-generated content provenance and disclosure audit records for the organization, filterable by modelUse, contentKind, sourceOrigin, resource, and time range. Never stores or filters by individual user identity.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          modelUse: { type: "string", maxLength: 120, description: "Filter by workspace model use identifier (e.g. office.illustration, office.draft)." },
          contentKind: { type: "string", enum: [...aiContentKinds], description: "Filter by content kind (media, audio, text, published, interaction)." },
          sourceOrigin: { type: "string", enum: [...aiSourceOrigins], description: "Filter by provenance origin (generated, uploaded, exported)." },
          resourceType: { type: "string", maxLength: 80, description: "Filter by resource type (e.g. drive.file, mail.message, sites.site)." },
          resourceId: { type: "string", maxLength: 128, description: "Filter by resource identifier." },
          from: { type: "integer", description: "Earliest createdAt Unix millisecond timestamp (inclusive)." },
          to: { type: "integer", description: "Latest createdAt Unix millisecond timestamp (inclusive)." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum records to return (default 100)." },
        },
      },
      output: {
        type: "object",
        required: ["records", "byModelUse", "byContentKind", "total"],
        properties: {
          records: { type: "array", items: disclosureRecordSchema },
          byModelUse: { type: "object", additionalProperties: { type: "integer" } },
          byContentKind: { type: "object", additionalProperties: { type: "integer" } },
          total: { type: "integer" },
        },
      },
    } satisfies CapabilityDefinition,
    async run(input, context) {
      await requireDisclosureAdmin(context);
      const records = await repository.listRecords(context.workspace, input);
      const byModelUse: Record<string, number> = {};
      const byContentKind: Record<string, number> = {};
      for (const row of records) {
        byModelUse[row.modelUse] = (byModelUse[row.modelUse] ?? 0) + 1;
        byContentKind[row.contentKind] = (byContentKind[row.contentKind] ?? 0) + 1;
      }
      return { records, byModelUse, byContentKind, total: records.length };
    },
  };

  const preferencesGet: Capability<Record<string, never>, { preferences: AiDisclosureUserPreferences; policy: { regime: string; explicitEnabled: boolean; implicitEnabled: boolean; interactionEnabled: boolean; styles: Record<AiContentKind, AiDisclosureStyleConfig> } }> = {
    definition: {
      id: "models.disclosure.preferences.get",
      version: 1,
      module: "models",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      requires: { scopes: ["read"] },
      channels: ["http", "mcp", "cli", "automation"],
      acts: [{ act: "read", resource: "models.preference" }],
      description: "Reads the signed-in person's own-view AI disclosure badge preference (hideBadgesOwnView) along with a read-only summary of the organization's active disclosure regime and explicit styles. Own-view preferences affect only the caller's screen and never hide disclosure on content addressed to others.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["preferences", "policy"],
        properties: {
          preferences: {
            type: "object",
            required: ["workspace", "userId", "hideBadgesOwnView", "updatedAt"],
            properties: {
              workspace: { type: "string" },
              userId: { type: "string" },
              hideBadgesOwnView: { type: "boolean" },
              updatedAt: { type: "integer" },
            },
          },
          policy: {
            type: "object",
            required: ["regime", "explicitEnabled", "implicitEnabled", "interactionEnabled", "styles"],
            properties: {
              regime: { type: "string", enum: [...aiDisclosureRegimes] },
              explicitEnabled: { type: "boolean" },
              implicitEnabled: { type: "boolean" },
              interactionEnabled: { type: "boolean" },
              styles: stylesMapSchema,
            },
          },
        },
      },
    } satisfies CapabilityDefinition,
    async run(_input, context) {
      if (context.role === "guest" || context.actor.kind !== "person") {
        throw new WorkspaceError("forbidden", "AI disclosure preferences are available only to signed-in organization members.");
      }
      const [preferences, policy] = await Promise.all([
        userPreferences(context.workspace, context.actor.id),
        effectivePolicy(context.workspace),
      ]);
      return {
        preferences,
        policy: {
          regime: policy.jurisdiction.regime,
          explicitEnabled: policy.explicitEnabled,
          implicitEnabled: policy.implicitEnabled,
          interactionEnabled: policy.interactionEnabled,
          styles: policy.styles,
        },
      };
    },
  };

  const preferencesSet: Capability<{ hideBadgesOwnView: boolean }, { preferences: AiDisclosureUserPreferences }> = {
    definition: {
      id: "models.disclosure.preferences.set",
      version: 1,
      module: "models",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      requires: { scopes: ["write"] },
      channels: ["http", "mcp", "cli", "automation"],
      acts: [{ act: "edit", resource: "models.preference" }],
      description: "Updates the signed-in person's own-view AI disclosure badge preference (hideBadgesOwnView). This setting affects only the caller's own UI view and NEVER suppresses explicit badges on content addressed to other people or removes C2PA/GB 45438 implicit provenance metadata.",
      input: {
        type: "object",
        required: ["hideBadgesOwnView"],
        additionalProperties: false,
        properties: {
          hideBadgesOwnView: { type: "boolean", description: "When true, softens or hides AI disclosure badges in the caller's own UI view only." },
        },
      },
      output: {
        type: "object",
        required: ["preferences"],
        properties: {
          preferences: {
            type: "object",
            required: ["workspace", "userId", "hideBadgesOwnView", "updatedAt"],
            properties: {
              workspace: { type: "string" },
              userId: { type: "string" },
              hideBadgesOwnView: { type: "boolean" },
              updatedAt: { type: "integer" },
            },
          },
        },
      },
    } satisfies CapabilityDefinition,
    async run(input, context) {
      if (context.role === "guest" || context.actor.kind !== "person" || agentCall(context)) {
        throw new WorkspaceError("forbidden", "Only the signed-in person may change their own-view AI disclosure badge preference.");
      }
      const prefs: AiDisclosureUserPreferences = {
        workspace: context.workspace,
        userId: context.actor.id,
        hideBadgesOwnView: Boolean(input.hideBadgesOwnView),
        updatedAt: now(),
      };
      await repository.putUserPreferences(prefs);
      return { preferences: prefs };
    },
  };

  return {
    port,
    capabilities: [policyGet, policySet, inspectCap, auditList, preferencesGet, preferencesSet],
    async onModelMediaGenerated(input) {
      const stamped = await stampMedia({
        workspace: input.workspace,
        bytes: input.bytes,
        mediaType: input.mediaType,
        contentKind: input.contentKind,
        modelUse: input.useId,
        locale: input.locale,
        resourceType: "models.output",
        resourceId: randomUUID(),
        sourceOrigin: "generated",
      });
      return { bytes: stamped.bytes, mediaType: input.mediaType };
    },
    async onModelTextGenerated(input) {
      await recordDisclosure({
        workspace: input.workspace,
        resourceType: "models.output",
        resourceId: randomUUID(),
        contentKind: "text",
        modelUse: input.useId,
        sourceOrigin: "generated",
      }).catch(() => undefined);
    },
  };
}
