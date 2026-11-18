import type { OfficeKind, WorkspaceFile } from "./model";

type Template = {
  id: string;
  kind: OfficeKind;
  name: string;
  subtitle: string;
  style: "fern" | "clay" | "ink" | "gold" | "blue" | "violet";
  lines?: string[];
  rows?: (string | number)[][];
  slides?: { title: string; subtitle: string }[];
};

export const templates: Template[] = [
  { id: "brief", kind: "doc", name: "Project brief", subtitle: "Plan the work", style: "fern",
    lines: ["Project brief", "Purpose", "What are we trying to accomplish, and for whom?", "Scope", "List deliverables, owners, and milestones.", "Success criteria", "Decide how the team will measure progress."] },
  { id: "notes", kind: "doc", name: "Meeting notes", subtitle: "Capture decisions", style: "clay",
    lines: ["Meeting notes", "Agenda", "1. Share updates", "2. Review open decisions", "Action items", "Record each action, owner, and due date."] },
  { id: "guidelines", kind: "doc", name: "Team handbook", subtitle: "Share how you work", style: "ink",
    lines: ["Team handbook", "Welcome", "Here is how we work together.", "Ways of working", "Document team rituals and agreements.", "Resources", "Add links to the tools and guides your team uses."] },
  { id: "budget", kind: "sheet", name: "Budget tracker", subtitle: "Track costs", style: "fern",
    rows: [["Category", "Planned", "Actual", "Difference"], ["Research", 1600, 1420, "=B2-C2"], ["Design", 2400, 2210, "=B3-C3"], ["Production", 3500, 3200, "=B4-C4"], ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=B5-C5"]] },
  { id: "roadmap", kind: "sheet", name: "Roadmap", subtitle: "Organize milestones", style: "blue",
    rows: [["Milestone", "Owner", "Status", "Due"], ["Research", "Alex", "Complete", "May 9"], ["Prototype", "Sasha", "In progress", "May 23"], ["Launch", "Taylor", "Planned", "June 13"]] },
  { id: "inventory", kind: "sheet", name: "Inventory", subtitle: "Keep a running count", style: "gold",
    rows: [["Item", "On hand", "Target", "Order"], ["Notebooks", 28, 40, "=MAX(0,C2-B2)"], ["Pens", 82, 80, "=MAX(0,C3-B3)"], ["Cards", 42, 50, "=MAX(0,C4-B4)"]] },
  { id: "launch", kind: "slide", name: "Launch review", subtitle: "Present a release", style: "ink",
    slides: [{ title: "Launch review", subtitle: "The next chapter starts here" }, { title: "Release plan", subtitle: "Scope, timeline, and owners" }] },
  { id: "pitch", kind: "slide", name: "Studio portfolio", subtitle: "Show your work", style: "clay",
    slides: [{ title: "Studio portfolio", subtitle: "Selected work and the ideas behind it" }, { title: "Selected work", subtitle: "Projects, outcomes, and lessons" }] },
  { id: "workshop", kind: "slide", name: "Workshop deck", subtitle: "Lead a session", style: "violet",
    slides: [{ title: "Workshop deck", subtitle: "A working session with the team" }, { title: "Today’s agenda", subtitle: "Explore, decide, and plan" }] },
];

export const templateById = (id?: string) => templates.find((template) => template.id === id);

export function starterFiles(): WorkspaceFile[] {
  const now = Date.now();
  const daysAgo = (days: number) => now - days * 86_400_000;
  return [
    { id: "sample-studio", kind: "folder", name: "Studio projects", parentId: null, createdAt: daysAgo(34), modifiedAt: daysAgo(4) },
    { id: "sample-ops", kind: "folder", name: "Operations", parentId: null, createdAt: daysAgo(34), modifiedAt: daysAgo(6) },
    ...templates.map((template, index) => ({
      id: `sample-${template.id}`,
      name: template.name,
      kind: template.kind,
      parentId: ["roadmap", "brief", "launch"].includes(template.id) ? "sample-studio"
        : ["notes", "budget", "inventory"].includes(template.id) ? "sample-ops" : null,
      templateId: template.id,
      createdAt: daysAgo(index + 12),
      modifiedAt: daysAgo(index),
      openedAt: index < 6 ? daysAgo(index) : undefined,
      starred: ["brief", "roadmap", "launch"].includes(template.id),
    })),
  ];
}
