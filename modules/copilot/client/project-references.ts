import type { ProjectSelection } from "@open-workspace/copilot-contracts";

export type Mention = { kind: "skill" } | { kind: "project"; projectId: string; linkedSince?: number };
export type PromptToken = Mention & { start: number; end: number };
export interface ProjectReference { projectId: string; linkedSince?: number; start: number; end: number }

export function references(items: readonly ProjectSelection[]): ProjectReference[] {
  return items.flatMap(({ projectId, mentions, linkedSince }) => (mentions ?? []).map(span => ({ projectId, ...(linkedSince && { linkedSince }), ...span }))).sort((a, b) => a.start - b.start);
}

/** Text offsets are UTF-16, just like selectionStart. Only an explicit pick binds a name. */
export function selections(refs: ProjectReference[], text: string): ProjectSelection[] {
  const trim = text.length - text.trimStart().length;
  const groups = new Map<string, ProjectSelection>();
  for (const { projectId, start, end, linkedSince } of [...refs].sort((a, b) => a.start - b.start)) {
    if (text[start] !== "@" || end > text.length || start < trim) continue;
    const item = groups.get(projectId) ?? { kind: "project", projectId, ...(linkedSince && { linkedSince }), mentions: [] };
    item.mentions!.push({ start: start - trim, end: end - trim });
    groups.set(projectId, item);
  }
  return [...groups.values()];
}

/** Each draft chip includes its trailing space. Only the name and @ are sent as
 * a bound span. A prefix typed next to a chip may introduce an extra separator. */
export function serializePrompt(text: string, tokens: PromptToken[]) {
  const refs: ProjectReference[] = [];
  let result = "", from = 0;
  for (const token of tokens) {
    const { start, end } = token;
    const at = text[start] === " " ? start + 1 : start;
    if (at && !/\s/.test(text[at - 1])) {
      result += text.slice(from, at) + " ";
      from = at;
    }
    if (token.kind === "project") {
      const shift = result.length - from;
      refs.push({ start: at + shift, end: end + shift - 1, projectId: token.projectId, linkedSince: token.linkedSince });
    }
  }
  return { text: result + text.slice(from), refs };
}

export function starterProjects(items: readonly { id: string; title: string; linkedSince?: number }[], starter: string) {
  let text = "";
  const tokens: PromptToken[] = [];
  for (const item of items) {
    const start = text.length;
    text += "@" + item.title + " ";
    tokens.push({ start, end: text.length, kind: "project", projectId: item.id, linkedSince: item.linkedSince });
  }
  return { text: text + starter, tokens };
}
