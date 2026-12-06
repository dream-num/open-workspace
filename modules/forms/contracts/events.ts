import type { EventDefinition } from "@open-workspace/core/event";
import { FORM_RESOURCE_TYPE, FORM_RESPONSE_RESOURCE_TYPE } from "./types.ts";

/*
 * All 9 declared Forms events (BP56 C.5), published through the outbox in the change's transaction.
 * Events refer to what changed by ID and never leak respondent answers or anonymous identities.
 */

const idProp = { type: "string", minLength: 1 } as const;

export const formEvents = {
  formCreated: {
    type: "forms.form.created",
    version: 1,
    resource: FORM_RESOURCE_TYPE,
    description: "A new form was created and bound 1:1 to a Drive smart table.",
    data: {
      type: "object",
      required: ["formId", "fileId", "baseFileId", "tableId"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        fileId: { ...idProp, description: "Drive catalog file identifier for the form." },
        baseFileId: { ...idProp, description: "Bound Univer Bases smart table file identifier." },
        tableId: { ...idProp, description: "Bound table identifier inside the smart table." },
        templateId: { type: "string", description: "Template identifier when created from the gallery." },
      },
    },
  },
  formChanged: {
    type: "forms.form.changed",
    version: 1,
    resource: FORM_RESOURCE_TYPE,
    description: "A form's questions, sections, theme, quiz rules, or settings were updated.",
    data: {
      type: "object",
      required: ["formId", "version"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        baseFileId: { type: "string", description: "Bound smart table file identifier." },
        version: { type: "integer", description: "New optimistic concurrency version of the form." },
        linkedSheetFileId: { type: "string", description: "Linked Drive spreadsheet file id when linked." },
      },
    },
  },
  formPublished: {
    type: "forms.form.published",
    version: 1,
    resource: FORM_RESOURCE_TYPE,
    description: "A form was published and opened to its configured respondent audience.",
    data: {
      type: "object",
      required: ["formId", "audienceKind"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        audienceKind: { type: "string", description: "Configured respondent audience kind (organization, users, groups, org_roles, departments, public)." },
        requiresSignIn: { type: "boolean", description: "Whether mandatory sign-in rules apply to respondents." },
      },
    },
  },
  formUnpublished: {
    type: "forms.form.unpublished",
    version: 1,
    resource: FORM_RESOURCE_TYPE,
    description: "A published form was unpublished or closed to further responses.",
    data: {
      type: "object",
      required: ["formId", "status"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        status: { type: "string", description: "Resulting form status (draft or closed)." },
        lockedRecords: { type: "integer", description: "Number of submitted smart table records locked read-only." },
      },
    },
  },
  formDeleted: {
    type: "forms.form.deleted",
    version: 1,
    resource: FORM_RESOURCE_TYPE,
    description: "A form definition was deleted by an editor of its bound smart table.",
    data: {
      type: "object",
      required: ["formId"],
      properties: {
        formId: { ...idProp, description: "Deleted form identifier." },
        baseFileId: { type: "string", description: "Previously bound smart table file identifier." },
      },
    },
  },
  responseSubmitted: {
    type: "forms.response.submitted",
    version: 1,
    resource: FORM_RESPONSE_RESOURCE_TYPE,
    description: "A validated response was submitted to a published form and written to its bound smart table.",
    data: {
      type: "object",
      required: ["formId", "responseId", "baseFileId", "baseRecordId"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        responseId: { ...idProp, description: "Submitted response identifier." },
        baseFileId: { ...idProp, description: "Bound smart table file identifier." },
        baseRecordId: { ...idProp, description: "Record identifier written into the bound smart table." },
        anonymous: { type: "boolean", description: "True when submitted under anonymous internal or public mode." },
        gradeStatus: { type: "string", description: "Initial quiz grading status (none, pending_review, auto_graded, released)." },
      },
    },
  },
  responseChanged: {
    type: "forms.response.changed",
    version: 1,
    resource: FORM_RESPONSE_RESOURCE_TYPE,
    description: "An editable form response was updated by its signed-in respondent and synced to the bound smart table.",
    data: {
      type: "object",
      required: ["formId", "responseId", "baseRecordId", "version"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        responseId: { ...idProp, description: "Updated response identifier." },
        baseRecordId: { ...idProp, description: "Updated smart table record identifier." },
        version: { type: "integer", description: "New response version." },
      },
    },
  },
  responseDeleted: {
    type: "forms.response.deleted",
    version: 1,
    resource: FORM_RESPONSE_RESOURCE_TYPE,
    description: "A form response was deleted by a form editor and removed from its bound smart table.",
    data: {
      type: "object",
      required: ["formId", "responseId", "baseRecordId"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        responseId: { ...idProp, description: "Deleted response identifier." },
        baseRecordId: { ...idProp, description: "Removed smart table record identifier." },
      },
    },
  },
  quizGraded: {
    type: "forms.quiz.graded",
    version: 1,
    resource: FORM_RESPONSE_RESOURCE_TYPE,
    description: "A quiz response was manually graded or had its grades released, locking its bound smart table record read-only.",
    data: {
      type: "object",
      required: ["formId", "responseId", "gradeStatus"],
      properties: {
        formId: { ...idProp, description: "Form identifier." },
        responseId: { ...idProp, description: "Graded response identifier." },
        gradeStatus: { type: "string", description: "Resulting grade status (graded or released)." },
        scoreEarned: { type: "number", description: "Total points earned on the quiz response." },
        scorePossible: { type: "number", description: "Total points possible on the quiz response." },
        released: { type: "boolean", description: "True when grades were released to the respondent." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

export const allFormEvents: readonly EventDefinition[] = Object.values(formEvents);
