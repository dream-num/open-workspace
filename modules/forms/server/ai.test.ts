import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ModelService } from "@open-workspace/server-core/models";
import {
  draftFormOutputSchema,
  draftFormWithModel,
  suggestQuestionsOutputSchema,
  summarizeResponsesOutputSchema,
} from "./ai.ts";

/**
 * Validates that every object node in a JSON Schema complies with OpenAI/Azure/OpenRouter
 * strict structured outputs (`additionalProperties: false` and all property keys listed in `required`).
 */
function assertStrictJsonSchema(node: unknown, path = "$"): void {
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const types = Array.isArray(obj.type) ? obj.type : [obj.type];
  if (types.includes("object")) {
    assert.equal(obj.additionalProperties, false, `${path}: additionalProperties must be false for strict structured outputs`);
    const props = (obj.properties ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(obj.required) ? obj.required.map(String) : []);
    for (const key of Object.keys(props)) {
      assert.ok(required.has(key), `${path}: property "${key}" must be listed in required for strict structured outputs`);
      assertStrictJsonSchema(props[key], `${path}.${key}`);
    }
  }
  if (obj.items) {
    assertStrictJsonSchema(obj.items, `${path}[]`);
  }
}

test("Forms AI structured-output schemas comply with OpenAI strict json_schema rules", () => {
  assertStrictJsonSchema(draftFormOutputSchema, "draftFormOutputSchema");
  assertStrictJsonSchema(suggestQuestionsOutputSchema, "suggestQuestionsOutputSchema");
  assertStrictJsonSchema(summarizeResponsesOutputSchema, "summarizeResponsesOutputSchema");
});

test("draftFormWithModel accepts strict nullable optional fields cleanly", async () => {
  const stubModels = {
    async generate() {
      return {
        text: "",
        output: {
          title: "Onboarding Check-In",
          description: "Quick pulse check.",
          questions: [
            {
              title: "Your role",
              type: "multiple_choice",
              description: null,
              required: true,
              options: ["Engineering", "Product"],
              points: null,
              correctAnswers: null,
            },
            {
              title: "Comments",
              type: "paragraph",
              description: "Optional context",
              required: null,
              options: null,
              points: null,
              correctAnswers: null,
            },
          ],
        },
        toolCalls: [],
        finish: "stop" as const,
        usage: { inputTokens: 10, outputTokens: 20 },
      };
    },
  } as unknown as ModelService;

  const ctx: ExecutionContext = {
    workspace: "default",
    actor: { kind: "person", id: "local-user", name: "Local user" },
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
  };
  const drafted = await draftFormWithModel(stubModels, ctx, { prompt: "Onboarding" });
  assert.equal(drafted.title, "Onboarding Check-In");
  assert.equal(drafted.questions.length, 2);
  assert.equal(drafted.questions[0].description, undefined);
  assert.equal(drafted.questions[0].options?.length, 2);
  assert.equal(drafted.questions[1].required, false);
  assert.equal(drafted.questions[1].description, "Optional context");
});
