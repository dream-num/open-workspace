import type { SetupView } from "@open-workspace/core/setup";

export const checklistHeaders = ["Setup step", "State", "Waiting for"];

export function checklistRows({ steps }: SetupView): string[][] {
  const titles = new Map(steps.map(step => [step.id, step.title]));
  return [checklistHeaders, ...steps.filter(step => step.state === "todo" || step.state === "later").map(step =>
    [step.title, step.state, step.waitingFor.flatMap(id => titles.has(id) ? [titles.get(id)!] : []).join(", ")])];
}
