import assert from "node:assert/strict";
import { test } from "node:test";
import { FILE_RESOURCE_TYPE, fileEntrySchema } from "./files.ts";
import { translatedDocumentCreated, translationCapabilities, translationUses } from "./translation.ts";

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
  assert.deepEqual(message.input.required, ["conversation", "message", "to"]);
  assert.equal(message.input.additionalProperties, false);
  assert.deepEqual(message.output.required, ["conversation", "message", "to", "text"]);
});
