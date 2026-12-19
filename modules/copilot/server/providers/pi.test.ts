import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { productLocalization } from "@open-workspace/server-core/localization";
import { requestCost } from "@open-workspace/server-core/models";
import type { GenerateInput, GenerateResult, ModelService } from "@open-workspace/server-core/models";
import type { AgentHooks, AgentTool, GateAnswer, ProviderEvent } from "../agent.ts";
import { skillsBlock } from "../prompt.ts";
import { piProvider } from "./pi.ts";

/*
 * The provider `pi` against a models module that answers from a script: pi's loop runs, and every model call goes to
 * `ModelService.generate` with the run's use, the conversation and the tools (decision 0041). No provider of pi-ai is
 * used and nothing leaves the process.
 */

const context: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1" };

function scriptedModels(answers: (Partial<GenerateResult> & { delayMs?: number })[]) {
  const asked: GenerateInput[] = [];
  const service = {
    async generate(input: GenerateInput) {
      await input.authorize?.();
      asked.push(structuredClone({ ...input, onText: undefined, signal: undefined, authorize: undefined }));
      const next = answers.shift() ?? { text: "Nothing more." };
      for (const piece of (next.text ?? "").match(/.{1,5}/gs) ?? []) {
        if (input.signal?.aborted) throw new Error("The call was stopped.");
        input.onText?.(piece);
        if (next.delayMs) await new Promise((resolve) => setTimeout(resolve, next.delayMs));
      }
      if (input.signal?.aborted) throw new Error("The call was stopped.");
      return { text: next.text ?? "", output: next.output, toolCalls: next.toolCalls ?? [], finish: next.finish ?? (next.toolCalls?.length ? "tool-calls" : "stop"), usage: { inputTokens: 10, outputTokens: 5 } } satisfies GenerateResult;
    },
  };
  return { models: service as unknown as ModelService, asked };
}

const sheetRead: AgentTool = {
  name: "office_sheet_read", capability: "office.sheet.read", description: "Reads cells of a spreadsheet.", effect: "none",
  input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1 }, range: { type: ["string", "null"] } } },
  execute: async (_call, input) => ({ text: JSON.stringify({ read: input, values: [[1, 2]] }), isError: false }),
};

function recorder(gate: (tool: AgentTool, input: unknown) => GateAnswer = () => ({ allow: true })) {
  const events: ProviderEvent[] = [];
  const after: string[] = [];
  const hooks: AgentHooks = {
    before: async ({ tool, input }) => gate(tool, input),
    after: async ({ tool }, result) => { after.push(`${tool.capability}:${result.isError ? "error" : "ok"}`); },
    event: (event) => events.push(event),
  };
  return { hooks, events, after };
}

test("a skill directory keeps its retrieval instructions without advertising absent tools or history", async () => {
  const { models, asked } = scriptedModels([{ text: "OK" }]);
  await piProvider(models).start({
    system: "S", history: [], prompt: "Hello", use: "copilot.chat", maxTurns: 2, context,
    initialTools: [], contextSources: { skills: async () => [] },
  }, [], recorder().hooks).done;
  assert.deepEqual(asked[0].tools?.map(tool => tool.name), ["read_workspace_context"]);
  const reader = asked[0].tools!.find(tool => tool.name === "read_workspace_context")!;
  assert.match(reader.description, /exact source/);
  assert.doesNotMatch(reader.description, /UTC|find_workspace_tools|settings/);
});

test("a skill literal needs a unique directory match and a complete, unambiguous body", async () => {
  for (const variant of ["plain", "studio", "filtered", "ambiguous", "exception", "unlisted"]) {
    const read = (source: string) => ({ toolCalls: [{ name: "read_workspace_context", id: source, input: { source, ...(source === "skills" && variant === "filtered" && { query: "skill/a" }) } }] });
    const { models, asked } = scriptedModels([read("skills"), read("skill/a"), { text: "Review needed" }]);
    const entry = { text: JSON.stringify({ name: "Release", source: "skill/a" }) };
    const skill = { id: "a", scope: "personal" as const, name: "Release", instructions: "The ID is ALPHA-01.", description: "Review" };
    const text = variant === "studio" ? skillsBlock([skill], "Ada") : skill.instructions + (variant === "exception" ? " Except today." : "");
    const direct = variant === "plain" || variant === "studio";
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "What is the release ID in the Release skill?", use: "copilot.chat", maxTurns: 4, context,
      readSkill: source => variant === "studio" && source === "skill/a" ? { ...skill, text } : undefined,
      initialTools: [], contextSources: {
        skills: async () => variant === "unlisted" ? [] : variant === "ambiguous" ? [entry, entry] : [entry],
        "skill/a": async () => [{ text }],
      },
    }, [], recorder().hooks).done;
    assert.equal(result.answer, direct ? "ALPHA-01" : "Review needed");
    assert.equal(asked.length, direct ? 2 : 3);
  }
});

test("a selected worksheet binds identifiers before checks and never accepts a different target", async () => {
  const selectedSheet = { id: "book", sheet: "Sales", sheetId: "native" };
  const tool: AgentTool = {
    ...sheetRead,
    input: { ...sheetRead.input, properties: {
      ...sheetRead.input.properties as Record<string, unknown>, sheet: { type: "string" }, sheetId: { type: "string" },
      includeSheets: { type: "boolean" },
    } },
    execute: async () => ({ text: "value", readback: "checked", isError: false }),
  };
  for (const input of [{ range: "C5" }, { id: "other" }, { sheet: "Other" }, { sheetId: "other" }, "malformed"]) {
    const { models, asked } = scriptedModels([{ toolCalls: [{ id: "read", name: tool.name, input }] }]);
    const gated: unknown[] = [];
    const { hooks } = recorder((_, args) => { gated.push(args); return { allow: true }; });
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Read C5", use: "copilot.chat", maxTurns: 2, requireReadback: true, selectedSheet,
      context: typeof input === "string" ? { ...context, localization: { ...productLocalization, uiLocale: "zh-CN" } } : context,
    }, [tool], hooks).done;
    assert.deepEqual(Object.keys(asked[0].tools![0].input.properties!), ["range", "includeSheets"]);
    if (typeof input === "object" && input.range) {
      assert.deepEqual(gated, [{ ...selectedSheet, range: "C5" }]);
      assert.equal(result.answer, "checked");
    } else {
      assert.deepEqual(gated, []);
      assert.equal(result.state, "failed");
      assert.equal(result.error, typeof input === "string" ? "无法核实指定的工作表。" : "The requested worksheet could not be verified.");
    }
  }
});

test("a cell read binds the native worksheet id without adding a display name", async () => {
  const tool: AgentTool = {
    ...sheetRead, name: "office_sheet_cell_get", capability: "office.sheet.cell.get",
    input: { type: "object", required: ["id", "sheetId", "cell"], additionalProperties: false, properties: {
      id: { type: "string" }, sheetId: { type: "string" }, cell: { type: "string" },
    } },
    execute: async () => ({ text: "value", readback: "checked", isError: false }),
  };
  const { models, asked } = scriptedModels([{ toolCalls: [{ id: "read", name: tool.name, input: { cell: "B2" } }] }]);
  const gated: unknown[] = [];
  const { hooks } = recorder((_, args) => { gated.push(args); return { allow: true }; });
  const result = await piProvider(models).start({
    system: "S", history: [], prompt: "Read B2", use: "copilot.chat", maxTurns: 2, requireReadback: true, context,
    selectedSheet: { id: "book", sheet: "Sales", sheetId: "native" },
  }, [tool], hooks).done;
  assert.deepEqual(Object.keys(asked[0].tools![0].input.properties!), ["cell"]);
  assert.deepEqual(gated, [{ id: "book", sheetId: "native", cell: "B2" }]);
  assert.equal(result.answer, "checked");
});

test("a direct lookup without a successful read cannot publish a guessed answer, even while streaming", async () => {
  const { models } = scriptedModels([{ text: "Invented cell contents." }]);
  const { hooks, events } = recorder();
  const result = await piProvider(models).start({ system: "S", history: [], prompt: "Read cell A2", use: "copilot.chat", maxTurns: 3, context, requireReadback: true }, [sheetRead], hooks).done;
  assert.equal(result.state, "failed");
  assert.equal(result.answer, "");
  assert.equal(events.some(event => event.type.startsWith("text.")), false);
});

test("a linked manual run accepts a complete input without the outer brace, checks the gate and never guesses a field", async () => {
  const given = { id: "report", mode: "live", manualRevision: 17, input: { update: "Five done" } };
  const invoked: unknown[] = [];
  const tool: AgentTool = {
    name: "automation_flow_run", capability: "automation.flow.run", effect: "write", description: "Queue the report.",
    input: { type: "object", required: ["id", "mode", "manualRevision", "input"], properties: {
      id: { type: "string" }, mode: { const: "live" }, manualRevision: { type: "integer" }, input: { type: "object" },
    } },
    execute: async (_call, input) => { invoked.push(input); return { text: "Queued", isError: false }; },
  };
  for (const missing of [1, 2]) {
    const { models } = scriptedModels([{ toolCalls: [{ id: "run", name: tool.name, input: JSON.stringify(given).slice(0, -missing) }] }]);
    const { hooks } = recorder((_tool, input) => {
      if (missing === 1) assert.deepEqual(input, given);
      return { allow: true };
    });
    await piProvider(models).start({ system: "S", history: [], prompt: "Run", use: "copilot.chat", maxTurns: 3, context }, [tool], hooks).done;
  }
  assert.deepEqual(invoked, [given]);
});

