import type { FormAnswers, FormBranchTarget, FormDefinition, FormQuestion, FormSection } from "./types.ts";

/*
 * Deterministic multi-page section branching simulator (BP56 C.2, Part F #5).
 * Runs identically on client (step-by-step navigation) and server (authoritative submission validation).
 *
 * Rules:
 * - Sections are ordered by `section.order` (ties broken by array index).
 * - Starting from `orderedSections[0]`, each visited section evaluates its branching choice questions
 *   (`multiple_choice` / `dropdown` whose selected option declares a `branch` target).
 * - If a choice question on the current section selects an option with a `branch`, that target controls the
 *   next step (`continue`, `goto:<sectionId>`, or `submit`). Otherwise `section.nextAction` applies.
 * - Cycles are detected and rejected so no path can loop indefinitely.
 * - Server validation compares the submitted answers against `reachableQuestionIds`:
 *   - Missing required questions on ANY reachable section => REFUSED.
 *   - Non-empty answers on ANY skipped/unreachable section => REFUSED.
 */

export interface BranchSimulationResult {
  visitedSectionIds: string[];
  reachableQuestionIds: Set<string>;
  completed: boolean;
  cycleDetected: boolean;
}

export function orderedSectionsOf(sections: readonly FormSection[]): FormSection[] {
  return [...sections].sort((a, b) => a.order - b.order);
}

export function nextSectionFrom(
  ordered: readonly FormSection[],
  currentIndex: number,
  sectionQuestions: readonly FormQuestion[],
  answers: FormAnswers,
): { action: "next" | "submit"; nextIndex?: number } {
  const current = ordered[currentIndex];
  let chosenTarget: FormBranchTarget | undefined;

  // Inspect choice questions in display order; the last answered question with an explicit option branch wins.
  const sortedQuestions = [...sectionQuestions].sort((a, b) => a.order - b.order);
  for (const q of sortedQuestions) {
    if ((q.type !== "multiple_choice" && q.type !== "dropdown") || !q.options?.length) continue;
    const raw = answers[q.id];
    if (typeof raw !== "string" || !raw.trim()) continue;
    const selected = q.options.find((opt) => opt.label === raw.trim() || opt.id === raw.trim());
    if (selected?.branch) {
      chosenTarget = selected.branch;
    }
  }

  const target = chosenTarget ?? current.nextAction ?? { kind: "continue" as const };
  if (target.kind === "submit") {
    return { action: "submit" };
  }
  if (target.kind === "goto") {
    const idx = ordered.findIndex((s) => s.id === target.sectionId);
    if (idx < 0) return { action: "submit" };
    return { action: "next", nextIndex: idx };
  }
  // continue
  if (currentIndex + 1 >= ordered.length) {
    return { action: "submit" };
  }
  return { action: "next", nextIndex: currentIndex + 1 };
}

/**
 * Simulates the respondent's exact section traversal from section 0 to submission,
 * returning all visited section IDs and reachable question IDs.
 */
export function evaluateFormPath(
  form: Pick<FormDefinition, "sections" | "questions">,
  answers: FormAnswers,
): BranchSimulationResult {
  const ordered = orderedSectionsOf(form.sections);
  if (ordered.length === 0) {
    return { visitedSectionIds: [], reachableQuestionIds: new Set(), completed: true, cycleDetected: false };
  }

  const questionsBySection = new Map<string, FormQuestion[]>();
  for (const q of form.questions) {
    const list = questionsBySection.get(q.sectionId) ?? [];
    list.push(q);
    questionsBySection.set(q.sectionId, list);
  }

  const visitedSectionIds: string[] = [];
  const visitedSet = new Set<string>();
  const reachableQuestionIds = new Set<string>();

  let currentIndex = 0;
  let cycleDetected = false;

  for (let steps = 0; steps <= ordered.length; steps++) {
    const section = ordered[currentIndex];
    if (!section) break;
    if (visitedSet.has(section.id)) {
      cycleDetected = true;
      break;
    }
    visitedSet.add(section.id);
    visitedSectionIds.push(section.id);
    const qs = questionsBySection.get(section.id) ?? [];
    for (const q of qs) reachableQuestionIds.add(q.id);

    const step = nextSectionFrom(ordered, currentIndex, qs, answers);
    if (step.action === "submit" || step.nextIndex === undefined) {
      return { visitedSectionIds, reachableQuestionIds, completed: true, cycleDetected: false };
    }
    currentIndex = step.nextIndex;
  }

  return { visitedSectionIds, reachableQuestionIds, completed: !cycleDetected, cycleDetected };
}
