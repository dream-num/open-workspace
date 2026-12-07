import type { ExecutionContext } from "@open-workspace/core/context";
import type { AgentSkillRole, RoleSkillSummary, SkillScope } from "@open-workspace/core/skills";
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

/** A resolved built-in or organization-published skill for hosting a meeting or managing a space (AX4; AGH-020, AGH-021). */
export interface ResolvedRoleSkill {
  id: string;
  name: string;
  slug: string;
  description: string;
  instructions: string;
  source: "workspace" | "organization";
  role: AgentSkillRole;
}

/** Snapshot of one organization-published skill for AI configuration release versioning & rollback (Part M.3). */
export interface OrganizationSkillSnapshot {
  id: string;
  name: string;
  description: string;
  instructions: string;
  role?: AgentSkillRole;
  roleDefault?: boolean;
  publishedFrom?: string;
  updatedAt: number;
}

export interface Skills {
  /**
   * The skills among `ids` that the context's person has turned on and the organization lets them use, read now, in
   * the order given; each other one is refused with why. Nothing is applied that the person could not turn on.
   */
  applicable(context: ExecutionContext, ids: readonly string[]): Promise<{ applied: AppliedSkill[]; refused: RefusedSkill[] }>;
  /**
   * Resolves the skill an appointed agent uses for `role` (`host` or `spaceAgent`) in `workspace` (AGH-020, AGH-021).
   * - When `skillId` is named, resolves only a selectable skill for that role in `workspace` (never another organization's).
   * - When `skillId` is omitted, returns the organization's default published version if one exists, otherwise the shipped skill.
   */
  forRole?(workspace: string, role: AgentSkillRole, skillId?: string): Promise<ResolvedRoleSkill | undefined>;
  /** Lists the selectable skills for `role` in `workspace` (organization-published versions when any exist, otherwise the shipped skill). */
  roleOptions?(workspace: string, role: AgentSkillRole): Promise<RoleSkillSummary[]>;
  /** Lists all organization-published skills in `workspace` for AI release snapshotting (Part M.3). */
  listOrganizationSkills?(workspace: string): Promise<OrganizationSkillSnapshot[]>;
  /** Atomically restores organization-published skills in `workspace` from an AI release snapshot (Part M.3). */
  restoreOrganizationSkills?(workspace: string, skills: readonly OrganizationSkillSnapshot[], actorId: string): Promise<void>;
}

export const SKILLS = token<Skills>("copilot.skills", "the skills a person turned on, for work done as them");