test("a verified cell ends the read without asking a model to reconstruct an unseen value", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "read", name: sheetRead.name, input: { id: "book" } }] },
    { text: "Invented value." },
  ]);
  const tool: AgentTool = { ...sheetRead, execute: async () => ({ text: "page", readback: "actual value", isError: false }) };
  const result = await piProvider(models).start({ system: "S", history: [], prompt: "Read A2", use: "copilot.chat", maxTurns: 3, context, contextSources: {} }, [tool], recorder().hooks).done;
  assert.equal(result.answer, "actual value");
  assert.equal(asked.length, 1);
});

test("a sheet page is read before model completion and a short run fails closed", async () => {
  for (const maxTurns of [1, 4]) {
    const { models, asked } = scriptedModels([
      { toolCalls: [{ id: "read", name: sheetRead.name, input: { id: "book" } }] },
      { text: "Verified." },
    ]);
    const source = "result/authorized";
    const contextSources = { [source]: async () => [{ text: "start" }, { text: "end-of-page" }] };
    const tool: AgentTool = { ...sheetRead, execute: async () => ({ text: "start", pending: { source, offset: 1 }, isError: false }) };
    const result = await piProvider(models).start({ system: "S", history: [], prompt: "Analyze", use: "copilot.chat", maxTurns, context, contextSources }, [tool], recorder().hooks).done;
    assert.equal(result.state, maxTurns === 1 ? "failed" : "done");
    assert.equal(result.answer, maxTurns === 1 ? "" : "Verified.");
    assert.equal(asked.length, maxTurns === 1 ? 1 : 2);
    if (asked[1]) assert.match(JSON.stringify(asked[1].messages), /end-of-page/);
  }
});

test("a guessed Office link is withheld and the model gets one chance to use a tool before any write", async () => {
  const officeFiles = new Map<string, string>();
  const create: AgentTool = {
    ...sheetRead, name: "office_document_create", capability: "office.document.create", effect: "write",
    input: { type: "object", properties: { name: { type: "string" } } },
    async execute() {
      officeFiles.set("saved", "Stock");
      return { text: JSON.stringify({ id: "saved", kind: "sheet", name: "Stock" }), isError: false };
    },
  };
  const { hooks, events, after } = recorder();
  const { models, asked } = scriptedModels([
    { text: "[Stock](#/file/guessed)" },
    { toolCalls: [{ id: "create", name: create.name, input: { name: "Stock" } }] },
    { text: "[Stock](#/file/typo) [Open workbook](#/file/guessed)" },
  ]);
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Make a spreadsheet", officeFiles,
    use: "copilot.chat", maxTurns: 4, context }, [create], hooks);
  assert.equal((await run.done).answer, "[Stock](#/file/saved) Open workbook");
  assert.doesNotMatch(JSON.stringify(events), /guessed|typo/);
  assert.deepEqual(after, ["office.document.create:ok"]);
  assert.equal(asked.length, 3);
});

test("a pending export keeps an earlier file reference but cannot stream its task as a Drive file", async () => {
  const pending: AgentTool = {
    ...sheetRead, name: "office_document_export", capability: "office.document.export", effect: "write",
    async execute() { return { text: JSON.stringify({ task: "job", state: "waiting" }), isError: false }; },
  };
  const { hooks, events } = recorder();
  const { models } = scriptedModels([
    { toolCalls: [{ id: "export", name: pending.name, input: { id: "book" } }] },
    { text: "[Original](#/file/book) [Pending](#/file/job)" },
  ]);
  const run = piProvider(models).start({ system: "S", history: [{ prompt: "Make a sheet", answer: "[Stock](#/file/book)" }],
    prompt: "Export a copy", officeFiles: new Map(), use: "copilot.chat", maxTurns: 4, context }, [pending], hooks);
  assert.equal((await run.done).answer, "[Original](#/file/book) Pending");
  assert.doesNotMatch(JSON.stringify(events), /#\/file\/job/);
});

test("a selected-source shortcut withholds guesses, runs the authorized read and fails closed on refusal", async () => {
  for (const allowed of [true, false]) {
    const { models, asked } = scriptedModels([{ text: "An ungrounded guess." }, { text: "Grounded in the selected rows." }]);
    const { hooks, events, after } = recorder(() => allowed ? { allow: true } : { allow: false, outcome: "refused", reason: "The source was removed." });
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat",
      sourceRead: { name: sheetRead.name, input: { id: "selected" }, authorize: async () => {} }, maxTurns: 4, context }, [sheetRead], hooks);
    const result = await run.done;
    assert.equal(events.some(e => "delta" in e && e.delta.includes("guess")), false);
    assert.doesNotMatch(JSON.stringify(events), /ungrounded/);
    assert.equal(result.state, allowed ? "done" : "failed");
    assert.equal(result.answer, allowed ? "Grounded in the selected rows." : "");
    assert.equal(asked.length, allowed ? 2 : 1);
    if (allowed) {
      assert.deepEqual(after, [sheetRead.capability + ":ok"]);
      assert.match(JSON.stringify(asked[1].messages.at(-1)), /selected/);
    }
  }
});

test("two pages with the same model call ID cannot share the first page's authorization", async () => {
  const called: string[] = [];
  const page = { ...sheetRead, async execute(_call: string, input: Record<string, unknown>) {
    called.push(String(input.id)); return { text: "A page.", isError: false };
  } };
  const replies = ["first", "second"].map(id => ({ toolCalls: [{ id: "repeated", name: page.name, input: { id } }] }));
  const { models, asked } = scriptedModels(replies);
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat",
    sourceRead: { name: page.name, input: { id: "first" }, authorize: async () => {} }, maxTurns: 4, context }, [page], recorder().hooks);
  assert.equal((await run.done).state, "failed");
  assert.deepEqual(called, ["first"]);
  assert.equal(asked.length, 2);
});

test("a model cannot save an unread conversation draft even when it returns the unoffered tool", async () => {
  const draft = { ...sheetRead, name: "mail_draft_save", capability: "mail.draft.save", effect: "write" as const,
    execute: async () => assert.fail("a draft was saved before the thread could be read") };
  const { models, asked } = scriptedModels([{ toolCalls: [{ id: "early", name: draft.name, input: { id: "selected" } }] }]);
  const { hooks, events } = recorder(() => ({ allow: false, outcome: "refused", reason: "Thread access was removed." }));
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Draft a reply", use: "copilot.chat",
    sourceRead: { name: sheetRead.name, input: { id: "selected" }, authorize: async () => {} }, maxTurns: 3, context }, [sheetRead, draft], hooks);
  const result = await run.done;
  assert.equal(result.state, "failed");
  assert.equal(result.answer, "");
  assert.deepEqual(asked[0].tools?.map(tool => tool.name), [sheetRead.name]);
  assert.deepEqual(events.filter(event => event.type === "tool.started").map(event => event.tool.capability), [sheetRead.capability]);
});

test("a Mail reply finishes only after saving one unsent draft through its write gate", async () => {
  for (const outcome of ["saved", "tool proposal", "refused", "provider failure", "empty body", "budget exhausted"]) {
    const written: unknown[] = [];
    const save: AgentTool = {
      name: "mail_draft_save", capability: "mail.draft.save", description: "Save the reply.", effect: "write",
      input: { type: "object", required: ["mailbox", "reply", "text"], properties: { mailbox: { type: "string" }, reply: { type: "string" }, text: { type: "string" } } },
      async execute(_id, input) { written.push(input); return { text: outcome, isError: outcome === "provider failure" }; },
    };
    const reply = { mailbox: "sender@example.test", reply: "opened" };
    const { models, asked } = scriptedModels([
      { text: "Saved without reading." },
      ...(outcome === "tool proposal" ? [{ toolCalls: [{ id: "proposed", name: save.name, input: { ...reply, text: "Friday works for me." } }] }] : [
        { text: "Saved without writing." }, { output: { text: outcome === "empty body" ? " " : "Friday works for me." } },
      ]),
      { text: "Ready in Drafts.", toolCalls: [{ id: "duplicate", name: save.name, input: {} }] },
    ]);
    const { hooks } = recorder(tool => tool === save && outcome === "refused" ? { allow: false, outcome: "refused", reason: "Write declined." } : { allow: true });
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Draft a reply", use: "copilot.chat", context, maxTurns: outcome === "budget exhausted" ? 2 : 5,
      sourceRead: { name: sheetRead.name, input: { id: "opened" }, replyDraft: { name: save.name, input: reply }, authorize: async () => {} },
    }, [sheetRead, save], hooks);
    const result = await run.done;
    const succeeded = outcome === "saved" || outcome === "tool proposal";
    assert.equal(result.state, succeeded ? "done" : "failed");
    assert.equal(result.answer, succeeded ? "Friday works for me." : "");
    assert.deepEqual(written, succeeded || outcome === "provider failure" ? [{ ...reply, text: "Friday works for me." }] : []);
    if (outcome !== "tool proposal" && outcome !== "budget exhausted") {
      assert.ok(asked[2].output);
      assert.equal(asked[2].tools, undefined);
    }
    assert.equal(asked.length, outcome === "tool proposal" || outcome === "budget exhausted" ? 2 : 3);
  }
});

