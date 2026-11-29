import type { ExecutionContext } from "@open-workspace/core/context";
import { memberWelcomeSettings, type MemberWelcomeView } from "@open-workspace/core/organization";
import { skillCapabilities } from "@open-workspace/core/skills";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Skills } from "@open-workspace/server-core/skills";

export const welcomeSettings: ServerConfigDefinition[] = [
  { key: memberWelcomeSettings.line, version: 1, type: "string", scopes: ["organization"], effect: "live",
    label: "Welcome line for new members", description: "A personal line from your organization, displayed as plain text when a member joins." },
  { key: memberWelcomeSettings.skills, version: 1, type: "list", default: [], scopes: ["organization"], effect: "live",
    label: "Skills for new members", description: "IDs of published organization skills to introduce, in display order. A member sees only skills available to them." },
];

/** Published skills keep Copilot's existing service, delegation and personal opt-out checks. */
export function memberIntroduction(config: ConfigurationService | undefined, registry: CapabilityRegistry | undefined, skills: () => Skills | undefined) {
  return async (context: ExecutionContext): Promise<MemberWelcomeView> => {
    const workspace = context.workspace, place = { organization: workspace };
    const line = (await config?.value<string>(memberWelcomeSettings.line, place))?.trim();
    const view: MemberWelcomeView = { workspace, ...(line && { line }), skills: [] };
    const selected = await config?.value<string[]>(memberWelcomeSettings.skills, place);
    const service = skills();
    if (!selected?.length || !registry || !service) return view;
    const visible: string[] = [];
    for (const id of new Set(selected)) {
      if (!(await registry.check(skillCapabilities.get, { id }, context)).refusal) visible.push(id);
    }
    const { applied } = await service.applicable(context, visible);
    view.skills = applied.filter(skill => skill.scope === "organization").map(({ id, name, description }) => ({ id, name, description }));
    return view;
  };
}
