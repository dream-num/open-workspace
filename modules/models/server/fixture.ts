import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { MODELS } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * A module made for the tests alone (`testing: true`): the server has it only when it runs for them. No module declares
 * a use of a model yet, and the models module's acceptance needs one whose feature an administrator turns off (AI-03)
 * and which works with nothing but its kind's default (AI-01). It summarizes a text, embeds texts, and declares a use
 * of speech recognition for voice input (V1).
 */

const definition = (id: string, description: string, input: CapabilityDefinition["input"], output: CapabilityDefinition["output"]): CapabilityDefinition => ({
  id, version: 1, module: "modelsfixture", kind: "command", effect: "external", idempotent: false, execution: "inline",
  acts: { act: "call_paid", resource: "models.use", reaches: ["outside"] },
  channels: ["http", "mcp", "cli", "automation"], openWorld: true, requires: { scopes: ["write"] }, description, input, output,
});

export const modelsFixture: ServerModule = {
  manifest: {
    id: "modelsfixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [MODELS],
    models: [
      // A person may choose their own model for it, as for Copilot's conversations (A2, AI-06).
      { id: "modelsfixture.summary", kind: "chat", label: "Test summaries", description: "Summarizes a text in a sentence. Declared by the models module's test fixture.", sends: ["typed"], personal: true },
      { id: "modelsfixture.index", kind: "embedding", label: "Test index", description: "Turns texts into vectors. Declared by the models module's test fixture.", priority: "batch", sends: ["files"] },
      // It sends documents, which an organization's policy may keep on its own servers (A2, AI-04).
      { id: "modelsfixture.document", kind: "chat", label: "Test document summaries", description: "Summarizes a document in a sentence. Declared by the models module's test fixture.", sends: ["documents"] },
      // Voice input has no composer of a module's own until Copilot's and Chat's (V2, V3): the tests speak into this use.
      { id: "modelsfixture.voice", kind: "transcription", label: "Test voice input", description: "Turns what a person says into text for a composer. Declared by the models module's test fixture.", sends: ["recordings"] },
    ],
    // One feature proposed ticked, one that runs by itself and one that is not proposed: what the quick set-up shows (AI-01).
    aiFeatures: [
      { id: "modelsfixture.summaries", name: "Test summaries", uses: ["modelsfixture.summary"], runs: "asked", proposed: true,
        description: "Summarizes a text a person gives. Declared by the models module's test fixture." },
      { id: "modelsfixture.indexing", name: "Test indexing", uses: ["modelsfixture.index"], runs: "itself",
        description: "Turns texts into vectors in the background. Declared by the models module's test fixture." },
      { id: "modelsfixture.dictation", name: "Test voice input", uses: ["modelsfixture.voice"], runs: "asked",
        description: "Turns what a person says into text. Declared by the models module's test fixture." },
      { id: "modelsfixture.documents", name: "Test document summaries", uses: ["modelsfixture.document"], runs: "asked",
        description: "Summarizes a document a person gives. Declared by the models module's test fixture." },
    ],
  },
  start(_context, services) {
    const models = services.get(MODELS);
    return {
      capabilities: [{
        definition: definition("modelsfixture.text.summarize", "Summarizes a text in one sentence with the model the organization chose for test summaries. A fixture of the tests.",
          {
            type: "object", required: ["text"], additionalProperties: false,
            properties: { text: { type: "string", minLength: 1 }, stream: { type: "boolean" }, priority: { enum: ["interactive", "batch"], description: "Whether someone waits for it, or it is background work." } },
          },
          { type: "object", required: ["summary"], properties: { summary: { type: "string" }, pieces: { type: "integer" }, notices: { type: "array", items: { type: "string" } } } }),
        // Not offered where the organization turned the use off, or no model serves it (AI-03).
        availability: (context) => models.available("modelsfixture.summary", context),
        async run(input, context) {
          const { text, stream, priority } = input as { text: string; stream?: boolean; priority?: "interactive" | "batch" };
          let pieces = 0;
          const answer = await models.generate({
            use: "modelsfixture.summary", messages: [{ role: "system", content: "Summarize the text in one sentence." }, { role: "user", content: text }],
            ...(stream ? { onText: () => { pieces += 1; } } : {}), ...(priority ? { priority } : {}),
          }, context);
          return { summary: answer.text, ...(stream ? { pieces } : {}), ...(answer.notices?.length ? { notices: answer.notices } : {}) };
        },
      }, {
        definition: definition("modelsfixture.document.summarize", "Summarizes a document's text in one sentence with the model the organization chose for test document summaries, which sends documents. A fixture of the tests.",
          { type: "object", required: ["text"], additionalProperties: false, properties: { text: { type: "string", minLength: 1 } } },
          { type: "object", required: ["summary"], properties: { summary: { type: "string" } } }),
        // No availability of its own: it stands for a module that calls a model inside its work, as Copilot's runs
        // and flows do, so that a refusal comes from the call itself, with its reason and its record (A2).
        async run(input, context) {
          const answer = await models.generate({
            use: "modelsfixture.document", messages: [{ role: "system", content: "Summarize the document in one sentence." }, { role: "user", content: (input as { text: string }).text }],
          }, context);
          return { summary: answer.text };
        },
      }, {
        definition: definition("modelsfixture.text.embed", "Turns texts into vectors with the model the organization chose for the test index. A fixture of the tests.",
          { type: "object", required: ["texts"], additionalProperties: false, properties: { texts: { type: "array", items: { type: "string" }, minItems: 1 } } },
          { type: "object", required: ["vectors"], properties: { vectors: { type: "array", items: { type: "array", items: { type: "number" } } } } }),
        availability: (context) => models.available("modelsfixture.index", context),
        run: async (input, context) => ({ vectors: (await models.embed({ use: "modelsfixture.index", values: (input as { texts: string[] }).texts }, context)).embeddings }),
      }],
    };
  },
};