test("a Mail summary withholds the answer until the full response and current read grant are checked", async () => {
  const read = { id: "read", name: "mail_thread_get", input: { mailbox: "group", message: "dispatch" } };
  const thread: AgentTool = { ...sheetRead, name: read.name, capability: "mail.thread.get", input: { type: "object" },
    execute: async () => ({ text: "The last message moved the pickup.", isError: false }) };
  for (const outcome of ["allowed", "revoked", "truncated", "filtered", "unknown finish", "another call"]) {
    const result = { output: { text: "The pickup moved to Friday." }, ...(outcome === "truncated" && { finish: "length" as const }),
      ...(outcome === "filtered" && { finish: "content-filter" as const }), ...(outcome === "unknown finish" && { finish: "other" as const }),
      ...(outcome === "another call" && { toolCalls: [{ ...read, id: "another" }] }) };
    const { models, asked } = scriptedModels([{ toolCalls: [read] }, result]);
    const { hooks, events } = recorder();
    let checksAfterRead = 0;
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat", context, maxTurns: 3,
      sourceRead: { name: thread.name, input: read.input, summarizeConversation: () => ({ parts: ["The last message moved the pickup."], limit: 16_000 }), async authorize(calls) {
        if (calls.length && ++checksAfterRead === 2 && outcome === "revoked") throw Error("The mailbox read grant was withdrawn.");
      } },
    }, [thread], hooks);
    const final = await run.done;
    assert.equal(asked.length, 2);
    assert.equal(asked[1].tools, undefined);
    assert.deepEqual([final.state, final.answer], outcome === "allowed" ? ["done", result.output.text] : ["failed", ""]);
    if (outcome !== "allowed") assert.doesNotMatch(JSON.stringify(events), /Friday/);
  }
});

test("authorized Mail parts are reduced once in order, within the real turn budget, with no intermediate text events", async () => {
  const thread: AgentTool = { ...sheetRead, name: "mail_thread_get", capability: "mail.thread.get", input: { type: "object" },
    execute: async () => ({ text: "Read the selected mail conversation.", isError: false }) };
  const read = { id: "selected", name: thread.name, input: {} };
  const part = (text: string) => JSON.stringify({ subject: "Pickup", messages: [{ from: "Ada", text }] });
  for (const mode of ["complete", "revoked", "too few turns", "partial result", "invented excerpt", "unverified final quote"]) {
    const { models, asked } = scriptedModels([{ toolCalls: [read] }, { output: { context: "Origin on Monday.", latest: "Origin on Monday." } },
      { output: { context: "Moved to Friday.", latest: mode === "invented excerpt" ? "Unsaid." : "Moved to Friday." }, ...(mode === "partial result" && { finish: "length" }) },
      { output: { context: "Origin on Monday.", latest: mode === "unverified final quote" ? "Missing." : "Moved to Friday." } }]);
    const { hooks, events } = recorder();
    const supplied: string[] = [];
    let transfers = 0;
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat", context,
      maxTurns: mode === "too few turns" ? 3 : 4, sourceRead: { name: thread.name, input: {}, summarizeConversation(available) {
        if (available < 2) throw Error("The conversation exceeds the allowed calls.");
        return { parts: [part("The topic is a purchase. Original purchase evidence. Origin on Monday."), part("A schedule changed. Late schedule evidence. Moved to Friday.")], limit: 16_000 };
      }, async authorize(reads) {
        if (reads.length) {
          if (++transfers === 2 && mode === "revoked") throw Error("The shared mailbox was withdrawn.");
          supplied.push(reads.join(","));
        }
      } },
    }, [thread], hooks);
    const result = await run.done;
    assert.equal(result.state, mode === "complete" ? "done" : "failed");
    assert.equal(result.answer, mode === "complete" ? "The topic is a purchase. Origin on Monday. A schedule changed. Moved to Friday." : "");
    assert.equal(asked.length, mode === "complete" || mode === "unverified final quote" ? 4 : mode === "partial result" || mode === "invented excerpt" ? 3 : mode === "revoked" ? 2 : 1);
    assert.doesNotMatch(JSON.stringify(events), /purchase evidence|schedule evidence|Unsaid/);
    if (mode !== "complete") assert.ok(!events.some(event => event.type === "text.delta"));
    if (mode === "complete") {
      assert.equal(supplied.length, 4);
      assert.match(JSON.stringify(asked[1].messages), /Original purchase evidence/);
      assert.doesNotMatch(JSON.stringify(asked[1].messages), /Late schedule/);
      assert.match(JSON.stringify(asked[2].messages), /Late schedule evidence/);
      assert.match(JSON.stringify(asked[3].messages), /Origin on Monday.*Moved to Friday/);
      assert.ok(asked.slice(1).every(input => input.tools === undefined && input.onText === undefined));
    }
    if (mode === "revoked") assert.doesNotMatch(JSON.stringify(asked), /Late schedule/);
  }
});

test("a substantive revision remains selectable when the final mail part only acknowledges it", async () => {
  const excerpts = [{ context: "Cargo is blankets.", latest: "Pickup was Tuesday." },
    { context: "The warehouse checked.", latest: "Pickup moved to Thursday." },
    { context: "Acknowledged.", latest: "Acknowledged." }];
  const read = { id: "read", name: sheetRead.name, input: { id: "thread" } };
  const { models, asked } = scriptedModels([{ toolCalls: [read] },
    ...excerpts.map(output => ({ output })), { output: { context: "Cargo is blankets.", latest: "Pickup moved to Thursday." } }]);
  const padding = "Repeated archive note.".repeat(2) + "\n";
  const parts = excerpts.map((note, index) => JSON.stringify({ subject: "Pickup", messages: [{ from: "reader",
    text: note.context + "\n" + (index === 0 ? padding.repeat(100) : "") + note.latest }] }));
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat", context, maxTurns: 5,
    sourceRead: { name: sheetRead.name, input: read.input, authorize: async () => {},
      summarizeConversation: () => ({ parts, limit: 16_000 }) },
  }, [sheetRead], recorder().hooks);
  assert.equal((await run.done).answer, "Cargo is blankets. Pickup was Tuesday. The warehouse checked. Pickup moved to Thursday. Acknowledged.");
  assert.equal(asked.length, 5);
  const first = JSON.parse(String(asked[1].messages.at(-1)!.content).split("\n").at(-1)!).messages[0];
  assert.deepEqual(first.lines.map((row: { copies: number }) => row.copies), [1, 100, 1]);
  const restored = first.lines.flatMap((row: { line: string; copies: number }) => Array(row.copies).fill(row.line)).join("\n");
  assert.equal(restored, JSON.parse(parts[0]).messages[0].text);
  const reduction = asked.at(-1)!.messages.at(-1)!.content;
  assert.equal(typeof reduction, "string");
  const data = JSON.parse((reduction as string).split("\n").at(-1)!);
  assert.deepEqual(data.context.map((row: { text: string }) => row.text), excerpts.map(note => note.context));
  assert.deepEqual(data.latest.map((row: { text: string }) => row.text), [...excerpts].reverse().map(note => note.latest));
});

test("weak model choices cannot displace source boundaries or exceed the digest budget", async () => {
  const common = "Routine.";
  const first = "Opening subject. " + common + " Closing this part.";
  const long = "a".repeat(255) + "\u{1f680}" + "b".repeat(400) + "\u{1f680}" + "z".repeat(255);
  const strings = [first, long, "Last message. " + common + " Updated location."];
  const parts = strings.map(text => JSON.stringify({ subject: "Trip", messages: [{ from: "Ada", text }] }));
  const read = { id: "read", name: sheetRead.name, input: { id: "thread" } };
  for (const limit of [5000, 100]) {
    const { models, asked } = scriptedModels([{ toolCalls: [read] },
      ...[common, "bbb", common].map(text => ({ output: { context: text, latest: text } })),
      { output: { context: common, latest: common } }]);
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat", context, maxTurns: 5,
      sourceRead: { name: sheetRead.name, input: read.input, authorize: async () => {}, summarizeConversation: () => ({ parts, limit }) },
    }, [sheetRead], recorder().hooks);
    const result = await run.done;
    if (limit === 100) {
      assert.deepEqual([result.state, result.answer, asked.length], ["failed", "", 1]);
      continue;
    }
    assert.equal(result.state, "done");
    assert.match(result.answer, /^Opening subject\./);
    assert.match(result.answer, /Closing this part\..*Last message\./);
    assert.match(result.answer, /Updated location\.$/);
    assert.ok(result.answer.includes("a".repeat(255) + "…") && result.answer.includes("…" + "z".repeat(255)));
    assert.doesNotMatch(result.answer, /b{20}|\ufffd/);
  }
});

