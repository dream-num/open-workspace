import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { administers } from "@open-workspace/core/organization";
import {
  FORM_POLICY_RESOURCE_TYPE,
  FORM_RESOURCE_TYPE,
  FORM_RESPONSE_RESOURCE_TYPE,
  formAudienceKinds,
  formQuestionTypes,
  formStatuses,
  identityCollectionModes,
} from "@open-workspace/forms-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import { FORMS_DRAFT_USE, FORMS_SUGGEST_USE, FORMS_SUMMARIZE_USE } from "./ai.ts";
import type { FormsService } from "./service.ts";

/*
 * Forms capabilities (BP56 C.4), served over HTTP, MCP, CLI, and Flows from one implementation.
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const base = { version: 1, module: "forms", execution: "inline", openWorld: false, channels: [...allChannels] } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const write = { ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;
const del = { ...base, kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] } } as const;

const branchTargetSchema: JsonSchema = {
  type: "object",
  properties: {
    kind: { enum: ["continue", "submit", "goto"], description: "Branch target kind." },
    sectionId: { type: "string", description: "Target section id when kind is goto." },
  },
};

const copyProperties = {
  titleFormat: { type: "array", items: { type: "object" }, description: "Lines of runs with exclusive UTF-16 end offsets, bold, italic, underline and HTTP(S) link." },
  descriptionFormat: { type: "array", items: { type: "object" }, description: "Like titleFormat, with optional ol or ul list per line." },
  attachments: { type: "array", items: { type: "object" }, description: "Drive links with id and name. Sharing stays unchanged." },
} as const;

const sectionSchema: JsonSchema = {
  type: "object",
  required: ["id", "title", "order", "nextAction"],
  properties: {
    ...copyProperties,
    id: { type: "string", description: "Unique section id." },
    title: { type: "string", description: "Section heading shown at the top of the page." },
    description: { type: "string", description: "Optional section description." },
    order: { type: "integer", description: "Display order starting at 0." },
    nextAction: branchTargetSchema,
    layoutBlocks: { type: "array", items: { type: "object" }, description: "Layout-only title, description, image, or video blocks." },
  },
};

const questionSchema: JsonSchema = {
  type: "object",
  required: ["id", "sectionId", "order", "type", "title", "required"],
  properties: {
    ...copyProperties,
    image: { type: "object", description: "Question illustration with alt and either an HTTP(S) url or raster data URL in data. Choice options accept the same image." },
    id: { type: "string", description: "Stable question id." },
    sectionId: { type: "string", description: "Section id containing this question." },
    order: { type: "integer", description: "Display order within the section." },
    type: { type: "string", enum: [...formQuestionTypes], description: "One of the 19 supported Google Forms and Open Workspace question types." },
    title: { type: "string", description: "Question prompt text." },
    description: { type: "string", description: "Optional helper description." },
    required: { type: "boolean", description: "Whether respondents must answer this question when its section is reachable." },
    baseFieldId: { type: "string", description: "Bound Univer Bases smart table field id." },
    linkedField: { type: "boolean", description: "Use an existing baseFieldId from forms.form.fields without changing the column's name, type or options." },
    options: { type: "array", items: { type: "object" }, description: "Choice options for multiple_choice, checkboxes, and dropdown questions." },
    allowOther: { type: "boolean", description: "Allow custom 'Other' text entry on choice questions." },
    shuffleOptions: { type: "boolean", description: "Shuffle choice option display order for respondents." },
    scaleMin: { type: "integer", description: "Linear scale lower bound." },
    scaleMax: { type: "integer", description: "Linear scale upper bound." },
    scaleMinLabel: { type: "string", description: "Label for linear scale minimum." },
    scaleMaxLabel: { type: "string", description: "Label for linear scale maximum." },
    ratingMax: { type: "integer", description: "Maximum rating stars (default 5)." },
    ratingIcon: { enum: ["star", "heart", "thumb"], description: "Rating icon glyph." },
    gridRows: { type: "array", items: { type: "object" }, description: "Rows for multiple_choice_grid or checkbox_grid." },
    gridColumns: { type: "array", items: { type: "object" }, description: "Columns for multiple_choice_grid or checkbox_grid." },
    includeTime: { type: "boolean", description: "Include time component on date questions." },
    includeYear: { type: "boolean", description: "Include year component on date questions." },
    currencyCode: { type: "string", description: "3-letter ISO currency code for currency questions." },
    lineItemColumns: { type: "array", items: { type: "object" }, description: "Columns of a line_items table question." },
    lineItemQuantityColumn: { type: "string", description: "Column id used as quantity when computing row amount." },
    lineItemUnitPriceColumn: { type: "string", description: "Column id used as unit price when computing row amount." },
    lineItemAmountColumn: { type: "string", description: "Column id receiving server-recomputed row amount." },
    lineItemCurrency: { type: "string", description: "Currency code for line_items total." },
    validation: { type: "object", description: "Validation rules (min, max, minLength, maxLength, safe regex pattern, format, minSelected, maxSelected, file restrictions)." },
    quiz: { type: "object", description: "Quiz points, correctAnswers, feedback, and manualGrading flag." },
  },
};

const audienceSchema: JsonSchema = {
  type: "object",
  required: ["kind"],
  properties: {
    kind: { enum: [...formAudienceKinds], description: "Audience scope: organization, users, groups, org_roles, departments, or public." },
    userIds: { type: "array", items: { type: "string" }, description: "Specific member user ids when kind is users." },
    groupIds: { type: "array", items: { type: "string" }, description: "Group ids when kind is groups." },
    orgRoleIds: { type: "array", items: { type: "string" }, description: "Functional organization role ids when kind is org_roles." },
    departments: {
      type: "array",
      description: "Department targets when kind is departments.",
      items: {
        type: "object",
        required: ["departmentId", "includeDescendants"],
        properties: {
          departmentId: { type: "string" },
          includeDescendants: { type: "boolean" },
        },
      },
    },
  },
};

const publishingSchema = {
  type: "object",
  properties: {
    audience: audienceSchema,
    collectIdentity: { enum: [...identityCollectionModes], description: "verified, respondent_input, or do_not_collect." },
    anonymousInternal: { type: "boolean", description: "Signed-in members answer anonymously with HMAC-SHA256 one-response dedup." },
    limitOneResponse: { type: "boolean", description: "Restrict to one response per person (requires sign-in)." },
    allowEditAfterSubmit: { type: "boolean", description: "Let signed-in respondents edit their own response before close/grade lock." },
    acceptingResponses: { type: "boolean", description: "Toggle whether new responses are accepted." },
    shuffleQuestions: { type: "boolean", description: "Shuffle question order per respondent." },
    closingAt: { type: ["integer", "null"], description: "Epoch ms when the form automatically closes and locks records." },
    maxResponses: { type: ["integer", "null"], description: "Maximum response cap before closing." },
    notifyOwners: { type: "boolean", description: "Send workspace notifications to form owner on new submissions." },
    prefillableQuestionIds: { type: "array", items: { type: "string" }, description: "Explicit allowlist of visible question ids allowed in prefilled links." },
  },
};

const formOutputSchema: JsonSchema = {
  type: "object",
  required: ["id", "fileId", "baseFileId", "tableId", "status", "title", "sections", "questions", "version"],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    fileId: { type: "string" },
    baseFileId: { type: "string" },
    tableId: { type: "string" },
    tableName: { type: "string" },
    linkedSheetFileId: { type: ["string", "null"] },
    uploadFolderId: { type: ["string", "null"] },
    publicToken: { type: ["string", "null"] },
    status: { enum: [...formStatuses] },
    title: { type: "string" },
    description: { type: "string" },
    theme: { type: "object" },
    sections: { type: "array", items: sectionSchema },
    questions: { type: "array", items: questionSchema },
    quizConfig: { type: "object" },
    publishing: {
      ...publishingSchema,
      properties: {
        ...publishingSchema.properties,
        mappedFieldsOnly: { type: "boolean", description: "Set by the server once fields are selected. Answers never fill an unmapped primary column." },
      },
    },
    postSubmit: { type: "object" },
    templateId: { type: ["string", "null"] },
    version: { type: "integer" },
    createdBy: { type: "string" },
    createdAt: { type: "integer" },
    updatedAt: { type: "integer" },
    publishedAt: { type: ["integer", "null"] },
    closedAt: { type: ["integer", "null"] },
  },
};

const responseOutputSchema: JsonSchema = {
  type: "object",
  required: ["id", "formId", "baseRecordId", "answers", "gradeStatus", "recordLocked", "version", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    formId: { type: "string" },
    baseRecordId: { type: "string" },
    respondentUserId: { type: ["string", "null"] },
    respondentName: { type: ["string", "null"] },
    respondentEmail: { type: ["string", "null"] },
    respondentInputEmail: { type: ["string", "null"] },
    answers: { type: "object" },
    scoreEarned: { type: ["number", "null"] },
    scorePossible: { type: ["number", "null"] },
    gradeStatus: { type: "string" },
    gradeReleasedAt: { type: ["integer", "null"] },
    manualGrades: { type: "object" },
    questionGrades: { type: "array", items: { type: "object" } },
    recordLocked: { type: "boolean" },
    version: { type: "integer" },
    createdAt: { type: "integer" },
    updatedAt: { type: "integer" },
  },
};

export function formCapabilities(service: FormsService, models?: ModelService): Capability[] {
  const cap = <Input,>(
    definition: CapabilityDefinition,
    run: Capability<Input>["run"],
    availability?: Capability<Input>["availability"],
  ): Capability => ({
    definition,
    run,
    ...(availability ? { availability } : {}),
  } as Capability);

  const memberOrAdminServiceAvail: Capability["availability"] = (context) => {
    if (context.role === "guest") {
      return { state: "not_enabled", reason: "Form authoring and governance controls are only available to organization members." };
    }
    if (context.actor.kind === "service" && !administers(context.role)) {
      return { state: "not_enabled", reason: "Non-administrative service accounts cannot access form authoring or governance controls." };
    }
    return { state: "ready" };
  };

  const modelAvail = (use: string): Capability["availability"] => (context) => {
    const memberCheck = memberOrAdminServiceAvail(context);
    if ("state" in memberCheck && memberCheck.state !== "ready") return memberCheck;
    return models
      ? models.available(use, context)
      : { state: "unavailable", reason: "No AI models service is available in this workspace." };
  };

  return [
    cap({
      ...query,
      id: "forms.form.fields",
      acts: [{ act: "read", resource: "drive.file", target: "baseFileId" }],
      description: "Lists the tables and one table's fields and choice labels for a form author. Requires edit access to the smart table. Returns no records. Pass a field's id as baseFieldId with linkedField true in forms.form.create or forms.form.update.",
      input: {
        type: "object", required: ["baseFileId"], additionalProperties: false,
        properties: {
          baseFileId: { type: "string", minLength: 1, description: "Editable Drive smart table file id." },
          tableId: { type: "string", minLength: 1, description: "Table id. Defaults to the first table." },
        },
      },
      output: {
        type: "object", required: ["name", "tables", "tableId", "tableName", "fields"],
        properties: {
          name: { type: "string" }, tableId: { type: "string" }, tableName: { type: "string" },
          tables: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } },
          fields: { type: "array", items: { type: "object", properties: {
            id: { type: "string" }, name: { type: "string" }, type: { type: "string" }, primary: { type: "boolean" },
            options: { type: "array", items: { type: "string" } },
          } } },
        },
      },
    }, (input: { baseFileId: string; tableId?: string }, context) => service.formFields(context, input), memberOrAdminServiceAvail),

    cap({
      ...write,
      id: "forms.form.create",
      acts: [{ act: "create", resource: FORM_RESOURCE_TYPE }],
      description: "Creates a new form bound 1:1 to a Univer Bases smart table (either creating a new smart table beside the form in Drive or attaching to an existing baseFileId the caller may edit), optionally seeded from a starter templateId, and maps all questions 1:1 to smart table fields.",
      input: {
        type: "object",
        required: ["title"],
        additionalProperties: false,
        properties: {
          title: { type: "string", minLength: 1, maxLength: 160, description: "Title of the new form." },
          description: { type: "string", description: "Optional form description shown to respondents." },
          folder: { type: ["string", "null"], description: "Optional Drive folder id where the form and bound smart table are created." },
          baseFileId: { type: "string", description: "Optional existing Drive smart table (base) file id to attach this form to." },
          tableId: { type: "string", description: "Optional table id or name inside baseFileId." },
          templateId: { type: "string", description: "Optional starter template id from forms.templates.list." },
          fromAiDraft: { type: "boolean", description: "Record AI disclosure when creating a form from an accepted forms.ai.draft preview." },
          theme: { type: "object", description: "Theme colors, headerArtwork (a template ID or null to clear), headerImageData (static WebP, JPEG or PNG data URL up to 512 KiB, null to clear), headerPosition (x and y as integer percentages from 0 to 100 for a static copy, null to center), headerImageUrl (takes precedence), fontStyle, header (titleFormat, descriptionFormat, attachments) and typography (header, question and body font and size)." },
          sections: { type: "array", items: sectionSchema, description: "Optional initial sections and branching rules." },
          questions: { type: "array", items: questionSchema, description: "Optional initial questions across any of the 19 supported types." },
          quizConfig: { type: "object", description: "Optional quiz mode configuration (enabled, releaseMode, showMissedQuestions, showCorrectAnswers, showPointValues)." },
          publishing: publishingSchema,
          postSubmit: { type: "object", description: "Optional post-submit confirmationMessage, sendCopyToRespondent, and showSubmitAnother." },
        },
      },
      output: formOutputSchema,
    }, (input, context) => service.createForm(context, input as Parameters<FormsService["createForm"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...query,
      id: "forms.form.get",
      acts: [{ act: "read", resource: FORM_RESOURCE_TYPE, target: "id" }],
      description: "Reads a form by its form id or Drive file id. Editors and smart-table readers receive the full definition including bound smart table metadata; published respondents receive a sanitized respondent view without quiz answer keys or smart-table read permissions.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Form id or Drive file id from forms.form.list or drive.file.list." },
        },
      },
      output: {
        type: "object",
        required: ["mode", "canEdit", "canReadResponses", "requiresSignIn", "signInReasons"],
        properties: {
          mode: { enum: ["editor", "reader", "respondent"] },
          canEdit: { type: "boolean" },
          canReadResponses: { type: "boolean" },
          requiresSignIn: { type: "boolean" },
          signInReasons: { type: "array", items: { type: "string" } },
          form: formOutputSchema,
          respondentForm: { type: "object" },
        },
      },
    }, ({ id }, context) => service.getForm(context, (id as string))),

    cap({
      ...query,
      id: "forms.form.list",
      acts: [{ act: "read", resource: FORM_RESOURCE_TYPE }],
      description: "Lists all forms in the caller's organization that the caller can edit, read responses for (via bound smart table permissions), or respond to as a published audience member, along with status, role, and response counts for readers.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { enum: [...formStatuses], description: "Optional status filter (draft, published, closed)." },
        },
      },
      output: {
        type: "object",
        required: ["forms"],
        properties: {
          forms: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "fileId", "title", "status", "role", "quizEnabled", "updatedAt", "createdAt"],
              properties: {
                id: { type: "string" },
                fileId: { type: "string" },
                baseFileId: { type: "string" },
                tableId: { type: "string", description: "Bound table id, visible to readers and editors of the smart table." },
                linkedSheetFileId: { type: ["string", "null"] },
                title: { type: "string" },
                description: { type: "string" },
                status: { enum: [...formStatuses] },
                role: { enum: ["editor", "reader", "respondent"] },
                responseCount: { type: "integer" },
                quizEnabled: { type: "boolean" },
                themeAccentColor: { type: "string" },
                publicToken: { type: ["string", "null"] },
                updatedAt: { type: "integer" },
                createdAt: { type: "integer" },
              },
            },
          },
        },
      },
    }, async (input, context) => ({ forms: await service.listForms(context, input as { status?: string }) })),

    cap({
      ...write,
      id: "forms.form.update",
      acts: [{ act: "edit", resource: FORM_RESOURCE_TYPE, target: "id" }],
      description: "Updates a form's title, description, theme, sections, conditional branching, questions (syncing 1:1 with the bound smart table fields), quiz answer keys, publishing settings, or post-submit actions. Requires edit permission on the bound smart table.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Form id to update." },
          expectedVersion: { type: "integer", minimum: 1, description: "Optional optimistic concurrency version from forms.form.get." },
          title: { type: "string", minLength: 1, maxLength: 160, description: "Updated form title." },
          description: { type: "string", description: "Updated form description." },
          theme: { type: "object", description: "Partial theme settings including headerArtwork (a template ID or null to clear), headerImageData (static WebP, JPEG or PNG data URL up to 512 KiB, null to clear), headerPosition (x and y as integer percentages from 0 to 100 for a static copy, null to center), headerImageUrl (takes precedence, empty string to clear), header (titleFormat, descriptionFormat, attachments) and typography (header, question and body font and size)." },
          sections: { type: "array", items: sectionSchema, description: "Updated ordered sections and branching rules." },
          questions: { type: "array", items: questionSchema, description: "Updated questions mapped 1:1 to smart table fields." },
          quizConfig: { type: "object", description: "Updated quiz configuration." },
          publishing: publishingSchema,
          postSubmit: { type: "object", description: "Updated post-submit confirmation settings." },
        },
      },
      output: formOutputSchema,
    }, (input, context) => service.updateForm(context, input as Parameters<FormsService["updateForm"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...del,
      id: "forms.form.delete",
      acts: [{ act: "delete", resource: FORM_RESOURCE_TYPE, target: "id" }],
      description: "Deletes a form definition and its response index while leaving the Drive catalog history audited. Requires edit permission on the bound smart table. Publishes forms.form.deleted.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Form id to delete." },
        },
      },
      output: {
        type: "object",
        required: ["deleted", "id"],
        properties: { deleted: { type: "boolean" }, id: { type: "string" } },
      },
    }, ({ id }, context) => service.deleteForm(context, id as string), memberOrAdminServiceAvail),

    cap({
      ...write,
      id: "forms.form.publish",
      acts: [{ act: "publish", resource: FORM_RESOURCE_TYPE, target: "id" }],
      description: "Publishes a form to its chosen respondent audience (organization, users, groups, functional organization roles, departments with optional descendants, or public link where organization policy and BP30 sensitivity labels allow). Publishes forms.form.published.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Form id to publish." },
          audience: audienceSchema,
          publishing: publishingSchema,
        },
      },
      output: {
        type: "object",
        required: ["form", "requiresSignIn", "signInReasons"],
        properties: {
          form: formOutputSchema,
          publicUrl: { type: "string" },
          requiresSignIn: { type: "boolean" },
          signInReasons: { type: "array", items: { type: "string" } },
        },
      },
    }, (input, context) => service.publishForm(context, input as Parameters<FormsService["publishForm"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...write,
      id: "forms.form.unpublish",
      acts: [{ act: "unpublish", resource: FORM_RESOURCE_TYPE, target: "id" }],
      description: "Closes or returns a published form to draft so no further responses are accepted, optionally locking all submitted smart table records read-only via Univer Bases record permissions. Requires edit permission on the bound smart table. Publishes forms.form.unpublished.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Form id to unpublish or close." },
          status: { enum: ["closed", "draft"], description: "Target status (defaults to closed)." },
          lockRecords: { type: "boolean", description: "Lock submitted smart table records read-only when closing (defaults to true)." },
        },
      },
      output: {
        type: "object",
        required: ["form", "lockedRecords"],
        properties: {
          form: formOutputSchema,
          lockedRecords: { type: "integer" },
        },
      },
    }, (input, context) => service.unpublishForm(context, input as Parameters<FormsService["unpublishForm"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...write,
      id: "forms.sheet.link",
      acts: [{ act: "edit", resource: FORM_RESOURCE_TYPE, target: "id" }],
      description: "Links a form to a Drive spreadsheet (creating a new spreadsheet beside the form or linking an existing editable sheetFileId) and immediately synchronizes all existing and future responses into its rows. Requires edit permission on the bound smart table.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Form id to link to a spreadsheet." },
          sheetFileId: { type: "string", description: "Optional existing Drive spreadsheet file id; omit to create a new sheet beside the form." },
          name: { type: "string", description: "Optional title when creating a new linked spreadsheet." },
        },
      },
      output: {
        type: "object",
        required: ["form", "sheetFileId", "syncedCount"],
        properties: {
          form: formOutputSchema,
          sheetFileId: { type: "string" },
          syncedCount: { type: "integer" },
        },
      },
    }, (input, context) => service.linkSheet(context, input as Parameters<FormsService["linkSheet"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...query,
      id: "forms.templates.list",
      acts: [{ act: "read", resource: FORM_RESOURCE_TYPE }],
      description: "Lists localized form templates for events, orders, education, feedback, operations and HR. Pass an id as templateId to forms.form.create, or use it as theme.headerArtwork for the illustration alone.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["templates"],
        properties: { templates: { type: "array", items: { type: "object" } } },
      },
    }, (_input, context) => ({ templates: service.listTemplates(context) }), memberOrAdminServiceAvail),

    cap({
      ...write,
      id: "forms.ai.draft",
      acts: [{ act: "create", resource: FORM_RESOURCE_TYPE }],
      description: "Uses the workspace's configured forms.draft AI model use to draft a complete form (title, description, sections, typed questions, options, and optional quiz answer keys) from a natural-language description, optionally creating and binding the form in Drive immediately.",
      input: {
        type: "object",
        required: ["prompt"],
        additionalProperties: false,
        properties: {
          prompt: { type: "string", minLength: 3, maxLength: 4000, description: "Description of the form or quiz to draft." },
          quiz: { type: "boolean", description: "When true, draft a graded quiz with points and answer keys." },
          language: { type: "string", description: "Optional target language tag such as en-US or zh-CN." },
          create: { type: "boolean", description: "When true, immediately create the drafted form and its bound smart table in Drive." },
          folder: { type: ["string", "null"], description: "Optional Drive folder id when create is true." },
        },
      },
      output: {
        type: "object",
        required: ["draft"],
        properties: {
          draft: { type: "object" },
          form: formOutputSchema,
        },
      },
    }, (input, context) => service.aiDraft(context, input as Parameters<FormsService["aiDraft"]>[1]), modelAvail(FORMS_DRAFT_USE)),

    cap({
      ...query,
      id: "forms.ai.suggest",
      acts: [{ act: "read", resource: FORM_RESOURCE_TYPE, target: "formId" }],
      description: "Uses the workspace's configured forms.suggest AI model use to suggest new questions, or answer options for a single choice question when questionId is supplied. Requires edit access and never modifies the form.",
      input: {
        type: "object",
        required: ["formId"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Form id to suggest questions or options for." },
          questionId: { type: "string", minLength: 1, description: "Optional multiple choice, checkboxes or dropdown question id. Returns new option labels and an empty questions list." },
          goal: { type: "string", maxLength: 1000, description: "Optional goal or audience focus for the suggested questions." },
        },
      },
      output: {
        type: "object",
        required: ["formId", "questions"],
        properties: {
          formId: { type: "string" },
          options: { type: "array", items: { type: "string" }, description: "Suggested option labels when questionId is provided." },
          questions: { type: "array", items: questionSchema },
        },
      },
    }, (input, context) => service.aiSuggest(context, input as Parameters<FormsService["aiSuggest"]>[1]), modelAvail(FORMS_SUGGEST_USE)),

    cap({
      ...query,
      id: "forms.ai.summarize",
      acts: [{ act: "read", resource: FORM_RESOURCE_TYPE, target: "formId" }],
      description: "Uses the workspace's configured forms.summarize AI model use to summarize responses and group open-ended short-answer and paragraph responses into themes with counts and examples. Requires read permission on the form's bound smart table.",
      input: {
        type: "object",
        required: ["formId"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Form id whose responses to summarize." },
        },
      },
      output: {
        type: "object",
        required: ["formId", "totalResponses", "overview", "themes", "openQuestionsAnalyzed"],
        properties: {
          formId: { type: "string" },
          totalResponses: { type: "integer" },
          overview: { type: "string" },
          themes: { type: "array", items: { type: "object" } },
          openQuestionsAnalyzed: { type: "integer" },
        },
      },
    }, (input, context) => service.aiSummarize(context, input as Parameters<FormsService["aiSummarize"]>[1]), modelAvail(FORMS_SUMMARIZE_USE)),

    cap({
      ...write,
      id: "forms.response.submit",
      acts: [
        { act: "respond", resource: FORM_RESOURCE_TYPE, target: "formId" },
        { act: "create", resource: FORM_RESPONSE_RESOURCE_TYPE },
      ],
      description: "Submits a response to a published form after validating audience eligibility, conditional section branching path, all reachable question rules, server-recomputed line item totals, and anonymous HMAC one-response deduplication, writing one record into the bound smart table without granting table read access.",
      input: {
        type: "object",
        required: ["formId", "answers"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Published form id to submit answers to." },
          answers: { type: "object", description: "Map from visible reachable question id to answer value." },
          respondentInputEmail: { type: "string", description: "Optional typed email when collectIdentity is respondent_input." },
        },
      },
      output: {
        type: "object",
        required: ["response", "confirmationMessage", "showSubmitAnother", "allowEditAfterSubmit"],
        properties: {
          response: responseOutputSchema,
          confirmationMessage: { type: "string" },
          showSubmitAnother: { type: "boolean" },
          allowEditAfterSubmit: { type: "boolean" },
        },
      },
    }, (input, context) => service.submitResponse(context, input as Parameters<FormsService["submitResponse"]>[1])),

    cap({
      ...query,
      id: "forms.response.list",
      acts: [{ act: "read", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "formId" }],
      description: "Lists responses submitted to a form, strictly gated by read permission on the form's bound smart table. Anonymous internal and public responses never reveal respondent identities to readers.",
      input: {
        type: "object",
        required: ["formId"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Form id whose responses to list." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Page size (default 100)." },
          offset: { type: "integer", minimum: 0, description: "Pagination offset (default 0)." },
        },
      },
      output: {
        type: "object",
        required: ["responses", "total"],
        properties: {
          responses: { type: "array", items: responseOutputSchema },
          total: { type: "integer" },
        },
      },
    }, (input, context) => service.listResponses(context, input as Parameters<FormsService["listResponses"]>[1])),

    cap({
      ...query,
      id: "forms.response.get",
      acts: [{ act: "read", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "id" }],
      description: "Reads one form response by response id. Allowed for callers with read permission on the bound smart table, or for the signed-in respondent reading their own non-anonymous response (with unreleased quiz scores withheld until grade release).",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Response id from forms.response.list or forms.response.mine." },
        },
      },
      output: responseOutputSchema,
    }, ({ id }, context) => service.getResponse(context, id as string)),

    cap({
      ...query,
      id: "forms.response.mine",
      acts: [{ act: "read", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "formId" }],
      description: "Lists the signed-in caller's own non-anonymous responses for a form, showing quiz grades and feedback only once released. Never returns other people's responses or anonymous submissions.",
      input: {
        type: "object",
        required: ["formId"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Form id to inspect the caller's own responses for." },
        },
      },
      output: {
        type: "object",
        required: ["responses"],
        properties: { responses: { type: "array", items: responseOutputSchema } },
      },
    }, async ({ formId }, context) => ({ responses: await service.myResponses(context, formId as string) })),

    cap({
      ...write,
      id: "forms.response.update",
      acts: [{ act: "edit", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "id" }],
      description: "Updates a signed-in respondent's own non-anonymous response when allowEditAfterSubmit is enabled, the form is still open, and the record has not been locked by quiz grading or closing date. Updates the bound smart table record and linked sheet.",
      input: {
        type: "object",
        required: ["id", "answers"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Response id to update." },
          answers: { type: "object", description: "Updated map of reachable question ids to validated answer values." },
          respondentInputEmail: { type: "string", description: "Optional updated typed email." },
        },
      },
      output: responseOutputSchema,
    }, ({ id, answers, respondentInputEmail }, context) =>
      service.updateOwnResponse(context, { responseId: id as string, answers: answers as Record<string, never>, respondentInputEmail: respondentInputEmail as string | undefined })),

    cap({
      ...del,
      id: "forms.response.delete",
      acts: [{ act: "delete", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "id" }],
      description: "Deletes a form response and removes its corresponding record from the bound smart table (and resyncs any linked spreadsheet). Requires edit permission on the bound smart table. Publishes forms.response.deleted.",
      input: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, description: "Response id to delete." },
        },
      },
      output: {
        type: "object",
        required: ["deleted", "id"],
        properties: { deleted: { type: "boolean" }, id: { type: "string" } },
      },
    }, ({ id }, context) => service.deleteResponse(context, id as string)),

    cap({
      ...query,
      id: "forms.response.summary",
      acts: [{ act: "read", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "formId" }],
      description: "Computes chart-ready summary analytics across all responses of a form, including choice distributions, numeric averages and ranges, grid tallies, and quiz score statistics. Strictly gated by read permission on the bound smart table.",
      input: {
        type: "object",
        required: ["formId"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Form id to compute response summary analytics for." },
        },
      },
      output: {
        type: "object",
        required: ["formId", "totalResponses", "acceptingResponses", "questions"],
        properties: {
          formId: { type: "string" },
          totalResponses: { type: "integer" },
          acceptingResponses: { type: "boolean" },
          quizSummary: { type: "object" },
          questions: { type: "array", items: { type: "object" } },
        },
      },
    }, ({ formId }, context) => service.getSummary(context, formId as string)),

    cap({
      ...write,
      id: "forms.quiz.grade",
      acts: [{ act: "edit", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "responseId" }],
      description: "Manually grades open-ended or paragraph questions on a quiz response, recomputes the total earned score, locks the response record read-only via Univer Bases record permissions, optionally releases the grade immediately, and publishes forms.quiz.graded.",
      input: {
        type: "object",
        required: ["responseId", "grades"],
        additionalProperties: false,
        properties: {
          responseId: { type: "string", minLength: 1, description: "Quiz response id to grade." },
          grades: {
            type: "object",
            description: "Map from question id to { points, feedback? } within that question's configured point maximum.",
          },
          releaseNow: { type: "boolean", description: "When true, release the grade to the respondent immediately and send notification." },
        },
      },
      output: responseOutputSchema,
    }, (input, context) => service.gradeQuiz(context, input as Parameters<FormsService["gradeQuiz"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...write,
      id: "forms.quiz.release",
      acts: [{ act: "edit", resource: FORM_RESPONSE_RESOURCE_TYPE, target: "formId" }],
      description: "Releases quiz grades and feedback to respondents for selected responses or all unreleased responses of a quiz form, locks those records read-only in the bound smart table, notifies signed-in respondents, and publishes forms.quiz.graded.",
      input: {
        type: "object",
        required: ["formId"],
        additionalProperties: false,
        properties: {
          formId: { type: "string", minLength: 1, description: "Quiz form id whose grades to release." },
          responseIds: { type: "array", items: { type: "string" }, description: "Optional specific response ids to release; omit to release all unreleased responses." },
        },
      },
      output: {
        type: "object",
        required: ["releasedCount", "responseIds"],
        properties: {
          releasedCount: { type: "integer" },
          responseIds: { type: "array", items: { type: "string" } },
        },
      },
    }, (input, context) => service.releaseQuizGrades(context, input as Parameters<FormsService["releaseQuizGrades"]>[1]), memberOrAdminServiceAvail),

    cap({
      ...query,
      id: "forms.policy.get",
      acts: [{ act: "read", resource: FORM_POLICY_RESOURCE_TYPE }],
      description: "Reads the effective Forms governance policy for the caller's organization, department, and group configuration layers, including public publishing allowance, anonymous internal forms allowance, external upload rules, max upload bytes, retention days, and public rate limits.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["publicAllowed", "anonymousAllowed", "externalUploadsAllowed", "uploadMaxBytes", "retentionDefaultDays", "publicRateLimitPerIpPerMinute", "publicRateLimitPerFormPerMinute", "publicChallengeAfter"],
        properties: {
          publicAllowed: { type: "object" },
          anonymousAllowed: { type: "object" },
          externalUploadsAllowed: { type: "object" },
          uploadMaxBytes: { type: "object" },
          retentionDefaultDays: { type: "object" },
          publicRateLimitPerIpPerMinute: { type: "integer" },
          publicRateLimitPerFormPerMinute: { type: "integer" },
          publicChallengeAfter: { type: "integer" },
        },
      },
    }, (_input, context) => service.policyForCaller(context), memberOrAdminServiceAvail),
  ];
}
