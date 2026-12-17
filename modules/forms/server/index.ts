import { createHmac } from "node:crypto";
import { join } from "node:path";
import type { Role } from "@open-workspace/core/access";
import { translateSettings } from "@open-workspace/core/configuration";
import {
  allFormEvents,
  FORM_POLICY_RESOURCE_TYPE,
  FORM_RESOURCE_TYPE,
  FORM_RESPONSE_RESOURCE_TYPE,
} from "@open-workspace/forms-contracts";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { sealer } from "@open-workspace/server-core/config/sealer";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { DOCUMENTS, FORM_COVER_PAGES } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MALWARE_SCANNER } from "@open-workspace/server-core/malware";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { PLATFORM_API, token, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { BASE_RECORD_LOCKS, OFFICE_FORMS_PORT } from "@open-workspace/server-core/office-tables";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { formsAiFeatures, formsModelUses } from "./ai.ts";
import { formCapabilities } from "./capabilities.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { FORMS_REPOSITORY, type StoredForm, type StoredFormResponse } from "./repository.ts";
import { formsResourceLinkResolver, formsResourceLinks } from "./resource-links.ts";
import { registerFormsRoutes } from "./routes.ts";
import { createFormsService } from "./service.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * BP56 Forms server module:
 * - Bound 1:1 to Univer Bases smart tables via `OFFICE_FORMS_PORT`
 * - Organization, department, and group configuration layers for governance policy
 * - Administrative privilege `forms.policy.manage` registered in the workspace privilege catalog
 * - Authorization resolvers for `forms.form` and `forms.response`
 * - All 22 capabilities, 9 declared events, 3 AI model uses, notifications catalog, and admin runbook skill
 */

const layeredScopes: ServerConfigDefinition["scopes"] = ["organization", "department", "group"];

export const formsSettings: ServerConfigDefinition[] = [
  {
    key: "forms.public.allowed",
    version: 1,
    type: "boolean",
    label: "Allow public forms (anyone with the link)",
    description: "Whether form editors may publish forms publicly to unauthenticated visitors without an account. Off by default; sensitivity labels forbidding external sharing always block public forms.",
    default: false,
    scopes: layeredScopes,
    restrictiveUnorderedGroups: true,
    effect: "live",
  },
  {
    key: "forms.anonymous.allowed",
    version: 1,
    type: "boolean",
    label: "Allow anonymous internal forms",
    description: "Whether organization members may create internal anonymous forms (respondents sign in for one-response HMAC deduplication while readers never see identities).",
    default: true,
    scopes: layeredScopes,
    narrows: true,
    effect: "live",
  },
  {
    key: "forms.externalUploads.allowed",
    version: 1,
    type: "boolean",
    label: "Allow external guests to upload files on forms",
    description: "Whether guest accounts may upload files on form file_upload questions. Unauthenticated visitors can never upload files.",
    default: false,
    scopes: layeredScopes,
    restrictiveUnorderedGroups: true,
    effect: "live",
  },
  {
    key: "forms.upload.maxBytes",
    version: 1,
    type: "integer",
    label: "Maximum form file upload size (bytes)",
    description: "Largest file a respondent may upload to a form file_upload question, in bytes. Defaults to 10 MB (10485760).",
    default: 10 * 1024 * 1024,
    minimum: 1024 * 1024,
    maximum: 100 * 1024 * 1024,
    scopes: layeredScopes,
    restrictiveUnorderedGroups: true,
    effect: "live",
  },
  {
    key: "forms.retention.defaultDays",
    version: 1,
    type: "integer",
    label: "Default response retention (days)",
    description: "Default number of days form responses and response uploads are retained before retention policies apply.",
    default: 365,
    minimum: 1,
    maximum: 3650,
    scopes: layeredScopes,
    restrictiveUnorderedGroups: true,
    effect: "live",
  },
  {
    key: "forms.public.rateLimitPerIpPerMinute",
    version: 1,
    type: "integer",
    label: "Public form submissions per IP per minute",
    description: "Maximum unauthenticated submissions from one client IP address per form in each one-minute window.",
    default: 10,
    minimum: 1,
    maximum: 1000,
    scopes: ["organization"],
    effect: "live",
  },
  {
    key: "forms.public.rateLimitPerFormPerMinute",
    version: 1,
    type: "integer",
    label: "Public form total submissions per minute",
    description: "Maximum aggregate unauthenticated submissions accepted by one public form in each one-minute window.",
    default: 120,
    minimum: 5,
    maximum: 10000,
    scopes: ["organization"],
    effect: "live",
  },
  {
    key: "forms.public.challengeAfter",
    version: 1,
    type: "integer",
    label: "Public form local challenge threshold",
    description: "Number of submissions from one client IP in a minute before the built-in local verification challenge is required (no external CAPTCHA needed).",
    default: 2,
    minimum: 1,
    maximum: 100,
    scopes: ["organization"],
    narrows: true,
    effect: "live",
  },
];

export const FORMS_RETENTION_SWEEP = token<
  (workspaceId: string, atMs?: number) => Promise<{ inspected: number; preserved: number; purged: number }>
>("forms.retention-sweep", "runs a BP21 retention sweep for expired Forms responses");

export const forms: ServerModule = {
  manifest: {
    id: "forms",
    version: "0.1.0",
    platform: PLATFORM_API,
    provides: [BASE_RECORD_LOCKS, FORMS_RETENTION_SWEEP, FORM_COVER_PAGES],
    requires: [FORMS_REPOSITORY, DOCUMENTS, OFFICE_FORMS_PORT, CONFIGURATION],
    optional: [
      AUTHORIZATION,
      EVENTS,
      MEMBERSHIPS,
      { ...ORGANIZATION_ROLES, lookup: "on-use" },
      FILE_LABELS,
      NOTIFICATIONS,
      MODELS,
      MALWARE_SCANNER,
      SERVER_SKILLS,
      REGION_POLICY,
      RESOURCE_LINKS,
      { ...RETENTION_PORT, lookup: "on-use" },
      { ...AI_DISCLOSURE_PORT, lookup: "on-use" },
    ],
    configuration: translateSettings(formsSettings, { "zh-CN": settingsZhCN }),
    resourceLinks: [formsResourceLinks],
    events: [...allFormEvents],
    models: formsModelUses,
    aiFeatures: translateFeatures(formsAiFeatures, { "zh-CN": featuresZhCN }),
    privileges: [
      {
        id: "forms.policy.manage",
        name: "Forms governance & policy",
        description: "Configures Forms organization, department, and group governance policies including public publishing, anonymous responses, external uploads, upload size limits, and response retention.",
        acts: ["read", "edit", "change", "set_policy"],
        resourceKinds: [FORM_POLICY_RESOURCE_TYPE, FORM_RESOURCE_TYPE],
        settingPrefixes: ["forms."],
        departmentScopable: true,
      },
    ],
    resourceRoles: [
      {
        resourceKind: FORM_RESOURCE_TYPE,
        label: "Form bound to a smart table",
        roles: [
          { role: "reader", coreRole: "viewer", description: "Smart-table readers: view the form definition and collected responses without editing." },
          { role: "respondent", coreRole: "commenter", description: "Write-only respondent grant: submit responses without reading the bound smart table or other responses." },
          { role: "editor", coreRole: "editor", description: "Smart-table editors: edit questions, branching rules, publish settings, and manage responses." },
          { role: "manager", coreRole: "manager", description: "Smart-table managers: govern permissions, locks, and form lifecycle." },
        ],
        notes: "Forms editors are smart-table editors, readers are smart-table readers, and respondents hold a write-only grant that never reads the bound smart table.",
      },
      {
        resourceKind: FORM_RESPONSE_RESOURCE_TYPE,
        label: "Form response",
        roles: [
          { role: "own_respondent", coreRole: "viewer", description: "View own submitted response receipt and edit own response when the form allows it." },
          { role: "respondent", coreRole: "commenter", description: "Submit a response without reading other people's responses or the bound smart table." },
          { role: "reader", coreRole: "viewer", description: "Smart-table readers: read collected responses (redacted when anonymous)." },
          { role: "editor", coreRole: "editor", description: "Smart-table editors: review, export, and manage collected responses." },
          { role: "manager", coreRole: "manager", description: "Smart-table managers: govern response retention and deletion." },
        ],
      },
      {
        resourceKind: FORM_POLICY_RESOURCE_TYPE,
        label: "Forms governance policy",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Read effective Forms governance policies." },
          { role: "manager", coreRole: "manager", description: "Configure organization, department, and group Forms governance policies." },
        ],
      },
    ],
    attentionKinds: [
      {
        id: "forms.response.received",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; informational notification that a respondent submitted a form.",
        description: "A respondent submitted a new response to a form the caller manages.",
      },
      {
        id: "forms.response.receipt",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; personal confirmation receipt of the caller's own form submission.",
        description: "Confirmation copy of the caller's submitted form response.",
      },
      {
        id: "forms.grade.released",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; notification that quiz scores were released.",
        description: "A form editor released quiz grades for the caller's submission.",
      },
    ],
  },
  async start(context, services) {
    services.find(SERVER_SKILLS)?.add("forms", new URL("../skills/", import.meta.url));
    const region = services.find(REGION_POLICY);
    region?.declareProviders("forms", async () => [{
      id: "forms.store",
      name: "Forms definitions, responses, and challenge store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: true,
      private: true,
    }]);

    const repository = services.get(FORMS_REPOSITORY);
    const documents = services.get(DOCUMENTS);
    const officeForms = services.get(OFFICE_FORMS_PORT);
    const configuration = services.get(CONFIGURATION);
    const authorization = services.find(AUTHORIZATION);
    const notifications = services.find(NOTIFICATIONS);
    const models = services.find(MODELS);

    // Expose authoritative locked smart-table record IDs to Office Base tools & collaboration.
    services.provide(BASE_RECORD_LOCKS, {
      lockedRecordIds: (workspace, baseFileId, tableId) =>
        repository.listLockedBaseRecordIds(workspace, baseFileId, tableId),
      async lockedRecordsByTable(workspace, baseFileId) {
        const rows = await repository.listLockedBaseRecordsByTable(workspace, baseFileId);
        const byTable = new Map<string, Set<string>>();
        for (const row of rows) {
          let set = byTable.get(row.tableId);
          if (!set) {
            set = new Set<string>();
            byTable.set(row.tableId, set);
          }
          set.add(row.baseRecordId);
        }
        return byTable;
      },
    });

    notifications?.catalog("forms", {
      "en-US": {
        "forms.notify.newResponse.title": "New response to {title}",
        "forms.notify.newResponse.body": "A new response was recorded for {title}.",
        "forms.notify.responseCopy.title": "Copy of your response to {title}",
        "forms.notify.responseCopy.body": "Your response to {title} has been saved. Open the link to view it.",
        "forms.notify.gradeReleased.title": "Quiz grade released: {title}",
        "forms.notify.gradeReleased.body": "Your score for {title} is {score} / {possible}.",
      },
      "zh-CN": {
        "forms.notify.newResponse.title": "表单《{title}》收到新答复",
        "forms.notify.newResponse.body": "表单《{title}》已记录一条新的提交答复。",
        "forms.notify.responseCopy.title": "您在《{title}》的答复副本",
        "forms.notify.responseCopy.body": "您提交的《{title}》答复已保存，点击链接即可查看。",
        "forms.notify.gradeReleased.title": "测验成绩已发布：{title}",
        "forms.notify.gradeReleased.body": "您在《{title}》中的得分为 {score} / {possible}。",
      },
    });

    // Register `forms.form` and `forms.response` with the single workspace authorization service (decision 0076 / A.3.6).
    // Derives caller capabilities from the bound smart table (`drive.file`) via `boundary.role` (matching sites/access.ts).
    const roleFromBase = (capabilities: { canRead?: boolean; canEdit?: boolean; canManageAccess?: boolean } | undefined): Role | undefined => {
      if (!capabilities?.canRead) return undefined;
      if (capabilities.canManageAccess) return "manager";
      if (capabilities.canEdit) return "editor";
      return "viewer";
    };

    function formPlacement(id: string, owner: string, capabilities: Parameters<typeof roleFromBase>[0]): Placement {
      const role = roleFromBase(capabilities);
      return { owner, parents: [], boundary: { id, role, actions: { delete: Boolean(capabilities?.canEdit), trash: false, move: false } } };
    }
    authorization?.register({
      type: FORM_RESOURCE_TYPE,
      reviewActions: ["read", "edit", "delete"],
      async reviewCatalog(context, id, _departments, source) {
        const forms = id ? [await repository.getForm(context.workspace, id)] : await repository.listForms(context.workspace);
        const names = new Map<string, string>();
        const origins = new Map<string, string>();
        const placements = new Map<string, Placement>();
        for (const form of forms) {
          if (!form) continue;
          const base = await source("drive.file", form.baseFileId);
          names.set(form.id, form.title);
          origins.set(form.id, base.name ?? form.baseFileId);
          const placement = formPlacement(form.id, base.owner ?? form.createdBy, base.capabilities);
          if (base.capabilities?.canEdit) placement.restrictions = await service.reviewRestrictions(context, form);
          placements.set(form.id, placement);
        }
        return { names, origins, placements };
      },
      async resolve(workspace, ids, authContext) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          const form = await repository.getForm(workspace, id);
          if (!form) continue;
          const baseEntry = await documents.entry(workspace, form.baseFileId);
          const baseCaps = authContext.actor.kind === "system"
            ? undefined
            : await authorization.check(authContext, { workspace, type: "drive.file", id: form.baseFileId }, "read")
              .then((reach) => reach.capabilities, () => undefined);
          placed.set(id, formPlacement(id, baseEntry?.accessOwner ?? form.createdBy, baseCaps));
        }
        return placed;
      },
    });
    function responsePlacement(
      form: StoredForm, response: StoredFormResponse, actor: { kind: string; id: string },
      owner: string | undefined, capabilities: Parameters<typeof roleFromBase>[0],
    ): Placement {
      const base = roleFromBase(capabilities);
      const own = actor.kind !== "system" && !form.publishing.anonymousInternal && response.respondentUserId === actor.id;
      return {
        owner: owner ?? form.createdBy, parents: [],
        boundary: {
          id: response.id, role: base ?? (own ? "viewer" : undefined), reviewSource: base ? "parent" : "respondent",
          actions: { delete: Boolean(capabilities?.canEdit) && !response.recordLocked, trash: false, move: false },
        },
      };
    }
    authorization?.register({
      type: FORM_RESPONSE_RESOURCE_TYPE,
      reviewActions: ["read", "delete"],
      async reviewCatalog(context, id, _departments, source) {
        const { workspace, actor } = context;
        const selected = id ? await repository.getResponse(workspace, id) : undefined;
        const forms = selected ? [await repository.getForm(workspace, selected.formId)] : id ? [] : await repository.listForms(workspace);
        const names = new Map<string, string>();
        const origins = new Map<string, string>();
        const placements = new Map<string, Placement>();
        for (const form of forms) {
          if (!form) continue;
          const base = await source("drive.file", form.baseFileId);
          // Never discover respondents through an anonymous submission or return answers in the review.
          if (!base.capabilities?.canRead && form.publishing.anonymousInternal) continue;
          const responses = selected ? [selected] : base.capabilities?.canRead
            ? await repository.listResponses(workspace, form.id, { limit: Number.MAX_SAFE_INTEGER })
            : await repository.listResponsesByRespondent(workspace, form.id, actor.id);
          for (const response of responses) {
            const placement = responsePlacement(form, response, actor, base.owner, base.capabilities);
            if (!placement.boundary?.role) continue;
            if (base.capabilities?.canEdit) placement.restrictions = await service.reviewRestrictions(context, form, response);
            placements.set(response.id, placement);
            names.set(response.id, form.title);
            origins.set(response.id, base.capabilities?.canRead ? base.name ?? form.baseFileId : form.title);
          }
        }
        return { names, origins, placements };
      },
      async resolve(workspace, ids, authContext) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          const resp = await repository.getResponse(workspace, id);
          if (!resp) continue;
          const form = await repository.getForm(workspace, resp.formId);
          if (!form) continue;
          const baseEntry = await documents.entry(workspace, form.baseFileId);
          const baseCaps = authContext.actor.kind === "system"
            ? undefined
            : await authorization.check(authContext, { workspace, type: "drive.file", id: form.baseFileId }, "read")
              .then((reach) => reach.capabilities, () => undefined);
          placed.set(id, responsePlacement(form, resp, authContext.actor, baseEntry?.accessOwner, baseCaps));
        }
        return placed;
      },
    });

    const keyBuffer = () => secretKey(context.config.secretKey, join(context.config.data, "secret.key"));
    const formsSigningKey = () => createHmac("sha256", keyBuffer()).update("open-workspace.forms.signing.v1").digest();
    const formsSealer = sealer(keyBuffer);

    const service = createFormsService({
      repository,
      documents,
      officeForms,
      configuration,
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      orgRoles: () => services.find(ORGANIZATION_ROLES),
      fileLabels: services.find(FILE_LABELS),
      notifications,
      models,
      malwareScanner: services.find(MALWARE_SCANNER),
      retention: () => services.find(RETENTION_PORT),
      aiDisclosure: () => services.find(AI_DISCLOSURE_PORT),
      sealer: formsSealer,
      signingKey: formsSigningKey,
      now: context.now,
    });

    authorization?.registerPublications?.(async workspace => {
      if (!await context.isOn(workspace)) return [];
      return (await service.publicForms(workspace)).map(form => ({
        type: FORM_RESOURCE_TYPE, id: form.id, name: form.name, action: form.closed ? "view_closed_form" : "respond", related: { type: "drive.file", id: form.fileId },
      }));
    });
    services.provide(FORM_COVER_PAGES, service.coverPages);
    services.provide(FORMS_RETENTION_SWEEP, (workspaceId, atMs) => service.sweepRetention(workspaceId, atMs));
    services.find(RESOURCE_LINKS)?.register(formsResourceLinkResolver({
      repository,
      documents,
      service,
      memberships: services.find(MEMBERSHIPS),
    }));

    const RETENTION_SWEEP_MS = 60 * 60 * 1000;
    let retentionSweeper: NodeJS.Timeout | undefined;
    if (context.config.worker !== "off" && repository.listWorkspacesWithForms) {
      retentionSweeper = setInterval(() => {
        void repository
          .listWorkspacesWithForms!()
          .then(async (workspaces) => {
            for (const workspaceId of workspaces) {
              await service.sweepRetention(workspaceId).catch(() => undefined);
            }
          })
          .catch(() => undefined);
      }, RETENTION_SWEEP_MS);
      retentionSweeper.unref();
    }

    registerFormsRoutes({
      app: context.app,
      allow: context.allow,
      trustedProxies: context.config.trustedProxies ?? [],
      service,
    });

    return {
      status: () => ({ ready: true }),
      capabilities: formCapabilities(service, models),
      async close() {
        if (retentionSweeper) {
          clearInterval(retentionSweeper);
          retentionSweeper = undefined;
        }
      },
    };
  },
};