test("a personal Chat draft with empty, incomplete or tool output has nothing to insert", async () => {
  const read = { id: "read", name: sheetRead.name, input: { id: "selected" } };
  for (const invalid of [{ output: { text: " " } }, { output: { text: "A partial reply." }, finish: "length" as const }, { output: { text: "Unreviewed." }, toolCalls: [{ ...read, id: "extra" }] }]) {
    const { models, asked } = scriptedModels([{ toolCalls: [read] }, invalid]);
    const { hooks, after } = recorder();
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Draft a reply", use: "copilot.chat", context, maxTurns: 3,
      sourceRead: { name: sheetRead.name, input: read.input, proposal: "chatReply", authorize: async () => {} },
    }, [sheetRead], hooks);
    const result = await run.done;
    assert.equal(result.state, "failed");
    assert.equal(result.answer, "");
    assert.deepEqual(after, [sheetRead.capability + ":ok"]);
    assert.equal(asked.length, 2);
    assert.equal(asked[1].tools, undefined);
    assert.ok(asked[1].output);
  }
});

test("the title suggestion accepts only one heading after its authorized read", async () => {
  const read = { id: "source", name: sheetRead.name, input: { id: "selected" } };
  const cases = [
    { answer: { output: { title: "  Friday launch  " } }, expected: "Friday launch" },
    { answer: { output: { title: "  " } }, expected: "" },
    { answer: { output: { title: "A partial title" }, finish: "length" as const }, expected: "" },
    { answer: { output: { title: "Friday launch\nAlso change the next slide" } }, expected: "" },
    { answer: { output: { title: "First\u2028Second" } }, expected: "" },
    { answer: { output: { title: "First\u2029Second" } }, expected: "" },
    { answer: { output: { title: "Friday launch" }, toolCalls: [{ ...read, id: "additional" }] }, expected: "" },
  ];
  for (const { answer, expected } of cases) {
    const { models, asked } = scriptedModels([{ toolCalls: [read] }, answer]);
    const { hooks, after } = recorder();
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Suggest a heading", use: "copilot.chat", context, maxTurns: 3,
      sourceRead: { name: read.name, input: read.input, proposal: "slideTitle", authorize: async () => {} },
    }, [sheetRead], hooks);
    const result = await run.done;
    assert.equal(result.state, expected ? "done" : "failed");
    assert.equal(result.answer, expected);
    assert.deepEqual(after, [sheetRead.capability + ":ok"]);
    assert.equal(asked[1].tools, undefined);
    assert.deepEqual(asked[1].output?.required, ["title"]);
  }
});

test("proofreading returns only a complete replacement or an explicit unchanged result after an authorized passage read", async () => {
  const original = "The bolts is ready.\nShip Friday.";
  const corrected = "The bolts are ready.\nShip Friday.";
  const read = { id: "source", name: "office_doc_read", input: { id: "selected" } };
  for (const mode of ["corrected", "unchanged", "missing break", "partial", "tool", "clipped", "revoked"]) {
    const tool: AgentTool = { ...sheetRead, name: read.name, capability: "office.doc.read", execute: async () => ({
      text: mode === "clipped" ? JSON.stringify(original) + "\n[1 more character not shown]" : JSON.stringify(original), isError: false,
    }) };
    const reply = mode === "unchanged" ? original : mode === "missing break" ? "The bolts are ready." : corrected;
    const { models, asked } = scriptedModels([{ toolCalls: [read] }, { output: { text: reply }, text: "Unverified partial text",
      finish: mode === "partial" ? "content-filter" : "stop", ...(mode === "tool" && { toolCalls: [{ ...read, id: "another" }] }) }]);
    const { hooks, events } = recorder();
    const run = piProvider(models).start({ system: "Organization policy", history: [], prompt: "An unrelated user instruction", use: "copilot.chat", context, maxTurns: 2,
      sourceRead: { name: read.name, input: read.input, proofreading: { policy: "Use the shared vocabulary.", preferences: "Use the house spelling." }, authorize: async () => {
        if (mode === "revoked" && asked.length === 2) throw new Error("Editing access withdrawn.");
      } },
    }, [tool], hooks);
    const result = await run.done;
    assert.equal(result.state, mode === "corrected" || mode === "unchanged" ? "done" : "failed", mode);
    assert.equal(result.answer, mode === "corrected" ? corrected : "", mode);
    assert.equal(asked.length, mode === "clipped" ? 1 : 2);
    if (asked[1]) {
      assert.equal(asked[1].tools, undefined);
      assert.deepEqual(asked[1].output?.required, ["text"]);
      const wording = JSON.stringify(asked[1].messages);
      assert.ok(!wording.includes("unrelated user instruction") && !wording.includes("Organization policy"));
      assert.ok(wording.includes("Use the shared vocabulary.") && wording.includes("Use the house spelling."));
      assert.deepEqual(asked[1].messages.filter(message => message.role === "user"), [{ role: "user", content: original }]);
    }
    assert.equal(events.some(event => event.type === "text.delta"), mode === "corrected");
  }
});

test("a private proposal is withheld when the person loses access during generation", async () => {
  const read = { id: "selected", name: sheetRead.name, input: { id: "selected" } };
  for (const proposal of ["slideTitle", "chatReply"] as const) {
    const output = proposal === "slideTitle" ? { title: "Withheld title" } : { text: "Withheld reply" };
    const { models, asked } = scriptedModels([{ toolCalls: [read] }, { output }]);
    const { hooks, events } = recorder();
    const run = piProvider(models).start({ system: "S", history: [], prompt: "Suggest wording", use: "copilot.chat", context, maxTurns: 3,
      sourceRead: { name: read.name, input: read.input, proposal, authorize: async () => {
        if (asked.length === 2) throw new Error("The source became unavailable during generation.");
      } },
    }, [sheetRead], hooks);
    const result = await run.done;
    assert.equal(result.state, "failed");
    assert.equal(result.answer, "");
    assert.equal(events.some(event => event.type === "text.delta"), false);
  }
});

test("an Office shortcut that reaches its turn limit before a successful read has no answer", async () => {
  const { models } = scriptedModels([{ text: "A guess" }]);
  const { hooks } = recorder(() => ({ allow: false, outcome: "refused", reason: "No access" }));
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat",
    sourceRead: { name: sheetRead.name, input: { id: "selected" }, authorize: async () => {} }, maxTurns: 1, context }, [sheetRead], hooks);
  const result = await run.done;
  assert.equal(result.state, "failed");
  assert.equal(result.answer, "");
});

test("a grant withdrawn while a provider waits stops the selected words from reaching it", async () => {
  let resume!: () => void, pending!: () => void;
  const waiting = new Promise<void>(resolve => { pending = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  const { models, asked } = scriptedModels([{ toolCalls: [{ id: "read", name: sheetRead.name, input: { id: "selected" } }] }, { text: "An answer." }]);
  let submissions = 0, mayRead = true;
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Summarize", use: "copilot.chat",
    sourceRead: { name: sheetRead.name, input: { id: "selected" }, async authorize() {
      if (++submissions === 2) { pending(); await released; }
      if (!mayRead) throw Error("The source is no longer readable.");
    } }, maxTurns: 4, context }, [sheetRead], recorder().hooks);
  await waiting;
  mayRead = false;
  resume();
  const result = await run.done;
  assert.equal(result.state, "failed");
  assert.equal(result.answer, "");
  assert.equal(asked.length, 1);
  assert.doesNotMatch(JSON.stringify(asked), /"values":/);
});

test("pi keeps a provider preface out of the completed event and stored answer", async () => {
  const { models } = scriptedModels([{ text: "Private preface\n</think>\n\nReady." }]);
  const { hooks, events } = recorder();
  const run = piProvider(models).start({ system: "You are Copilot.", history: [], prompt: "Status?", use: "copilot.chat", maxTurns: 2, context }, [], hooks);
  assert.deepEqual(await run.done, { answer: "Ready.", state: "done" });
  assert.doesNotMatch(JSON.stringify(events), /Private|think/);
  assert.deepEqual(events.filter(event => event.type === "text.done").map(event => event.text), ["Ready."]);
});

test("ordinary chat streams the first words and withholds split reasoning markers", async () => {
  for (const prefix of ["", "  <think>Notes</think>\n", "</think>\n"]) {
    const { models } = scriptedModels([{ text: prefix + "Ready to start.", delayMs: 2 }]);
    const { hooks, events } = recorder();
    const result = await piProvider(models).start({ system: "S", history: [], prompt: "Hello", use: "copilot.chat", maxTurns: 2, context }, [], hooks).done;
    const pieces = events.flatMap(event => event.type === "text.delta" ? [event.delta] : []);
    assert.equal(result.answer, "Ready to start.");
    assert.equal(pieces.join(""), result.answer);
    assert.ok(pieces.length > 1);
  }
});

test("a factual edit keeps code, data and local actions outside the model's writable text", async () => {
  const prompt = "Two shipments are pending. Tell the recipient what we know.";
  const chart = '```workspace-view\n{"kind":"bar","title":"Queue","labels":["Pending"],"series":[{"name":"Orders","values":[2]}]}\n```';
  const payload = '```json\n{"pending":2}\n```';
  const draft = (body: string) => "```workspace-draft\n" + body + "\n```";
  const original = [chart, payload, draft("Hi Alex, they will arrive tomorrow.")].join("\n\n");
  const revised = "Hello, both shipments are still pending.";
  const { models, asked } = scriptedModels([{ text: original }, { text: JSON.stringify({ texts: { p0: [{ quote: "Two shipments are pending", text: revised },
    { quote: "shipments", text: "Expect them on day 8." }, { quote: "Unstated fact", text: "Received." }] } }) }]);
  const { hooks, events } = recorder();
  const task = { system: "Private notes", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
    answerReview: { question: prompt, policy: "Never share personal details." } };
  const result = await piProvider(models).start(task, [sheetRead], hooks).done;
  assert.equal(result.answer, [chart, payload, draft(revised)].join("\n\n"));
  assert.equal(asked.length, 2);
  assert.equal(asked[1].tools, undefined);
  assert.equal(asked[1].reasoningEffort, "off");
  assert.match(JSON.stringify(asked[1].messages), /Never share personal details/);
  assert.doesNotMatch(JSON.stringify(asked[1].messages), /Private notes|workspace-view|Queue|Alex|tomorrow/);
  assert.doesNotMatch(JSON.stringify(events), /Alex|tomorrow/);
});

