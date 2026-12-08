import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, memberWelcomeSettings, type MemberWelcomeView } from "@open-workspace/core/organization";
import {
  skillCapabilities,
  skillWelcomeDepartmentSetting,
  type WelcomeSkillDepartmentMap,
} from "@open-workspace/core/skills";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Skills } from "@open-workspace/server-core/skills";
import type { OrganizationRepository } from "./repository.ts";

/** Parses and sanitizes `organization.welcomeSkillDepartments` from JSON string or plain map. */
export function parseWelcomeSkillDepartments(raw: unknown): WelcomeSkillDepartmentMap {
  let source: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      source = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const map: WelcomeSkillDepartmentMap = {};
  for (const [skillId, depts] of Object.entries(source as Record<string, unknown>)) {
    const key = skillId.trim();
    if (!key || !Array.isArray(depts)) continue;
    const cleaned = [...new Set(depts.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim()))];
    if (cleaned.length > 0) map[key] = cleaned;
  }
  return map;
}

export const welcomeSettings: ServerConfigDefinition[] = [
  {
    key: memberWelcomeSettings.line,
    version: 1,
    type: "string",
    scopes: ["organization"],
    effect: "live",
    label: "Welcome line for new members",
    description: "A personal line from your organization, displayed as plain text when a member joins.",
  },
  {
    key: memberWelcomeSettings.skills,
    version: 1,
    type: "list",
    default: [],
    scopes: ["organization"],
    effect: "live",
    label: "Skills for new members",
    description: "IDs of published organization skills to introduce, in display order. A member sees only skills available to them.",
  },
  {
    key: skillWelcomeDepartmentSetting,
    version: 1,
    type: "string",
    default: "{}",
    scopes: ["organization"],
    effect: "live",
    label: "Department-targeted welcome skills",
    description: "JSON object mapping published organization skill IDs to target department ID arrays (for example {\"skill-1\":[\"dept-fin\"]}). Members see mapped skills only when belonging to a target department or its sub-departments; unmapped welcome skills stay visible to everyone.",
    translations: {
      "zh-CN": {
        label: "按部门定向推荐的欢迎技能",
        description: "JSON 对象，将已发布的组织技能 ID 映射到目标部门 ID 数组（例如 {\"skill-1\":[\"dept-fin\"]}）。成员仅在属于指定部门或其子部门时看到该技能；未配置映射的欢迎技能对所有成员可见。",
      },
    },
    normalize(value: ConfigValue) {
      const text = typeof value === "string" ? value.trim() : "";
      if (!text) return "{}";
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new WorkspaceError("invalid_input", `${skillWelcomeDepartmentSetting} must be a valid JSON object mapping skill IDs to department ID arrays.`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new WorkspaceError("invalid_input", `${skillWelcomeDepartmentSetting} must be a JSON object mapping skill IDs to department ID arrays.`);
      }
      const normalized: WelcomeSkillDepartmentMap = {};
      for (const [skillId, depts] of Object.entries(parsed as Record<string, unknown>)) {
        const key = skillId.trim();
        if (!key) continue;
        if (!Array.isArray(depts) || depts.some((entry) => typeof entry !== "string" || !entry.trim())) {
          throw new WorkspaceError("invalid_input", `${skillWelcomeDepartmentSetting}["${key}"] must be an array of non-empty department IDs.`);
        }
        const cleaned = [...new Set((depts as string[]).map((entry) => entry.trim()))];
        if (cleaned.length > 0) normalized[key] = cleaned;
      }
      return JSON.stringify(normalized);
    },
  },
];

type DepartmentLookup = Pick<OrganizationRepository, "memberDepartments" | "departments">;

/**
 * Resolves the organization's welcome line and published skills for the signed-in member.
 * Honors department-targeted welcome skill mappings (`organization.welcomeSkillDepartments`),
 * showing mapped skills only to members in those departments (including sub-departments) or org admins,
 * while unmapped welcome skills remain visible to everyone.
 */
export function memberIntroduction(
  config: ConfigurationService | undefined,
  registry: CapabilityRegistry | undefined,
  skills: () => Skills | undefined,
  repository?: DepartmentLookup,
) {
  return async (context: ExecutionContext): Promise<MemberWelcomeView> => {
    const workspace = context.workspace;
    const place = { organization: workspace };
    const line = (await config?.value<string>(memberWelcomeSettings.line, place))?.trim();
    const view: MemberWelcomeView = { workspace, ...(line && { line }), skills: [] };
    const selected = await config?.value<string[]>(memberWelcomeSettings.skills, place);
    const rawDeptMap = await config?.value<string>(skillWelcomeDepartmentSetting, place).catch(() => undefined);
    const deptMap = parseWelcomeSkillDepartments(rawDeptMap);
    const candidates = [...new Set([...(selected ?? []), ...Object.keys(deptMap)])];
    const service = skills();
    if (!candidates.length || !registry || !service) return view;

    const isAdmin = administers(context.role) || context.scopes.includes("admin");
    const hasTargetedSkills = candidates.some((id) => (deptMap[id]?.length ?? 0) > 0);
    let memberDeptIds: Set<string> | undefined;

    if (!isAdmin && hasTargetedSkills && repository) {
      const assigned = await repository.memberDepartments(workspace, context.actor.id);
      const direct = [
        ...(assigned.primaryDepartmentId ? [assigned.primaryDepartmentId] : []),
        ...assigned.secondaryDepartmentIds,
      ];
      memberDeptIds = new Set(direct);
      if (direct.length > 0) {
        const allDepts = await repository.departments(workspace, { includeArchived: true });
        const byId = new Map(allDepts.map((dept) => [dept.id, dept]));
        for (const deptId of direct) {
          const dept = byId.get(deptId);
          if (!dept) continue;
          for (const ancestorId of ancestorIdsOf(dept.path)) memberDeptIds.add(ancestorId);
        }
      }
    }

    const visible: string[] = [];
    for (const id of candidates) {
      const targetDepts = deptMap[id];
      if (!isAdmin && targetDepts?.length) {
        if (!memberDeptIds || !targetDepts.some((deptId) => memberDeptIds.has(deptId))) continue;
      }
      if (!(await registry.check(skillCapabilities.get, { id }, context)).refusal) visible.push(id);
    }
    if (!visible.length) return view;

    const { applied } = await service.applicable(context, visible);
    view.skills = applied
      .filter((skill) => skill.scope === "organization")
      .map(({ id, name, description }) => ({ id, name, description }));
    return view;
  };
}
