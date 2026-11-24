import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { stepInput } from "./engine.ts";

const event = (data: Record<string, unknown>) => ({ id: "e1", type: "flowsfixture.mail.received", workspace: "w1", data }) as unknown as EventEnvelope;
const scope = { input: null, variables: { context: { earlier: { answer: "kept by an earlier step" } } } };

test("a step's input works out the author's expressions and fills the author's placeholders", () => {
  assert.deepEqual(
    stepInput({ title: "Re: {{event.data.subject}}", whole: "{{event.data.subject}}", from: "${ $context.earlier.answer }", list: ["{{event.data.subject}}", 3] }, event({ subject: "Hello" }), scope),
    { title: "Re: Hello", whole: "Hello", from: "kept by an earlier step", list: ["Hello", 3] });
  assert.deepEqual(stepInput({ text: "{{event.data.subject}}" }, undefined, scope), { text: "{{event.data.subject}}" }, "without an event nothing is filled");
});

test("what an event brings is a value: it is never read as an expression", () => {
  const written = "${ $context.earlier.answer }";
  assert.deepEqual(stepInput({ whole: "{{event.data.subject}}", part: "Re: {{event.data.subject}}" }, event({ subject: written }), scope),
    { whole: written, part: `Re: ${written}` });
});

test("what an expression answers is a value: it is never read as a placeholder", () => {
  const variables = { context: { earlier: { answer: "{{event.data.subject}}" } } };
  assert.deepEqual(stepInput({ from: "${ $context.earlier.answer }" }, event({ subject: "Hello" }), { input: null, variables }), { from: "{{event.data.subject}}" });
});