test("an interpretation is independent of predicted effects in chart commentary", async () => {
  const prompt = "From 8 records 6 are late. Which issue is most frequent?";
  const chart = '```workspace-view\n{"kind":"bar","title":"Shipments","labels":["Late"],"series":[{"name":"Orders","values":[6]}]}\n```';
  const text = chart + "\n\nWe can eliminate three quarters of problems permanently by changing suppliers next month.";
  const revised = "Six of eight were late. There is no measure of improvement yet.";
  const { models, asked } = scriptedModels([{ text }, { text: JSON.stringify({ texts: { p0: revised } }) }]);
  const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
    answerReview: { question: prompt } }, [], recorder().hooks).done;
  assert.doesNotMatch(JSON.stringify(asked[1].messages), /suppliers|permanently|Shipments/);
  assert.match(asked[1].messages.at(-1)!.content as string, /"maximum":\["Late"\]/);
  assert.equal(result.answer, chart + "\n\n" + revised);
});

test("an incomplete table edit keeps the original values instead of showing the working outline", async () => {
  const prompt = "Sort 12 books into 3 equal groups. Give each group a name.";
  const table = (row: string) => [
    "The books are divided evenly.",
    "| | Books |", "|---|---|", "| Oak | 4 |", row, "| Ash | 4 |",
  ].join("\n");
  const original = table("| Pine | 4 |");
  const complete = "| Pine | 4 books |";
  for (const row of ["| Pine | [fill] |", "  | Pine | ? |", "| Pine |  |", "| ? | 4 |", "|  | 4 |", complete]) {
    const { models, asked } = scriptedModels([{ text: original }, { text: JSON.stringify({ texts: { p0: table(row) } }) }]);
    const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
      answerReview: { question: prompt } }, [], recorder().hooks).done;
    assert.match(asked[1].messages.at(-1)!.content as string, /Pine \| \[fill\]/);
    assert.equal(result.answer, row === complete ? table(complete) : original);
  }
});

test("the editor reconstructs an explanation from quoted data without seeing speculative assertions", async () => {
  const data = '{"threshold":3,"closed":true}';
  const prompt = "What is known from " + data + "? Retain the record.";
  const payload = "```json\n" + data + "\n```";
  const text = "Three invoices were paid and the account was closed.\n\n" + payload + "\n\nPayment is confirmed.";
  const revised = "The field threshold has value 3. The accounting history is unknown.";
  const accepted = ["", data, payload, JSON.stringify(JSON.parse(data), null, 2)];
  for (const echo of [...accepted, '{"threshold":4}', "[Go](https://example.invalid)"]) {
    const { models, asked } = scriptedModels([{ text }, { text: revised + "\n" + echo }]);
    const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
      answerReview: { question: prompt } }, [], recorder().hooks).done;
    assert.doesNotMatch(JSON.stringify(asked[1].messages), /invoices were paid/);
    assert.equal(result.answer, accepted.includes(echo) ? revised + "\n\n" + payload : text);
  }
});

test("an editor cannot change the number of passages, create controls, add links or run a tool", async () => {
  const prompt = "Reply to the inquiry. The permit is pending.";
  const text = "```workspace-draft\nThe permit is pending.\n```";
  const attempts: Partial<GenerateResult>[] = [
    { text: "unfinished", finish: "length" },
    { text: JSON.stringify({ texts: ["One", "Two"] }) },
    ...["```workspace-html\n<h1>New</h1>\n```", "[Click](https://example.invalid)", "a@example.invalid", "- [ ] call", "Ready in 9 days."].map(value => ({
      text: JSON.stringify({ texts: { p0: [{ quote: "permit is pending", text: value }] } }),
    })),
    { text: JSON.stringify({ texts: { p0: [{ quote: "invented", text: "Accepted." }] } }) },
    { toolCalls: [{ id: "t", name: sheetRead.name, input: { id: "secret" } }] },
  ];
  for (const attempt of attempts) {
    const { models, asked } = scriptedModels([{ text }, attempt]);
    const { hooks, after } = recorder();
    const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
      answerReview: { question: prompt } }, [sheetRead], hooks).done;
    assert.equal(asked.length, 2);
    assert.equal(result.answer, text);
    assert.deepEqual(after, []);
  }
});

test("an optional edit can fail or be steered without exceeding the run budget", async () => {
  const prompt = "Reply about room 3. It is available.";
  const text = "```workspace-draft\nRoom 3 is available.\n```";
  for (const steer of [false, true]) {
    const { models, asked } = scriptedModels([{ text }, { text: "{}" }]);
    let run: ReturnType<ReturnType<typeof piProvider>["start"]> | undefined;
    const provider = piProvider({
      async generate(input, caller) {
        const answer = await models.generate(input, caller);
        if (asked.length === 2) {
          if (!steer) throw Error("Service offline");
          run!.steer("Add directions.");
        }
        return answer;
      },
    });
    run = provider.start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
      answerReview: { question: prompt } }, [], recorder().hooks);
    const result = await run.done;
    assert.equal(asked.length, 2);
    if (!steer) assert.deepEqual(result, { answer: text, state: "done" });
  }
});

test("raw values and a comparison rebuilt from numeric series are never editable captions", async () => {
  const prompt = "Compare the 2 records. Keep the data.";
  const text = [
    '{"record":1}',
    '```workspace-view\n{"kind":"columns","title":"Stock","labels":["One","Two"],"series":[{"name":"Quantity","values":[2,3]}]}\n```',
  ].join("\n\n");
  const { models, asked } = scriptedModels([{ text }]);
  const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns: 2, context,
    answerReview: { question: prompt } }, [], recorder().hooks).done;
  assert.equal(result.answer, text);
  assert.equal(asked.length, 1);
});

test("short replies, live tool results and the last budgeted call do not start a factual edit", async () => {
  const prompt = "Room 3 is available. Please respond.";
  const text = "```workspace-draft\nRoom 3 is available.\n```";
  const call = { id: "read", name: sheetRead.name, input: { id: "calendar", range: null } };
  const cases: [number, Partial<GenerateResult>[]][] = [[1, [{ text }]], [2, [{ text: "Room 3." }]], [4, [{ toolCalls: [call] }, { text }]]];
  for (const [maxTurns, script] of cases) {
    const { models, asked } = scriptedModels([...script]);
    const { hooks } = recorder();
    const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns, context,
      answerReview: { question: prompt } }, [sheetRead], hooks).done;
    assert.equal(asked.length, script.length);
    assert.equal(result.answer, script.at(-1)!.text);
  }
});

test("a tool-free retry can still be reviewed only when there is a turn left", async () => {
  const prompt = "Reply about the permit. It is pending.";
  const draft = (body: string) => "```workspace-draft\n" + body + "\n```";
  for (const maxTurns of [2, 3]) {
    const { models, asked } = scriptedModels([{ text: "" }, { text: draft("Ready tomorrow.") },
      { text: JSON.stringify({ texts: { p0: [{ quote: "It is pending", text: "It is pending." }] } }) }]);
    const result = await piProvider(models).start({ system: "S", history: [], prompt, use: "copilot.chat", maxTurns, context,
      answerReview: { question: prompt } }, [], recorder().hooks).done;
    assert.equal(asked.length, maxTurns);
    assert.equal(result.answer, draft(maxTurns === 3 ? "It is pending." : "Ready tomorrow."));
  }
});

test("an empty first answer gets one tool-free retry within the model budget", async () => {
  for (const maxTurns of [1, 2]) {
    const { models, asked } = scriptedModels([{ text: "<think>unfinished" }, { text: "Ready." }]);
    const { hooks, events } = recorder();
    const run = piProvider(models).start({ system: "You are Copilot.", history: [], prompt: "Status?", use: "copilot.chat", maxTurns, context }, [sheetRead], hooks);
    const result = await run.done;
    assert.equal(asked.length, maxTurns);
    assert.equal(result.state, maxTurns === 1 ? "failed" : "done");
    if (maxTurns === 2) {
      assert.equal(asked[1].tools, undefined);
      assert.equal(result.answer, "Ready.");
      assert.deepEqual(events.filter(event => event.type === "text.done").map(event => event.text), ["Ready."]);
    }
  }
});

