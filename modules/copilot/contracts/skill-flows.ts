/** A reference in SKILL.md carries no authority, input values or flow definition. */
export interface SkillFlow {
  id: string;
  name: string;
  revision: number;
}

/** Keep the skill portable Markdown. Only a trailing list of Studio links belongs to the picker. */
export function writeSkillFlows(body: string, flows: readonly SkillFlow[]): string {
  if (!flows.length) return body;
  const links = flows.map(({ id, name, revision }) => {
    const label = name.replace(/[\r\n]+/g, " ").replace(/[\\[\]<>]/g, "\\$&");
    return `- [${label}](#/flows/f/${id} "Studio flow v${revision}")`;
  });
  return `${body}\n\n${links.join("\n")}`;
}

export function readSkillFlows(instructions: string): { body: string; flows: SkillFlow[] } {
  const start = instructions.lastIndexOf("\n\n");
  const plain = { body: instructions, flows: [] };
  if (start < 0) return plain;
  const flows: SkillFlow[] = [];
  const seen = new Set<string>();
  for (const line of instructions.slice(start + 2).split("\n")) {
    const match = /^- \[((?:\\[\\[\]<>]|[^\\[\]<>])+)\]\(#\/flows\/f\/([\w.~-]+) "Studio flow v([1-9]\d*)"\)$/.exec(line);
    if (!match || seen.has(match[2]) || !Number.isSafeInteger(Number(match[3]))) return plain;
    seen.add(match[2]);
    flows.push({ id: match[2], name: match[1].replace(/\\(.)/g, "$1"), revision: Number(match[3]) });
  }
  return { body: instructions.slice(0, start), flows };
}
