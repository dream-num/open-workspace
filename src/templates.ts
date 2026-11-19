import type { OfficeKind, WorkspaceFile } from "./model";

/** Colors of a template style: `accent` for header rows and slide text, `tint` for slide backgrounds. */
export const templateStyles = {
  fern: { accent: "#188038", tint: "#e6f4ea" },
  clay: { accent: "#c5221f", tint: "#fce8e6" },
  ink: { accent: "#174ea6", tint: "#e8f0fe" },
  gold: { accent: "#b06000", tint: "#fef7e0" },
  blue: { accent: "#1967d2", tint: "#e8f0fe" },
  violet: { accent: "#8430ce", tint: "#f3e8fd" },
} as const;

type Template = {
  id: string;
  kind: OfficeKind;
  name: string;
  subtitle: string;
  style: keyof typeof templateStyles;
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
  { id: "resume", kind: "doc", name: "Resume", subtitle: "Introduce yourself", style: "blue",
    lines: ["Your Name", "Experience", "Company, Location — Job title", "Describe your responsibilities and what you achieved.", "Education", "School, Location — Degree", "Skills", "List the skills most relevant to the role."] },
  { id: "letter", kind: "doc", name: "Letter", subtitle: "Write formally", style: "gold",
    lines: ["Your Name", "123 Your Street, Your City", "Dear reader,", "Open with the reason you are writing.", "Explain the details the reader needs to act.", "Sincerely,", "Your Name"] },
  { id: "proposal", kind: "doc", name: "Project proposal", subtitle: "Pitch an idea", style: "violet",
    lines: ["Project proposal", "Overview", "Summarize the problem and the proposed solution.", "Goals", "State what the project will deliver.", "Timeline", "List the milestones and their dates.", "Budget", "Estimate the cost of each milestone."] },
  { id: "weekly", kind: "smartdoc", name: "Weekly update", subtitle: "Share progress", style: "blue",
    lines: ["Weekly update", "Highlights", "What moved forward this week.", "Blockers", "What needs a decision or help.", "Next week", "The three things that matter most."] },
  { id: "wiki", kind: "smartdoc", name: "Project wiki", subtitle: "Collect what the team knows", style: "fern",
    lines: ["Project wiki", "Overview", "What this project is and who it is for.", "How we work", "Rituals, tools and where things live.", "Decisions", "Record each decision with its date and reason."] },
  { id: "onepager", kind: "smartdoc", name: "One-pager", subtitle: "Explain an idea", style: "violet",
    lines: ["One-pager", "Problem", "Who has it and why it matters now.", "Proposal", "What you want to do about it.", "What success looks like", "How you will know it worked."] },
  { id: "budget", kind: "sheet", name: "Budget tracker", subtitle: "Track costs", style: "fern",
    rows: [["Category", "Planned", "Actual", "Difference"], ["Research", 1600, 1420, "=B2-C2"], ["Design", 2400, 2210, "=B3-C3"], ["Production", 3500, 3200, "=B4-C4"], ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=B5-C5"]] },
  { id: "roadmap", kind: "sheet", name: "Roadmap", subtitle: "Organize milestones", style: "blue",
    rows: [["Milestone", "Owner", "Status", "Due"], ["Research", "Alex", "Complete", "May 9"], ["Prototype", "Sasha", "In progress", "May 23"], ["Launch", "Taylor", "Planned", "June 13"]] },
  { id: "inventory", kind: "sheet", name: "Inventory", subtitle: "Keep a running count", style: "gold",
    rows: [["Item", "On hand", "Target", "Order"], ["Notebooks", 28, 40, "=MAX(0,C2-B2)"], ["Pens", 82, 80, "=MAX(0,C3-B3)"], ["Cards", 42, 50, "=MAX(0,C4-B4)"]] },
  { id: "todo", kind: "sheet", name: "To-do list", subtitle: "Track tasks", style: "ink",
    rows: [["Task", "Owner", "Due", "Done"], ["Draft the plan", "Alex", "Monday", "Yes"], ["Review with the team", "Sasha", "Wednesday", "No"], ["Share the summary", "Taylor", "Friday", "No"], ["Open tasks", "=COUNTIF(D2:D4,\"No\")", "", ""]] },
  { id: "schedule", kind: "sheet", name: "Schedule", subtitle: "Plan the week", style: "violet",
    rows: [["Time", "Monday", "Tuesday", "Wednesday", "Thursday"], ["9:00", "Standup", "Standup", "Standup", "Standup"], ["10:00", "Planning", "Focus time", "Design review", "Focus time"], ["13:00", "Focus time", "Customer call", "Focus time", "Retrospective"], ["15:00", "One-on-one", "Focus time", "Demo", "Wrap-up"]] },
  { id: "launch", kind: "slide", name: "Launch review", subtitle: "Present a release", style: "ink",
    slides: [{ title: "Launch review", subtitle: "The next chapter starts here" }, { title: "Release plan", subtitle: "Scope, timeline, and owners" }] },
  { id: "pitch", kind: "slide", name: "Studio portfolio", subtitle: "Show your work", style: "clay",
    slides: [{ title: "Studio portfolio", subtitle: "Selected work and the ideas behind it" }, { title: "Selected work", subtitle: "Projects, outcomes, and lessons" }] },
  { id: "workshop", kind: "slide", name: "Workshop deck", subtitle: "Lead a session", style: "violet",
    slides: [{ title: "Workshop deck", subtitle: "A working session with the team" }, { title: "Today’s agenda", subtitle: "Explore, decide, and plan" }] },
  { id: "idea", kind: "slide", name: "Your big idea", subtitle: "Make the case", style: "gold",
    slides: [{ title: "Your big idea", subtitle: "One sentence that says why it matters" }, { title: "The problem", subtitle: "Who has it, and what it costs them" }, { title: "The solution", subtitle: "What changes once it exists" }] },
  { id: "album", kind: "slide", name: "Photo album", subtitle: "Share moments", style: "fern",
    slides: [{ title: "Photo album", subtitle: "A year in pictures" }, { title: "Highlights", subtitle: "Add a photo and a caption to each slide" }] },
];

export const templateById = (id?: string) => templates.find((template) => template.id === id);

// The sample files of a new workspace. Templates added later are offered on the home pages only.
const samples = ["brief", "notes", "guidelines", "budget", "roadmap", "inventory", "launch", "pitch", "workshop"];

export function starterFiles(): WorkspaceFile[] {
  const now = Date.now();
  const daysAgo = (days: number) => now - days * 86_400_000;
  return [
    { id: "sample-studio", kind: "folder", name: "Studio projects", parentId: null, createdAt: daysAgo(34), modifiedAt: daysAgo(4) },
    { id: "sample-ops", kind: "folder", name: "Operations", parentId: null, createdAt: daysAgo(34), modifiedAt: daysAgo(6) },
    ...samples.flatMap((id) => templateById(id) ?? []).map((template, index) => ({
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