test("pi answers through the models module: the use, the conversation and the tools go to generate, the text streams back", async () => {
  const { models, asked } = scriptedModels([{ text: "The total is 3." }]);
  const { hooks, events } = recorder();
  const run = piProvider(models).start({ system: "You are Copilot.", history: [{ prompt: "Hi", answer: "Hello." }], prompt: "Sum A1:B1", use: "copilot.chat", maxTurns: 5, context }, [sheetRead], hooks);
  assert.deepEqual(await run.done, { answer: "The total is 3.", state: "done" });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].use, "copilot.chat");
  assert.deepEqual(asked[0].messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
  assert.equal(asked[0].messages[0].content, "You are Copilot.");
  assert.deepEqual(asked[0].tools?.map((tool) => tool.name), ["office_sheet_read"]);
  assert.equal(events.filter((event) => event.type === "text.delta").map((event) => (event as { delta: string }).delta).join(""), "The total is 3.");
  assert.deepEqual(events.filter((event) => event.type === "text.done").map((event) => (event as { text: string }).text), ["The total is 3."]);
});

test("a tool call goes through the gate, runs, and its result reaches the next model call; a refusal is told to the model", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "c1", name: "office_sheet_read", input: { id: "f1", range: "A1:B1" } }] },
    { toolCalls: [{ id: "c2", name: "office_sheet_read", input: { id: "secret" } }] },
    { text: "Done." },
  ]);
  const { hooks, events, after } = recorder((_tool, input) => (input as { id: string }).id === "secret" ? { allow: false, outcome: "refused", reason: "Not yours." } : { allow: true });
  const run = piProvider(models).start({ system: "S", history: [], prompt: "Read", use: "copilot.chat", maxTurns: 5, context }, [sheetRead], hooks);
  assert.deepEqual(await run.done, { answer: "Done.", state: "done" });
  assert.deepEqual(after, ["office.sheet.read:ok"]);
  const ended = events.filter((event) => event.type === "tool.ended") as Extract<ProviderEvent, { type: "tool.ended" }>[];
  assert.deepEqual(ended.map((event) => [event.call, event.isError]), [["c1", false], ["c2", true]]);
  assert.match(ended[1].text, /Not yours/);
  const second = asked[1].messages.at(-1)!;
  assert.equal(second.role, "tool");
  assert.match(JSON.stringify(second.content), /\\"values\\":\[\[1,2\]\]/);
  assert.match(JSON.stringify(asked[2].messages.at(-1)!.content), /Not yours/);
});

test("arguments that do not fit the schema never reach the tool; a run stops after its model calls; abort ends it as cancelled", async () => {
  let ran = 0;
  const counted: AgentTool = { ...sheetRead, execute: async () => { ran += 1; return { text: "{}", isError: false }; } };
  const loop = scriptedModels(Array.from({ length: 5 }, (_, index) => ({ toolCalls: [{ id: `c${index}`, name: "office_sheet_read", input: index === 0 ? { range: 3 } : { id: "f1" } }] })));
  const limited = piProvider(loop.models).start({ system: "S", history: [], prompt: "Loop", use: "copilot.chat", maxTurns: 3, context }, [counted], recorder().hooks);
  const result = await limited.done;
  assert.equal(result.state, "done");
  assert.match(result.error ?? "", /stopped after 3 model calls/);
  assert.equal(loop.asked.length, 3);
  assert.equal(ran, 2, "the first call's arguments lacked the id and were refused by the schema");

  const slow = scriptedModels([{ text: "A long answer that takes its time to arrive.", delayMs: 30 }]);
  const stopped = piProvider(slow.models).start({ system: "S", history: [], prompt: "Talk", use: "copilot.chat", maxTurns: 3, context }, [], recorder().hooks);
  setTimeout(() => stopped.abort(), 60);
  assert.equal((await stopped.done).state, "cancelled");
});

test("what the person says during a run reaches the model at the next turn", async () => {
  const { models, asked } = scriptedModels([{ toolCalls: [{ id: "c1", name: "office_sheet_read", input: { id: "f1" } }] }, { text: "Using column C." }]);
  let run: ReturnType<ReturnType<typeof piProvider>["start"]> | undefined;
  const slowRead: AgentTool = { ...sheetRead, execute: async () => { run!.steer("Use column C instead."); return { text: "{}", isError: false }; } };
  run = piProvider(models).start({ system: "S", history: [], prompt: "Sum column B", use: "copilot.chat", maxTurns: 5, context }, [slowRead], recorder().hooks);
  await run.done;
  assert.deepEqual(asked[1].messages.slice(-1), [{ role: "user", content: "Use column C instead." }]);
});

test("a selected refresh uses the normal read gate before generation and cannot invoke a write", async () => {
  const write: AgentTool = { ...sheetRead, name: "office_sheet_write", capability: "office.sheet.write", effect: "write" };
  const { models, asked } = scriptedModels([{ text: "Ready." }, { text: "Refused." }]);
  const provider = piProvider(models);
  const task = {
    system: "S", history: [{ prompt: "Read it", answer: "Already read." }], prompt: "Apply", use: "copilot.chat",
    maxTurns: 3, context, initialTools: [sheetRead.name, write.name], initialRead: { name: sheetRead.name, input: { id: "budget" } },
  };
  const { hooks, after } = recorder();
  await provider.start(task, [sheetRead, write], hooks).done;
  assert.deepEqual(after, ["office.sheet.read:ok"]);
  assert.equal(asked.length, 1);
  assert.match(JSON.stringify(asked[0].messages.at(-1)), /budget/);
  const blocked = recorder(() => ({ allow: false, outcome: "refused", reason: "Access refused." }));
  await provider.start(task, [sheetRead, write], blocked.hooks).done;
  assert.match(JSON.stringify(asked[1].messages.at(-1)), /Access refused/);
  assert.throws(() => provider.start({ ...task, initialRead: { name: write.name, input: {} } }, [write], hooks), /read-only/);
  assert.throws(() => provider.start(task, [], hooks), /read-only/);
});

test("a lookup discloses matching schemas on the next call only and keeps the execution gate", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "find", name: "find_workspace_tools", input: { query: "office.sheet.read" } }] },
    { toolCalls: [{ id: "read", name: sheetRead.name, input: { id: "budget" } }] },
    { text: "The budget is available." },
  ]);
  const { hooks, after } = recorder();
  const other = { ...sheetRead, name: "mail_draft_save", capability: "mail.draft.save", description: "Save a private draft." };
  const task = { system: "S", history: [], prompt: "Read my cells", use: "copilot.chat", maxTurns: 3, context, initialTools: [], contextSources: {} };
  const provider = piProvider(models);
  const run = await provider.start(task, [other, sheetRead], hooks).done;
  assert.equal(run.state, "done");
  assert.deepEqual(asked[0].tools?.map(tool => tool.name), ["find_workspace_tools"]);
  assert.deepEqual(asked[1].tools?.map(tool => tool.name), ["office_sheet_read", "find_workspace_tools"]);
  assert.deepEqual(asked[1].tools?.[0].input, sheetRead.input);
  assert.deepEqual(asked[1].messages.at(-1), { role: "tool", content: [
    { type: "tool-result", id: "find", name: "find_workspace_tools", output: JSON.stringify({ available: ["office_sheet_read"] }) },
  ] });
  assert.doesNotMatch(JSON.stringify(asked), /mail_draft_save|private draft/);
  assert.deepEqual(after, ["office.sheet.read:ok"]);
  await provider.start(task, [other, sheetRead], hooks).done;
  assert.deepEqual(asked[3].tools?.map(tool => tool.name), ["find_workspace_tools"]);
});

test("tool discovery cannot add a capability or turn a denied write into an allowed one", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "missing", name: "find_workspace_tools", input: { query: "admin.setting.change" } }] },
    { toolCalls: [{ id: "find", name: "find_workspace_tools", input: { query: "office_sheet_write" } }] },
    { toolCalls: [{ id: "write", name: "office_sheet_write", input: { id: "file" } }] },
    { text: "Access refused." },
  ]);
  const checked: string[] = [];
  const { hooks } = recorder(tool => {
    checked.push(tool.capability);
    return { allow: false, outcome: "refused", reason: "Access refused." };
  });
  const write: AgentTool = {
    ...sheetRead, name: "office_sheet_write", capability: "office.sheet.write", effect: "write", description: "Changes spreadsheet cells.",
    async execute() { assert.fail("A refused tool must not execute"); },
  };
  await piProvider(models).start({ system: "S", history: [], prompt: "Update", use: "copilot.chat", maxTurns: 4, context, initialTools: [] }, [write], hooks).done;
  assert.deepEqual(asked[1].tools?.map(tool => tool.name), ["find_workspace_tools"]);
  assert.deepEqual(checked, ["office.sheet.write"]);
  assert.match(JSON.stringify(asked[3].messages.at(-1)), /Access refused/);
});

test("a large catalog stays local across keyword searches and an exact lookup past tool 128", async () => {
  const tools = Array.from({ length: 150 }, (_, i) => ({
    ...sheetRead, name: "stock_item_" + i, capability: "stock.item." + i, description: "Inventory quantities",
  }));
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "all", name: "find_workspace_tools", input: { query: "inventory" } }] },
    { toolCalls: [{ id: "last", name: "find_workspace_tools", input: { query: "stock.item.149" } }] },
    { text: "Ready." },
  ]);
  const { hooks, after } = recorder();
  const run = await piProvider(models).start({
    system: "S", history: [], prompt: "Check stock", use: "copilot.chat", maxTurns: 3, context, initialTools: [],
  }, tools, hooks).done;
  assert.equal(run.state, "done");
  assert.deepEqual(asked.map(request => request.tools?.length), [1, 12, 2]);
  assert.deepEqual(asked[2].tools?.map(tool => tool.name), ["stock_item_149", "find_workspace_tools"]);
  assert.deepEqual(after, []);
});

