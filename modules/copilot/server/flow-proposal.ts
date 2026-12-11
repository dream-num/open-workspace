import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";

const create = "automation.flow.create";

/** The same saved draft can be previewed from the assistant panel or the private conversation. */
export function savedFlow(id: string, output: unknown, workspace: string): ResourceRef | undefined {
  if (id === create && output && typeof output === "object" && "enabled" in output && output.enabled === false
    && "id" in output && typeof output.id === "string") return { workspace, type: "automation.flow", id: output.id };
}

/** An explicit request to build a personal Flow, spoken in Meet or typed to the private secretary. */
export function flowProposal(prompt: string) {
  const workflow = /\b(?:workflows?|flows?|automations?)\b|工作流|工作流程|自[动動]化/iu;
  const build = /\b(?:build|create|draft|make|design|set up)\b|建[立设設]?|创[建设]|創[建設]|起草|[设設][计計置]|生成|编排|編排/iu;
  // Conversational verbs can also request a document or message about automation.
  const makeFlow = /[做搭写寫](?:一?[个個]|一[套条條])(?:[^，。！？、,!?\n]{1,32}的)?(?:工作流程?|自[动動]化(?:流程)?|flow|workflow)(?=$|[，。！？、,!?\s])/iu;
  if (!(workflow.test(prompt) && (build.test(prompt) || makeFlow.test(prompt)))) return;

  let definition: object | undefined;
  let saved: string | undefined;
  const draft = "automation.flow.draft";
  return {
    allows: (entry: CatalogEntry) => entry.id === draft || entry.id === create,
    save: create,
    saveTool: {
      description: "Save the last proposed Flow as an inactive draft in this employee's Drive for them to preview. The employee decides when to enable it.",
      input: { type: "object", properties: {}, additionalProperties: false },
    },
    input(id: string) {
      if (id === draft) return { description: prompt };
      if (id !== create || !definition || saved) throw new WorkspaceError("precondition_failed", "Draft one Flow before saving it for preview.");
      return { definition };
    },
    record(id: string, output: unknown, workspace: string): ResourceRef | undefined {
      if (!output || typeof output !== "object") return;
      if (id === draft && "definition" in output && output.definition && typeof output.definition === "object") definition = output.definition;
      const ref = savedFlow(id, output, workspace);
      if (ref) saved = ref.id;
      return ref;
    },
  };
}
