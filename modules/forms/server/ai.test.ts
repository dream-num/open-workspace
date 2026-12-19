import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { FormDefinition, FormResponseView } from "@open-workspace/forms-contracts";
import { productLocalization } from "@open-workspace/server-core/localization";
import type { ModelService } from "@open-workspace/server-core/models";
import {
  draftFormOutputSchema,
  draftFormWithModel,
  suggestOptionsOutputSchema,
  suggestOptionsWithModel,
  suggestQuestionsOutputSchema,
  suggestQuestionsWithModel,
  summarizeResponsesWithModel,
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
  assertStrictJsonSchema(suggestOptionsOutputSchema, "suggestOptionsOutputSchema");
  assertStrictJsonSchema(suggestQuestionsOutputSchema, "suggestQuestionsOutputSchema");
  assertStrictJsonSchema(summarizeResponsesOutputSchema, "summarizeResponsesOutputSchema");
});

const ctx: ExecutionContext = {
  workspace: "default",
  actor: { kind: "person", id: "local-user", name: "Local user" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: "req-1",
};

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

  const drafted = await draftFormWithModel(stubModels, ctx, { prompt: "Onboarding" });
  assert.equal(drafted.title, "Onboarding Check-In");
  assert.equal(drafted.questions.length, 2);
  assert.equal(drafted.questions[0].description, undefined);
  assert.equal(drafted.questions[0].options?.length, 2);
  assert.equal(drafted.questions[1].required, false);
  assert.equal(drafted.questions[1].description, "Optional context");
});

function modelReturning(output: unknown): ModelService {
  return {
    async generate() {
      return { output, text: "", toolCalls: [], finish: "stop", usage: {} };
    },
  } as unknown as ModelService;
}

test("drafts reachable sections, configured grids, ratings, scales and manually graded answers", async () => {
  const model = modelReturning({ questions: [
    { sectionTitle: "Visit", title: "Venue", type: "multiple_choice_grid", gridRows: ["Room", "Hall"], gridColumns: ["Good", "Bad"] },
    { sectionTitle: "Visit", title: "Schedule", type: "checkbox_grid", gridRows: ["Day"], gridColumns: ["AM", "PM"] },
    { sectionTitle: "Review", title: "Score", type: "rating", ratingIcon: "heart", ratingMax: 7 },
    { sectionTitle: "Review", title: "Recommend", type: "linear_scale", scaleMin: 0, scaleMax: 10, scaleMinLabel: "Never" },
    { sectionTitle: "Review", title: "Cost", type: "currency", currencyCode: "cny", points: 3, correctAnswers: ["10"] },
    { sectionTitle: "Review", title: "Why?", type: "paragraph", points: 2 },
  ] });
  const { sections, questions } = await draftFormWithModel(model, ctx, { prompt: "Site visit", quiz: true });
  assert.deepEqual(sections.map((s) => [s.title, s.nextAction.kind]), [["Visit", "continue"], ["Review", "submit"]]);
  assert.deepEqual(questions.map((q) => q.sectionId), ["sec-1", "sec-1", "sec-2", "sec-2", "sec-2", "sec-2"]);
  assert.deepEqual(questions[0].gridRows?.map((r) => r.label), ["Room", "Hall"]);
  assert.deepEqual(questions[1].gridColumns?.map((c) => c.label), ["AM", "PM"]);
  assert.equal(questions[2].ratingMax, 7);
  assert.equal(questions[2].ratingIcon, "heart");
  assert.equal(questions[3].scaleMin, 0);
  assert.equal(questions[3].scaleMax, 10);
  assert.equal(questions[3].scaleMinLabel, "Never");
  assert.equal(questions[4].currencyCode, "CNY");
  assert.equal(questions[4].quiz?.correctAnswers, 10);
  assert.deepEqual(questions[5].quiz, { points: 2, manualGrading: true });
});

test("suggestions skip duplicate titles and broken choices without colliding with persisted ids", async () => {
  const form = {
    title: "Party", sections: [{ id: "start" }], quizConfig: { enabled: false },
    questions: [{ id: "q-2", title: "Attending?", type: "short_answer" }],
  } as FormDefinition;
  const model = modelReturning({ questions: [
    { title: "attending", type: "multiple_choice", options: ["Yes", "No"] },
    { title: "Size", type: "dropdown", options: [" "] },
    { title: "Transport", type: "dropdown", options: ["Walk", "Bus", " Bus "], points: 1 },
    { title: "Transport?", type: "short_answer" },
  ] });
  const items = await suggestQuestionsWithModel(model, ctx, form);
  assert.deepEqual(items.map((q) => [q.id, q.sectionId, q.title]), [["q-3", "start", "Transport"]]);
  assert.deepEqual(items[0].options?.map((o) => o.label), ["Walk", "Bus"]);
  assert.equal(items[0].quiz, undefined);
});

