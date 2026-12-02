import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";

/** An explicit request to build a personal Flow, spoken in Meet or typed to the private secretary. */
export function flowProposal(prompt: string) {
  const workflow = /\b(?:workflows?|flows?|automations?)\b|工作流|工作流程|自[动動]化/iu;
  const build = /\b(?:build|create|draft|make|design|set up)\b|建[立设設]?|创[建设]|創[建設]|起草|[设設][计計置]|生成|编排|編排/iu;
  if (!(workflow.test(prompt) && build.test(prompt))) return;

  let definition: object | undefined;
  let saved: string | undefined;
  const draft = "automation.flow.draft", create = "automation.flow.create";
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
      if (id === create && "enabled" in output && output.enabled === false && "id" in output && typeof output.id === "string") {
        saved = output.id;
        return { workspace, type: "automation.flow", id: saved };
      }
    },
  };
}
