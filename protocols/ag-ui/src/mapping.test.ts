import assert from "node:assert/strict";
import { test } from "node:test";
import { EventSchema, RunAgentInputSchema } from "@ag-ui/core/schemas";
import type { RunEvent } from "@open-workspace/copilot-contracts";
import { AG_UI_FEEDBACK_EVENT, AG_UI_PROTOCOL, CONTEXT_DESCRIPTION, fromAgUi, parseInterrupt, toAgUi, toAgUiFeedbackEvent, type MappingState } from "./mapping.ts";

/* The mapping against AG-UI's own schemas, of the version this adapter states (STD-02). */

const state = (): MappingState => ({ threadId: "thread-1", runId: "agui-run-1", copilotRun: "r1", open: new Set(), closed: new Set() });
let seq = 0;
const event = (data: Record<string, unknown>) => ({ seq: ++seq, run: "r1", at: 1_700_000_000_000 + seq, ...data }) as RunEvent;

test(`Copilot's events become valid AG-UI ${AG_UI_PROTOCOL} events, each message opened and closed once`, () => {
  assert.equal(AG_UI_PROTOCOL, "1.0");
  const mapping = state();
  const out = [
    event({ type: "run.started", session: "thread-1", prompt: "Sum it" }),
    event({ type: "text.delta", message: "m1", delta: "Reading " }),
    event({ type: "text.delta", message: "m1", delta: "the sheet." }),
    event({ type: "text.done", message: "m1", text: "Reading the sheet." }),
    event({ type: "tool.started", call: "c1", capability: "office.sheet.read", title: "Reads cells.", effect: "none", input: { id: "f1" }, target: true }),
    event({ type: "tool.ended", call: "c1", outcome: "done", summary: "{\"values\":[[1]]}" }),
    event({ type: "state", state: "running" }),
    event({ type: "text.done", message: "m2", text: "The total is 1." }),
    event({ type: "run.finished", state: "done" }),
  ].flatMap((each) => toAgUi(each, mapping));
  for (const each of out) {
    const checked = EventSchema.safeParse(each);
    assert.ok(checked.success, `${each.type}: ${checked.success ? "" : JSON.stringify(checked.error.issues)}`);
  }
  assert.deepEqual(out.map((each) => each.type), [
    "RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
    "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT",
    "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED",
  ]);
  assert.equal(out[5].toolCallName, "office_sheet_read");
  assert.deepEqual(out.at(-1), { type: "RUN_FINISHED", threadId: "thread-1", runId: "agui-run-1", outcome: { type: "success" }, timestamp: out.at(-1)!.timestamp });
});

test("a question ends the AG-UI run with an interrupt that a resume entry answers; stopping and failing end it as AG-UI says", () => {
  const mapping = state();
  toAgUi(event({ type: "text.delta", message: "m1", delta: "Let me" }), mapping);
  const asked = event({ type: "ask", ask: { id: "q1", call: "c2", capability: "drive.file.trash", effect: "destructive", question: "May Copilot call drive.file.trash?" } });
  const out = toAgUi(asked, mapping);
  for (const each of out) assert.ok(EventSchema.safeParse(each).success, each.type);
  assert.deepEqual(out.map((each) => each.type), ["TEXT_MESSAGE_END", "RUN_FINISHED"]);
  const interrupt = (out[1].outcome as { interrupts: { id: string; toolCallId: string }[] }).interrupts[0];
  assert.deepEqual(parseInterrupt(interrupt.id), { run: "r1", seq: asked.seq, ask: "q1" });
  assert.equal(interrupt.toolCallId, "c2");

  const input = RunAgentInputSchema.parse({ threadId: "thread-1", runId: "agui-run-2", messages: [], resume: [{ interruptId: interrupt.id, status: "resolved", payload: { allow: true } }] });
  assert.deepEqual(fromAgUi(input), { kind: "resume", answers: [{ run: "r1", seq: asked.seq, ask: "q1", allow: true }] });
  assert.deepEqual(fromAgUi({ ...input, resume: [{ interruptId: interrupt.id, status: "cancelled" }] }), { kind: "resume", answers: [{ run: "r1", seq: asked.seq, ask: "q1", allow: false }] });

  const cancelled = toAgUi(event({ type: "run.finished", state: "cancelled" }), state());
  assert.deepEqual(cancelled.map((each) => [each.type, (each.outcome as { type: string }).type]), [["RUN_FINISHED", "cancelled"]]);
  const failed = toAgUi(event({ type: "run.finished", state: "failed", error: "No model." }), state());
  assert.ok(EventSchema.safeParse(failed[0]).success);
  assert.deepEqual(failed.map((each) => [each.type, each.message]), [["RUN_ERROR", "No model."]]);
});

test("an AG-UI input gives Copilot the last user message and the context the page described; what it cannot read is refused", () => {
  const envelope = { schemaVersion: 1, contextId: "x", workspaceId: "default", moduleId: "office", surfaceId: "sheet:f1", resources: [], capturedAt: 1, providerId: "office.sheet" };
  const input = RunAgentInputSchema.parse({
    threadId: "thread-1", runId: "agui-run-1", tools: [],
    messages: [{ id: "u1", role: "user", content: "First" }, { id: "a1", role: "assistant", content: "Answer" }, { id: "u2", role: "user", content: "Sum column B" }],
    context: [{ description: CONTEXT_DESCRIPTION, value: JSON.stringify(envelope) }],
  });
  assert.deepEqual(fromAgUi(input), { kind: "prompt", prompt: "Sum column B", context: envelope });
  assert.deepEqual(fromAgUi({ ...input, messages: [] }), { kind: "refused", message: "The input has no message of the user's to answer." });
  assert.equal(fromAgUi({ ...input, context: [{ description: CONTEXT_DESCRIPTION, value: "{" }] }).kind, "refused");
  assert.equal(fromAgUi({ ...input, resume: [{ interruptId: "someone-else", status: "resolved" }] }).kind, "refused");
});

test("feedback.submitted maps to a schema-valid AG-UI CUSTOM open_workspace.feedback event (BP69 X.3)", () => {
  const mapping = state();
  const mapped = toAgUi(
    event({
      type: "feedback.submitted",
      feedbackId: "fb-1",
      outputId: "out-1",
      verdict: "bad",
      reasons: ["inaccurate"],
      channel: "ag_ui",
    }),
    mapping,
  );
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].type, "CUSTOM");
  assert.equal(mapped[0].name, AG_UI_FEEDBACK_EVENT);
  assert.deepEqual(mapped[0].value, {
    feedbackId: "fb-1",
    outputId: "out-1",
    verdict: "bad",
    reasons: ["inaccurate"],
    channel: "ag_ui",
  });
  const checked = EventSchema.safeParse(mapped[0]);
  assert.ok(checked.success, checked.success ? "" : JSON.stringify(checked.error.issues));

  const direct = toAgUiFeedbackEvent({ feedbackId: "fb-2", outputId: "out-2", verdict: "good", channel: "ag_ui" }, 1_700_000_000_500);
  assert.ok(EventSchema.safeParse(direct).success);
  assert.equal(direct.name, "open_workspace.feedback");
});