test("currency keys require one numeric answer and generation errors respect the request locale", async () => {
  const context = { ...ctx, localization: { ...productLocalization, uiLocale: "zh-CN" } };
  const model = modelReturning({ questions: [
    { title: "Cost", type: "currency", correctAnswers: ["$12"] },
    { title: "Fare", type: "currency", correctAnswers: ["10", "12"] },
    { title: "Price", type: "currency", correctAnswers: ["0"] },
  ] });
  const { questions } = await draftFormWithModel(model, context, { prompt: "Fees", quiz: true });
  assert.deepEqual(questions.map((q) => q.quiz), [
    { points: 1, manualGrading: true }, { points: 1, manualGrading: true }, { points: 1, correctAnswers: 0 },
  ]);
  const form = { questions, quizConfig: { enabled: true } } as FormDefinition;
  await assert.rejects(draftFormWithModel(modelReturning({}), context, { prompt: "Fees", language: "en-US" }), /没有生成可用的新题目/);
  await assert.rejects(suggestQuestionsWithModel(model, context, form), /没有生成可用的新题目/);
  await assert.rejects(suggestOptionsWithModel(model, context, form, questions[0].id), /请选择已有的单选题/);
  await assert.rejects(draftFormWithModel(undefined, context, { prompt: "Fees" }), /没有可用的 AI 模型服务/);
});

test("invalid model output never invents a question or a successful summary", async () => {
  const model = modelReturning({ questions: [{ type: "checkbox_grid", title: "Missing axes" }] });
  await assert.rejects(draftFormWithModel(model, ctx, { prompt: "Grid" }), /no usable/i);
  const form = { title: "QA", questions: [], quizConfig: { enabled: false } } as unknown as FormDefinition;
  await assert.rejects(suggestQuestionsWithModel(model, ctx, form), /no usable/i);
  await assert.rejects(summarizeResponsesWithModel(model, ctx, form, []), /written response/i);
  form.questions = [{ id: "q", sectionId: "start", title: "Feedback", type: "paragraph", order: 0, required: false }];
  const response: FormResponseView = {
    id: "response", formId: "form", respondentUserId: null, answers: { q: "More breaks" },
    gradeStatus: "none", recordLocked: false, version: 1, createdAt: 1, updatedAt: 1,
  };
  await assert.rejects(summarizeResponsesWithModel(model, ctx, form, [response]), /response summary/i);
});

test("drafting keeps author instructions out of the description and bounds rating controls", async () => {
  const prompt = "Make a rating form and add a scale";
  const model = modelReturning({ title: "Session", description: prompt, questions: [
    { type: "rating", title: "Talk", ratingMax: 1000000000, ratingIcon: "invalid" },
    { type: "linear_scale", title: "Venue", scaleMin: -1, scaleMax: 1 },
  ] });
  const draft = await draftFormWithModel(model, ctx, { prompt });
  assert.equal(draft.description, "");
  assert.equal(draft.questions[0].ratingMax, 5);
  assert.equal(draft.questions[0].ratingIcon, "star");
  assert.equal(draft.questions[1].scaleMin, 1);
  assert.equal(draft.questions[1].scaleMax, 5);
});

test("drafts honor explicitly named section order even if the model reverses it", async () => {
  const model = modelReturning({ questions: [
    { sectionTitle: "Attendance", title: "Session", type: "dropdown", options: ["PM", "AM"] },
    { sectionTitle: "Contact", title: "Name", type: "short_answer" },
    { sectionTitle: "Contact", title: "Email", type: "email" },
  ] });
  const { sections, questions } = await draftFormWithModel(model, ctx, { prompt: "Two sections: Contact, Attendance" });
  assert.deepEqual(sections.map((s) => [s.order, s.title, s.nextAction.kind]), [[0, "Contact", "continue"], [1, "Attendance", "submit"]]);
  assert.deepEqual(questions.map((q) => [q.order, q.title]), [[0, "Name"], [1, "Email"], [2, "Session"]]);
  assert.equal(questions[0].sectionId, sections[0].id);
  assert.equal(questions[2].sectionId, sections[1].id);
});

test("option suggestions exclude existing and repeated labels without changing the source question", async () => {
  const form = {
    title: "Travel",
    questions: [
      { id: "q1", type: "dropdown", title: "Transport", options: [{ id: "a", label: "Bus" }] },
      { id: "q2", type: "short_answer", title: "Name" },
    ],
  } as FormDefinition;
  const model = modelReturning({ options: [" BUS ", "Ｂｕｓ", "  ", "Rail", "rail", " On foot ", "On  foot", 42] });
  assert.deepEqual(await suggestOptionsWithModel(model, ctx, form, "q1"), ["Rail", "On foot"]);
  assert.deepEqual(form.questions[0].options, [{ id: "a", label: "Bus" }]);
  await assert.rejects(suggestOptionsWithModel(model, ctx, form, "q2"), /choose an existing/i);
  await assert.rejects(suggestOptionsWithModel(model, ctx, form, "missing"), /choose an existing/i);
  assert.deepEqual(await suggestOptionsWithModel(modelReturning({ options: ["bus"] }), ctx, form, "q1"), []);
});