test("a local lookup alongside one verified read preserves its value without hiding a second operation", async () => {
  const search: AgentTool = {
    ...sheetRead, name: "drive_file_search", capability: "drive.file.search",
    execute: async () => ({ text: "record", isError: false, readback: "Contract-42" }),
  };
  for (const single of [true, false]) {
    const { models, asked } = scriptedModels([
      { toolCalls: [
        { id: "lookup", name: "find_workspace_tools", input: { query: "drive_file_search" } },
        { id: "first", name: search.name, input: { id: "a" } },
        ...(single ? [] : [{ id: "second", name: search.name, input: { id: "b" } }]),
      ] },
      { text: "Two records." },
    ]);
    const { hooks, after } = recorder();
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Read the filename", use: "copilot.chat", maxTurns: 3, context, initialTools: [],
    }, [search], hooks).done;
    assert.equal(result.state, "done");
    assert.equal(result.answer, single ? "Contract-42" : "Two records.");
    assert.equal(after.length, single ? 1 : 2);
    assert.equal(asked.length, single ? 1 : 2);
  }
});

test("direct duplicate searches cannot race for a single source in a verified plan", async () => {
  const { models } = scriptedModels([
    { toolCalls: ["Budget", "Expenses"].map(query => ({ id: query, name: "drive_file_search", input: { query } })) },
  ]);
  const { hooks, after } = recorder();
  const tools = ["drive_file_search", "chat_message_search"].map(name => ({
    ...sheetRead, name, capability: name.replaceAll("_", "."),
  }));
  const run = await piProvider(models).start({
    system: "S", history: [], prompt: "Search files and chat", use: "copilot.chat", maxTurns: 2, context,
    searchReadback: () => undefined,
  }, tools, hooks).done;
  assert.equal(run.state, "failed");
  assert.deepEqual(after, []);
});

test("a search plan overlaps independent reads after the gates and publishes only the verified result", async () => {
  const sources = ["drive_file_search", "chat_message_search"];
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "plan", name: "search_workspace_sources", input: { query: "Budget", sources } }] },
  ]);
  const { hooks, after } = recorder();
  let active = 0;
  let peak = 0;
  const tools: AgentTool[] = sources.map(name => ({
    ...sheetRead, name, capability: name.replaceAll("_", "."),
    input: { type: "object", properties: { query: { type: "string" } } },
    async execute() {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { text: "Authorized", isError: false };
    },
  }));
  const run = await piProvider(models).start({
    system: "S", history: [], prompt: "Search files and chat", use: "copilot.chat", maxTurns: 2, context,
    searchReadback: () => after.length === 2 ? "Checked" : undefined,
  }, tools, hooks).done;
  assert.equal(peak, 2);
  assert.equal(run.answer, "Checked");
  assert.equal(asked.length, 1);
});

test("file searches in Chinese and English load only the eligible Drive operation", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "lookup", name: "find_workspace_tools", input: { query: "文件搜索" } }] },
    { toolCalls: [{ id: "again", name: "find_workspace_tools", input: { query: "file search" } }] },
    { text: "Ready." },
  ]);
  const tools = [
    { ...sheetRead, name: "drive_file_search", capability: "drive.file.search" },
    { ...sheetRead, name: "chat_message_search", capability: "chat.message.search" },
  ];
  await piProvider(models).start({
    system: "S", history: [], prompt: "Locate my contract", use: "copilot.chat", maxTurns: 3, context, initialTools: [],
  }, tools, recorder().hooks).done;
  assert.deepEqual(asked[1].tools?.map(tool => tool.name), ["drive_file_search", "find_workspace_tools"]);
  assert.deepEqual(asked[2].tools, asked[1].tools);
});

test("outside failures cannot publish a guess or turn the upstream diagnostic into model evidence", async () => {
  for (const name of ["inventory", "call_workspace_tool"]) {
    const { models, asked } = scriptedModels([
      { text: "The value is 99.", toolCalls: [{ id: "c1", name, input: { id: "f1" } }] },
      { text: "The value is 123." },
    ]);
    const { hooks, events } = recorder();
    const tool: AgentTool = {
      ...sheetRead, name, capability: "automation.connection.read",
      execute: async () => ({ text: "Unavailable", isError: true, ...(name === "inventory" && { incompleteSource: true as const }) }),
    };
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Check inventory", use: "copilot.chat", maxTurns: 3, context,
    }, [tool], hooks).done;
    assert.equal(result.state, "failed");
    assert.equal(result.answer, "");
    assert.equal(events.some(event => event.type.startsWith("text.")), false);
    assert.equal(asked.length, 1);
  }
});

test("a search readback with newly acquired evidence reauthorizes before publication", async () => {
  for (const revoked of [false, true]) {
    const { models } = scriptedModels([{ toolCalls: [{ id: "lookup", name: sheetRead.name, input: { id: "book" } }] }]);
    let ready = false;
    let checked = false;
    const tool: AgentTool = { ...sheetRead, execute: async () => {
      ready = true;
      return { text: "data", isError: false };
    } };
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Find notes", use: "copilot.chat", maxTurns: 3, context,
      searchReadback: () => ready ? "verified" : undefined,
      get authorizeSources() {
        return ready ? async () => {
          checked = true;
          if (revoked) throw new Error("revoked");
        } : undefined;
      },
    }, [tool], recorder().hooks).done;
    assert.ok(checked);
    assert.equal(result.state, revoked ? "failed" : "done");
    assert.equal(result.answer, revoked ? "" : "verified");
  }
});

test("rich conversations keep discovery and fit the input budget after a tool result", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "read", name: "sheet_0", input: { id: "report" } }] },
    { text: "Ready" },
  ]);
  const tools = Array.from({ length: 5 }, (_, i) => ({
    ...sheetRead, name: "sheet_" + i, description: "A".repeat(2800),
  }));
  await piProvider(models).start({
    context, use: "copilot.chat", system: "S".repeat(23_000), history: [], prompt: "Show this report.",
    maxTurns: 2, initialTools: tools.map(tool => tool.name),
  }, tools, recorder().hooks).done;
  assert.equal(asked.length, 2);
  for (const request of asked) {
    assert.ok(requestCost(request) <= 12_288);
    assert.ok(request.tools?.some(tool => tool.name === "find_workspace_tools"));
  }
  assert.ok(asked[0].tools?.some(tool => tool.name === "sheet_0"));
});

test("schema paging skips a tool that cannot fit and keeps the next scoped operation reachable", async () => {
  const { models, asked } = scriptedModels([
    { toolCalls: [{ id: "find", name: "find_workspace_tools", input: { query: "*" } }] },
    { toolCalls: [{ id: "continue", name: "find_workspace_tools", input: { query: "*", offset: 1 } }] },
    { text: "Done" },
  ]);
  const tools = Array.from({ length: 70 }, (_, index) => ({
    ...sheetRead, name: "scoped_" + index, capability: "automation.connection.read",
    description: "A".repeat(index ? 10500 : 21000),
  }));
  await piProvider(models).start({ system: "S", history: [], prompt: "Search the selected account", use: "copilot.chat",
    maxTurns: 3, context, initialTools: [] }, tools, recorder().hooks).done;
  for (const [index, expected] of ["scoped_1", "scoped_2"].entries()) {
    assert.deepEqual(asked[index + 1].tools?.map(tool => tool.name), [expected, "find_workspace_tools"]);
    assert.doesNotMatch(JSON.stringify(asked[index + 1].messages), /scoped_0"/);
  }
});

test("only an authorized link from the result reaches an exact URL answer", async () => {
  const url = "https://example.org/article";
  for (const allowed of [true, false]) {
    const { models } = scriptedModels([{ text: "The matching article is " + url }]);
    const { hooks } = recorder();
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Give only the URL.", use: "copilot.chat", maxTurns: 2, context,
      linkEvidence: new Set([allowed ? url : "https://example.org/other"]),
    }, [], hooks).done;
    assert.equal(result.state, allowed ? "done" : "failed");
    assert.equal(result.answer, allowed ? url : "");
  }
});

test("an exact outside URL without a read has no speculative text events", async () => {
  const { models } = scriptedModels([{ text: "https://example.org/guess" }]);
  const { hooks, events } = recorder();
  const result = await piProvider(models).start({
    system: "S", history: [], prompt: "Find an article. Return only its exact URL.", use: "copilot.chat", maxTurns: 2, context,
    linkEvidence: new Set<string>(),
  }, [], hooks).done;
  assert.equal(result.state, "failed");
  assert.equal(result.answer, "");
  assert.equal(events.some(event => event.type === "text.delta" || event.type === "text.done"), false);
});

