import type { ExecutionContext } from "@open-workspace/core/context";
import type { SkillScope } from "@open-workspace/core/skills";
import { token } from "./module.ts";

/*
 * The skills a person turned on, for a module that applies them in work done as that person (WSA-006, FLW-016): a
 * flow's Ask step applies the skills its owner chose. Copilot keeps the skills and provides this; the module that
 * applies them neither reads Copilot's data nor knows the files module. A skill is instructions and nothing else: it
 * is given to a model as the owner's own words and opens nothing.
 */

/** A skill ready to apply: its name and its instructions, as its person keeps them now. */
export interface AppliedSkill { id: string; name: string; description: string; instructions: string; scope: SkillScope }

/** A skill that cannot be applied, with why: gone, not the caller's, off, or switched off by the organization. */
export interface RefusedSkill { id: string; name?: string; reason: string }

export interface Skills {
  /**
   * The skills among `ids` that the context's person has turned on and the organization lets them use, read now, in
   * the order given; each other one is refused with why. Nothing is applied that the person could not turn on.
   */
  applicable(context: ExecutionContext, ids: readonly string[]): Promise<{ applied: AppliedSkill[]; refused: RefusedSkill[] }>;
}

export const SKILLS = token<Skills>("copilot.skills", "the skills a person turned on, for work done as them");