test("reference tags retain original quotes and weights while inline numbers remain distinct", async () => {
  const form = { title: "Survey", questions: [{ id: "q", title: "Feedback", type: "paragraph" }] } as unknown as FormDefinition;
  const texts = ["Slow. Ticket 111", "Slow. Ticket 112", "See ticket 111", "See ticket 112"];
  const responses = texts.map(q => ({ answers: { q } })) as unknown as FormResponseView[];
  const models = modelReturning({ overview: "Issues", themes: [
    { theme: "Speed", answers: [1] }, { theme: "First", answers: [2] }, { theme: "Second", answers: [3] },
  ] });
  const { themes } = await summarizeResponsesWithModel(models, ctx, form, responses);
  assert.deepEqual(themes.map(t => t.count), [2, 1, 1]);
  assert.deepEqual(themes.flatMap(t => t.examples), texts);
});

test("retries classify only missing answers and cannot invent counts or example quotes", async () => {
  const form = { title: "Survey", questions: [{ id: "q", title: "Feedback", type: "paragraph" }] } as unknown as FormDefinition;
  const responses = ["Slow", "Slow", "Offline"].map(q => ({ answers: { q } })) as unknown as FormResponseView[];
  let calls = 0;
  const models = {
    async generate(input: { messages: { content: string }[] }) {
      calls++;
      if (calls === 2) assert.doesNotMatch(input.messages[1].content, /Slow/);
      return { output: { overview: "One hundred answers", themes: [
        { theme: "Issues", answers: [1, 1, 9], count: 100, examples: ["Invented"] },
      ] } };
    },
  } as unknown as ModelService;
  const { overview, themes } = await summarizeResponsesWithModel(models, ctx, form, responses);
  assert.equal(calls, 2);
  assert.equal(overview, "Issues");
  assert.deepEqual(themes, [{ theme: "Issues", count: 3, examples: ["Slow", "Offline"] }]);
  await assert.rejects(summarizeResponsesWithModel(modelReturning({ overview: "Partial", themes: [] }), ctx, form, responses), /response summary/i);
});

test("response pages preserve question identity and all answers across a multilingual form", async () => {
  const seen: string[] = [];
  const models = {
    async generate(input: { messages: { content: string }[] }) {
      const text = input.messages[1].content;
      assert.ok(text.length < 8000);
      seen.push(...text.match(/answer-\d+-\d+/g) ?? []);
      const answers = [...text.matchAll(/"id":(\d+)/g)].map(hit => Number(hit[1]));
      return { output: { overview: "Grouped responses", themes: [{ theme: "Feedback", answers }] } };
    },
  } as unknown as ModelService;
  const questions = Array.from({ length: 10 }, (_, i) => ({ id: String(i), title: "Question " + i, type: "paragraph" }));
  const form = { title: "Annual survey", questions } as unknown as FormDefinition;
  const responses = Array.from({ length: 60 }, (_, index) => ({
    answers: Object.fromEntries(questions.map(q => [q.id, "answer-" + q.id + "-" + index + " " + "\u6587".repeat(280)])),
  })) as unknown as FormResponseView[];
  const answer = await summarizeResponsesWithModel(models, ctx, form, responses);
  assert.equal(answer.openQuestionsAnalyzed, 10);
  assert.equal(answer.themes.length, 1);
  assert.equal(answer.themes[0].count, 600);
  assert.equal(seen.length, 600);
  assert.equal(new Set(seen).size, 600);
});

test("repetition inside a response never increases weight or changes its quote", async () => {
  const form = { title: "Survey", questions: [{ id: "q", title: "Feedback", type: "paragraph" }] } as unknown as FormDefinition;
  const q = "Allow offline use. ".repeat(10) + "Ticket 19";
  const responses = [{ answers: { q } }] as unknown as FormResponseView[];
  const models = {
    async generate(input: { messages: { content: string }[] }) {
      const text = input.messages[1].content;
      assert.ok(text.includes("10 identical occurrences") && text.includes("Ticket 19"));
      return { output: { overview: "Offline", themes: [{ theme: "Offline", answers: [1] }] } };
    },
  } as unknown as ModelService;
  const { themes } = await summarizeResponsesWithModel(models, ctx, form, responses);
  assert.deepEqual(themes, [{ theme: "Offline", count: 1, examples: [q] }]);
});
