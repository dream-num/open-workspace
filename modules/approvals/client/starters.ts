import type { ApprovalChainNode, ApprovalStarterTemplate } from "@open-workspace/core/approvals";

/** Translate the built-in example before copying it into a draft. Saved templates belong to their authors. */
export function localizeStarter(source: ApprovalStarterTemplate, t: (id: string) => string) {
  const starter = structuredClone(source);
  const text = (path: string, original: string) => {
    const key = `approvals.starter.${starter.slug}.${path}`;
    const value = t(key);
    return value === key ? original : value;
  };
  starter.name = text("name", starter.name);
  starter.description = text("description", starter.description);
  for (const field of starter.formSchema.fields) {
    const key = `field.${field.id}`;
    field.label = text(key, field.label);
    if (field.placeholder) field.placeholder = text(`${key}.placeholder`, field.placeholder);
    if (field.description) field.description = text(`${key}.description`, field.description);
    for (const column of field.columns ?? []) column.label = text(`${key}.column.${column.id}`, column.label);
    // ISO currency codes are values used in calculations, even in a translated starter.
    if (field.options && field.id !== starter.formSchema.currencyFieldId) {
      field.options = field.options.map((option, index) =>
        typeof option === "string" ? text(`${key}.option.${index}`, option) : option,
      );
    }
  }
  function translateNodes(nodes: ApprovalChainNode[]) {
    for (const node of nodes) {
      if (node.label) node.label = text(`node.${node.id}`, node.label);
      if (node.kind !== "branch") continue;
      for (const branch of node.branches) {
        branch.label = text(`branch.${branch.id}`, branch.label);
        translateNodes(branch.steps);
      }
      translateNodes(node.defaultSteps);
    }
  }
  translateNodes(starter.chainSpec.nodes);
  return starter;
}