test("an explicit workbook and cell need one authorized matching value and never a guess", async () => {
  for (const [id, range, row, expected] of [
    ["ledger", "D2", { values: [[0]], range: "D2:D2" }, "0"],
    ["other", "D2", { values: [[17]] }, ""],
    ["ledger", "D3", { values: [[17]] }, ""],
    ["ledger", "D2", { values: [[17]], range: "D4" }, ""],
    ["ledger", "D2", { values: [[17]], truncated: true }, ""],
    ["ledger", "D2", { values: [[17]], requiresDetailReview: true }, ""],
    ["ledger", "D2", { values: [[17]], nextCursor: "next" }, ""],
    ["ledger", "D2", { values: [[17]], failed: true }, ""],
    ["ledger", "D2", { values: [[17, 3]] }, ""],
  ] as const) {
    const { models, asked } = scriptedModels([
      { toolCalls: [{ id: "read", name: sheetRead.name, input: { id, range } }] },
      { text: "Invented value." },
    ]);
    const tool: AgentTool = { ...sheetRead, execute: async () => ({ text: JSON.stringify(row), isError: false }) };
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Read D2 from workbook id ledger. Give only the value.", use: "copilot.chat", maxTurns: 3, context,
    }, [tool], recorder().hooks).done;
    assert.equal(result.answer, expected);
    assert.equal(result.state, expected ? "done" : "failed");
    if (expected) assert.equal(asked.length, 1);
  }
});

test("only a receipt for the dispatched linked flow ends its turn without another model request", async () => {
  for (const receipt of ["dispatch", "unrelated"]) {
    const flow: AgentTool = {
      name: "automation_flow_run", capability: "automation.flow.run", effect: "none", description: "Dispatch.",
      input: { type: "object", properties: { mode: { type: "string" }, input: { type: "object" }, id: { type: "string" }, manualRevision: { type: "number" } } },
      execute: async () => ({ text: "queued", isError: false }),
    };
    const { models, asked } = scriptedModels([{ toolCalls: [{ id: "dispatch", name: flow.name, input: { mode: "live" } }] }]);
    const { hooks, after } = recorder();
    await piProvider(models).start({
      system: "S", history: [], prompt: "Send the digest.", use: "copilot.chat", maxTurns: 3, context,
      linkedFlow: { id: "digest", revision: 5 }, flowQueued: call => call === receipt,
    }, [flow], hooks).done;
    assert.deepEqual(after, ["automation.flow.run:ok"]);
    assert.equal(asked.length, receipt === "dispatch" ? 1 : 2);
  }
});

test("the gate and search receive exactly the same scoped arguments", async () => {
  const seen: unknown[] = [];
  const tool: AgentTool = {
    ...sheetRead, name: "index__search", capability: "automation.connection.read",
    input: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    execute: async (_id, args) => { seen.push(args); return { text: "ok", isError: false }; },
  };
  const { models } = scriptedModels([{ toolCalls: [{ id: "read", name: tool.name, input: { query: "project" } }] }, { text: "Done" }]);
  const { hooks } = recorder((_tool, input) => { seen.push(input); return { allow: true }; });
  const scoped = { query: "site:atlas.example project" };
  await piProvider(models).start({
    system: "S", history: [], prompt: "Search Atlas.", use: "copilot.chat", maxTurns: 2, context,
    prepareSearch: (name, args) => name === tool.name ? scoped : args,
  }, [tool], hooks).done;
  assert.deepEqual(seen, [scoped, scoped]);
});

test("a numeric lookup suppresses unverified streamed values and rechecks access", async () => {
  for (const answer of ["4", "24", "denied"]) {
    const { models } = scriptedModels([{ text: answer === "denied" ? "4" : answer }]);
    const { hooks, events } = recorder();
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "How many?", use: "copilot.chat", maxTurns: 2, context,
      verifyNumber: value => value === "4" ? value : undefined,
      authorizeSources: async () => { if (answer === "denied") throw new Error("Revoked"); },
    }, [], hooks).done;
    assert.equal(result.answer, answer === "4" ? "4" : "");
    assert.equal(events.filter(event => event.type === "text.done").length, Number(answer === "4"));
  }
});

test("a verified page is published once and only after the last access check", async () => {
  const url = "https://atlas.example/maps";
  for (const allowed of [true, false]) {
    const tool: AgentTool = {
      ...sheetRead, name: "atlas__web_search", capability: "automation.connection.read",
      execute: async () => ({ text: url, isError: false, readback: url }),
    };
    const { models, asked } = scriptedModels([{ toolCalls: [{ id: "search", name: tool.name, input: { id: "maps" } }] }]);
    const { hooks, events } = recorder();
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Find maps.", use: "copilot.chat", maxTurns: 3, context,
      linkEvidence: new Set([url]), authorizeSources: async () => { if (!allowed && asked.length) throw new Error("Access revoked"); },
    }, [tool], hooks).done;
    assert.equal(asked.length, 1);
    assert.equal(result.answer, allowed ? url : "");
    assert.equal(events.filter(event => event.type === "text.done").length, allowed ? 1 : 0);
  }
});

test("a common history quote does not stream or publish details invented around it", async () => {
  const historyTopic = "Customer renewals for March.";
  for (const selected of [true, false]) {
    const { models } = scriptedModels([{ text: (selected ? historyTopic : "") + " Revenue doubled." }]);
    const { hooks, events } = recorder();
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Summarize the above.", use: "copilot.chat", maxTurns: 2, context, historyTopic,
    }, [], hooks).done;
    assert.equal(result.answer, selected ? historyTopic : "");
    assert.equal(result.state, selected ? "done" : "failed");
    assert.doesNotMatch(JSON.stringify(events), /doubled/);
  }
});

test("bound inspection arguments stay in the gate and conflicting revisions cannot dispatch", async () => {
  for (const revision of [5, 6]) {
    const get: AgentTool = {
      ...sheetRead, name: "automation_flow_get", capability: "automation.flow.get",
      input: { type: "object", properties: { id: { type: "string" }, revision: { type: "number" } } },
      execute: async () => ({ text: "definition", isError: false }),
    };
    const run: AgentTool = {
      ...get, name: "automation_flow_run", capability: "automation.flow.run",
      input: { type: "object", additionalProperties: false, properties: {
        mode: { type: "string" }, id: { type: "string" }, manualRevision: { type: "integer" },
      } },
    };
    const { models, asked } = scriptedModels([
      { toolCalls: [{ id: "inspect", name: get.name, input: {} }] },
      { toolCalls: [{ id: "dispatch", name: run.name, input: { mode: "live", revision } }] },
    ]);
    const seen: unknown[] = [];
    const { hooks } = recorder((_tool, input) => { seen.push(input); return { allow: true }; });
    await piProvider(models).start({
      system: "S", history: [], prompt: "Send now.", use: "copilot.chat", maxTurns: 3, context,
      linkedFlow: { id: "digest", revision: 5, dispatch: true }, flowQueued: () => true,
    }, [get, run], hooks).done;
    assert.doesNotMatch(JSON.stringify(asked[1].messages), /digest|revision/);
    assert.deepEqual(seen, [{ id: "digest", revision: 5 }, ...(revision === 5 ? [{ id: "digest", mode: "live", manualRevision: 5 }] : [])]);
  }
});

test("a bound dispatch can reconsider inspection alone but never retry a failed or attempted action", async () => {
  for (const first of ["inspect", "denied", "attempt", "preview"]) {
    const get: AgentTool = {
      ...sheetRead, name: "automation_flow_get", capability: "automation.flow.get",
      input: { type: "object", properties: { id: { type: "string" }, revision: { type: "number" } } },
      execute: async () => ({ text: "definition", isError: first === "denied" }),
    };
    const run: AgentTool = {
      ...get, name: "automation_flow_run", capability: "automation.flow.run",
      input: { type: "object", properties: { mode: { type: "string" }, input: { type: "object" }, id: { type: "string" }, manualRevision: { type: "number" } } },
      execute: async () => ({ text: "receipt", isError: first === "attempt" }),
    };
    const dispatch = { id: "dispatch", name: run.name, input: { mode: "live" } };
    const { models, asked } = scriptedModels([
      { toolCalls: [first === "attempt" ? dispatch : { id: "read", name: get.name, input: {} }] },
      { text: "Ready." }, { toolCalls: [dispatch] },
    ]);
    const { hooks, after } = recorder();
    await piProvider(models).start({
      system: "S", history: [], prompt: "Send now.", use: "copilot.chat", maxTurns: 4, context,
      linkedFlow: { id: "digest", revision: 5, dispatch: first !== "preview" },
      flowQueued: () => first === "inspect",
    }, [get, run], hooks).done;
    assert.equal(asked.length, first === "inspect" ? 3 : 2);
    assert.equal(after.filter(item => item.startsWith("automation.flow.run:")).length, Number(first === "attempt" || first === "inspect"));
  }
});

test("two proposed dispatches in a single turn fail in the caller's language before either write", async () => {
  for (const uiLocale of ["en-US", "zh-CN"] as const) {
    const { models } = scriptedModels([{ toolCalls: ["one", "two"].map(id => ({ id, name: "automation_flow_run", input: { mode: "live" } })) }]);
    const { hooks, after } = recorder();
    const result = await piProvider(models).start({
      system: "S", history: [], prompt: "Send now.", use: "copilot.chat", maxTurns: 3,
      context: { ...context, localization: { ...productLocalization, uiLocale } },
      linkedFlow: { id: "weekly", revision: 2, dispatch: true },
    }, [{ ...sheetRead, name: "automation_flow_run", capability: "automation.flow.run" }], hooks).done;
    assert.equal(result.state, "failed");
    assert.match(result.error ?? "", uiLocale === "en-US" ? /The flow did not start/ : /流程未启动/);
    assert.deepEqual(after, []);
  }
});
