import { kindById } from "@open-workspace/client-core/apps";
import { BookOpen } from "@open-workspace/client-core/ui/icons";
import { SKILL_KIND } from "@open-workspace/core/skills";

export function SkillIcon({ size }: { size: number }) {
  const Icon = kindById(SKILL_KIND)?.icon ?? BookOpen;
  return <Icon size={size} aria-hidden/>;
}

export function SkillChip({ mention }: { mention: string }) {
  const name = mention.slice(1);
  return <span className="cp-skill-token" title={name}><SkillIcon size={16}/><span>{name}</span></span>;
}
