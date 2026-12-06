import { createHmac } from "node:crypto";
import { join } from "node:path";
import { translateSettings } from "@open-workspace/core/configuration";
import {
  allFormEvents,
  FORM_POLICY_RESOURCE_TYPE,
  FORM_RESOURCE_TYPE,
  FORM_RESPONSE_RESOURCE_TYPE,
} from "@open-workspace/forms-contracts";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { sealer } from "@open-workspace/server-core/config/sealer";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MALWARE_SCANNER } from "@open-workspace/server-core/malware";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { OFFICE_FORMS_PORT } from "@open-workspace/server-core/office-tables";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { formsAiFeatures, formsModelUses } from "./ai.ts";
import { formCapabilities } from "./capabilities.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { FORMS_REPOSITORY } from "./repository.ts";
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

export const forms: ServerModule = {
  manifest: {
    id: "forms",
    version: "0.1.0",
    platform: PLATFORM_API,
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
    ],
    configuration: translateSettings(formsSettings, { "zh-CN": settingsZhCN }),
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
    authorization?.register({
      type: FORM_RESOURCE_TYPE,
      async resolve(workspace, ids) {
        const out = new Map<string, { owner: string; parents: string[] }>();
        for (const id of ids) {
          const form = await repository.getForm(workspace, id);
          if (!form) continue;
          const baseEntry = await documents.entry(workspace, form.baseFileId);
          out.set(id, { owner: baseEntry?.accessOwner ?? form.createdBy, parents: [form.baseFileId] });
        }
        return out;
      },
    });
    authorization?.register({
      type: FORM_RESPONSE_RESOURCE_TYPE,
      async resolve(workspace, ids) {
        const out = new Map<string, { owner: string; parents: string[] }>();
        for (const id of ids) {
          const resp = await repository.getResponse(workspace, id);
          if (!resp) continue;
          const form = await repository.getForm(workspace, resp.formId);
          if (!form) continue;
          const baseEntry = await documents.entry(workspace, form.baseFileId);
          out.set(id, { owner: baseEntry?.accessOwner ?? form.createdBy, parents: [form.baseFileId] });
        }
        return out;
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
      sealer: formsSealer,
      signingKey: formsSigningKey,
    });

    registerFormsRoutes({
      app: context.app,
      allow: context.allow,
      trustedProxies: context.config.trustedProxies ?? [],
      service,
    });

    return {
      status: () => ({ ready: true }),
      capabilities: formCapabilities(service, models),
    };
  },
};
