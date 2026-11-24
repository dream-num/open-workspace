import assert from "node:assert/strict";
import { test } from "node:test";
import { FILE_RESOURCE_TYPE, fileEntrySchema } from "./files.ts";
import { automaticTranslationChanged, MESSAGES_PER_REQUEST, translatedDocumentCreated, translationCapabilities, translationSettingKeys, translationUses } from "./translation.ts";

test("document translation returns a task for a new Drive file; message translation is private to its caller", () => {
  const { document, message } = translationCapabilities;
  assert.deepEqual(translationUses, { document: "translation.document", message: "translation.message" });
  assert.deepEqual(document.input.required, ["id", "to"]);
  assert.deepEqual(document.requires.scopes, ["read", "write"]);
  assert.equal(document.execution, "task");
  assert.deepEqual(document.output, fileEntrySchema);
  assert.equal(translatedDocumentCreated.resource, FILE_RESOURCE_TYPE);
  assert.deepEqual(Object.keys(translatedDocumentCreated.data.properties), ["id", "to"]);
  assert.equal(message.execution, "inline");
  assert.deepEqual(message.requires.scopes, ["read"]);
  // A5 adds `messages` beside `message`: one of the two is named, which the module checks.
  assert.deepEqual(message.input.required, ["conversation", "to"]);
  assert.deepEqual(Object.keys(message.input.properties), ["conversation", "message", "messages", "from", "to", "glossary"]);
  assert.equal(message.input.additionalProperties, false);
  const [single, many] = message.output.anyOf as unknown as [{ required: string[] }, { required: string[]; properties: { messages: { items: { properties: { state: { enum: string[] } } } } } }];
  assert.deepEqual(single.required, ["conversation", "message", "to", "text"]);
  assert.deepEqual(many.required, ["conversation", "to", "messages"]);
  assert.equal(many.properties.messages.items.properties.state.enum.join(), "translated,original,refused");
});

test("automatic translation is one setting a person changes for themselves, beside a read of what is offered (A5)", () => {
  const { status, automatic } = translationCapabilities;
  assert.deepEqual(translationSettingKeys, { automatic: "translation.automatic", automaticLock: "translation.automaticLock" });
  assert.deepEqual([status.kind, status.effect, status.idempotent], ["query", "none", true]);
  assert.deepEqual(status.output.required, ["message", "document", "automatic"]);
  assert.deepEqual([automatic.kind, automatic.effect, automatic.requires.scopes], ["command", "write", ["write"]]);
  assert.deepEqual(automatic.input.required, ["value", "expectedVersion"]);
  assert.equal(automaticTranslationChanged.type, "translation.automatic.changed");
  assert.equal(MESSAGES_PER_REQUEST, 50);
});
