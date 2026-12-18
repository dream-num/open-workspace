import { translateText, type Locale } from "@open-workspace/client-core/i18n";
import type { OfficeKind } from "./kinds";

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
  { id: "annualreport", kind: "doc", name: "Annual report", subtitle: "Operations and outlook", style: "gold" },
  { id: "ceramics", kind: "doc", name: "Creative proposal", subtitle: "Photography services and fees", style: "clay" },
  { id: "campaign", kind: "doc", name: "Campaign review", subtitle: "Channel spend and results", style: "clay" },
  { id: "consult", kind: "doc", name: "Consulting plan", subtitle: "A phased service proposal", style: "blue" },
  { id: "inside", kind: "doc", name: "Staff newsletter", subtitle: "A monthly studio dispatch", style: "ink" },
  { id: "casebook", kind: "doc", name: "Customer story", subtitle: "Challenge, trial and outcome", style: "gold" },
  { id: "progress", kind: "doc", name: "Project status", subtitle: "Milestones, risks and owners", style: "fern" },
  { id: "friday", kind: "doc", name: "Weekly report", subtitle: "Wins, lessons and next week", style: "gold" },
  { id: "formal", kind: "doc", name: "Formal letter", subtitle: "A business letterhead", style: "ink" },
  { id: "decision", kind: "doc", name: "Decision memo", subtitle: "A one-page request", style: "gold" },
  { id: "forest", kind: "doc", name: "Impact report", subtitle: "Environmental performance", style: "fern" },
  { id: "yearbook", kind: "doc", name: "Studio yearbook", subtitle: "Projects and people", style: "gold" },
  { id: "encore", kind: "doc", name: "Arts bulletin", subtitle: "Concert programme and notes", style: "clay" },
  { id: "credits", kind: "doc", name: "Professional profile", subtitle: "Performance résumé", style: "ink" },
  { id: "neighbours", kind: "doc", name: "Community notice", subtitle: "Volunteer day and local events", style: "fern" },
  { id: "dispatch", kind: "doc", name: "Customer newsletter", subtitle: "Shop news and workshops", style: "gold" },
  { id: "operating", kind: "doc", name: "Monthly operations", subtitle: "Service quality and capacity", style: "blue" },
  { id: "invitation", kind: "doc", name: "Business invitation", subtitle: "A private event letter", style: "violet" },
  { id: "graduatecv", kind: "doc", name: "Graduate résumé", subtitle: "Projects and placements", style: "blue" },
  { id: "finance", kind: "doc", name: "Financial brief", subtitle: "Results and cash position", style: "ink" },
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
  { id: "teamroom", kind: "smartdoc", name: "Team meeting room", subtitle: "Agenda, decisions and follow-up", style: "fern" },
  { id: "clientroom", kind: "smartdoc", name: "Design commission", subtitle: "Brief, approvals and delivery", style: "gold" },
  { id: "oneonone", kind: "smartdoc", name: "One-on-one", subtitle: "Career check-in and commitments", style: "clay" },
  { id: "bookshelf", kind: "smartdoc", name: "Reading journal", subtitle: "Books, passages and ideas", style: "gold" },
  { id: "weekplan", kind: "smartdoc", name: "Weekly work plan", subtitle: "Five days of priorities and reviews", style: "violet" },
  { id: "handbook", kind: "smartdoc", name: "Company knowledge base", subtitle: "People, policies and guides", style: "clay" },
  { id: "teatime", kind: "smartdoc", name: "Content desk", subtitle: "From draft to publication", style: "fern" },
  { id: "studyroom", kind: "smartdoc", name: "Study centre", subtitle: "Courses, deadlines and reading", style: "blue" },
  { id: "palette", kind: "smartdoc", name: "Inspiration file", subtitle: "Visual references and selections", style: "violet" },
  { id: "storyboard", kind: "smartdoc", name: "Experience storyboard", subtitle: "Steps, friction and a test plan", style: "clay" },
  { id: "focusday", kind: "smartdoc", name: "Daily planner", subtitle: "Priorities, schedule and notes", style: "fern" },
  { id: "petcare", kind: "smartdoc", name: "Pet care handover", subtitle: "Routines and a sitter’s log", style: "gold" },
  { id: "folioindex", kind: "smartdoc", name: "Design portfolio", subtitle: "Profile and selected work", style: "ink" },
  { id: "responsibility", kind: "smartdoc", name: "Responsibility matrix", subtitle: "Assign project roles and decisions", style: "blue" },
  { id: "validate", kind: "smartdoc", name: "Idea tests", subtitle: "Turn assumptions into experiments", style: "gold" },
  { id: "balance", kind: "smartdoc", name: "Life balance", subtitle: "Reflect on time, energy and habits", style: "fern" },
  { id: "reflection", kind: "smartdoc", name: "Year in review", subtitle: "Highlights, lessons and intentions", style: "gold" },
  { id: "intentions", kind: "smartdoc", name: "Annual intentions", subtitle: "Quarterly goals and habits", style: "gold" },
  { id: "outline", kind: "smartdoc", name: "Story outline", subtitle: "Characters, turning points and scenes", style: "ink" },
  { id: "timetable", kind: "smartdoc", name: "Course timetable", subtitle: "Classes, study blocks and exams", style: "violet" },
  { id: "weekly", kind: "smartdoc", name: "Weekly update", subtitle: "Share progress", style: "blue",
    lines: ["Weekly update", "Highlights", "What moved forward this week.", "Blockers", "What needs a decision or help.", "Next week", "The three things that matter most."] },
  { id: "wiki", kind: "smartdoc", name: "Project wiki", subtitle: "Collect what the team knows", style: "fern",
    lines: ["Project wiki", "Overview", "What this project is and who it is for.", "How we work", "Rituals, tools and where things live.", "Decisions", "Record each decision with its date and reason."] },
  { id: "onepager", kind: "smartdoc", name: "One-pager", subtitle: "Explain an idea", style: "violet",
    lines: ["One-pager", "Problem", "Who has it and why it matters now.", "Proposal", "What you want to do about it.", "What success looks like", "How you will know it worked."] },
  { id: "target", kind: "sheet", name: "Sales targets", subtitle: "Monthly quota and team revenue", style: "gold" },
  { id: "cashflow", kind: "sheet", name: "Cash forecast", subtitle: "Actuals and upcoming payments", style: "ink" },
  { id: "year", kind: "sheet", name: "Annual spending", subtitle: "Income, expenses and savings", style: "gold" },
  { id: "profit", kind: "sheet", name: "Business budget", subtitle: "See margin by month", style: "gold" },
  { id: "ads", kind: "sheet", name: "Campaign returns", subtitle: "Cost and return by channel", style: "fern" },
  { id: "funnel", kind: "sheet", name: "Store conversion", subtitle: "From visits to orders", style: "blue" },
  { id: "aging", kind: "sheet", name: "Receivables", subtitle: "Overdue invoices by customer", style: "gold" },
  { id: "hiring", kind: "sheet", name: "Hiring pipeline", subtitle: "Candidates by source and stage", style: "gold" },
  { id: "event", kind: "sheet", name: "Event budget", subtitle: "Compare quotes and costs", style: "clay" },
  { id: "stock", kind: "sheet", name: "Inventory value", subtitle: "Stock counts and valuation", style: "fern" },
  { id: "reconcile", kind: "sheet", name: "Reconciliation", subtitle: "Planned and actual payments", style: "blue" },
  { id: "timeline", kind: "sheet", name: "Project schedule", subtitle: "Milestones and dependencies", style: "ink" },
  { id: "editorial", kind: "sheet", name: "Content calendar", subtitle: "Plan posts by channel", style: "ink" },
  { id: "meetings", kind: "sheet", name: "Meeting load", subtitle: "Time booked and available", style: "blue" },
  { id: "wallet", kind: "sheet", name: "Monthly spending", subtitle: "Split a personal budget", style: "violet" },
  { id: "matrix", kind: "sheet", name: "Task priorities", subtitle: "Sort by urgency and impact", style: "clay" },
  { id: "shifts", kind: "sheet", name: "Shift planner", subtitle: "Weekly team coverage", style: "blue" },
  { id: "reorder", kind: "sheet", name: "Reorder alerts", subtitle: "Days left and order quantities", style: "violet" },
  { id: "pulse", kind: "sheet", name: "Daily check-in", subtitle: "Track energy and habits", style: "fern" },
  { id: "buildcost", kind: "sheet", name: "Construction costs", subtitle: "Estimates and actuals by trade", style: "clay" },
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
  { id: "ridgeview", kind: "slide", name: "Monthly business review", subtitle: "Operations and results", style: "ink" },
  { id: "courtyard", kind: "slide", name: "Property review", subtitle: "Rental demand and renovation", style: "fern" },
  { id: "fieldwork", kind: "slide", name: "Research findings", subtitle: "Methods, evidence and implications", style: "fern" },
  { id: "nightshift", kind: "slide", name: "Storyboard pitch", subtitle: "A short film in three scenes", style: "clay" },
  { id: "glow", kind: "slide", name: "Quarterly sales", subtitle: "Products, conversion and targets", style: "clay" },
  { id: "boldstudio", kind: "slide", name: "Service proposal", subtitle: "Scope, fees and next steps", style: "violet" },
  { id: "swot", kind: "slide", name: "SWOT analysis", subtitle: "Strengths, constraints and choices", style: "blue" },
  { id: "perspective", kind: "slide", name: "Lesson plan", subtitle: "Reading a story through two voices", style: "gold" },
  { id: "sprout", kind: "slide", name: "Growth plan", subtitle: "Customers, priorities and budget", style: "fern" },
  { id: "tailwind", kind: "slide", name: "Project pitch", subtitle: "Market, pilot and proposal", style: "fern" },
  { id: "medialab", kind: "slide", name: "Media kit", subtitle: "Audience and collaboration packages", style: "gold" },
  { id: "introduce", kind: "slide", name: "Company profile", subtitle: "People, services and projects", style: "blue" },
  { id: "incident", kind: "slide", name: "Incident review", subtitle: "Impact, timeline and prevention", style: "clay" },
  { id: "offsite", kind: "slide", name: "Strategy session", subtitle: "A facilitated team offsite", style: "blue" },
  { id: "watergarden", kind: "slide", name: "Art portfolio", subtitle: "Studies in paint and light", style: "fern" },
  { id: "prototype", kind: "slide", name: "Prototype demo", subtitle: "Workflow and usability findings", style: "violet" },
  { id: "evergreen", kind: "slide", name: "Risk management", subtitle: "Exposure, owners and controls", style: "fern" },
  { id: "silverprint", kind: "slide", name: "Photo selection", subtitle: "Portrait and architecture series", style: "ink" },
  { id: "millinery", kind: "slide", name: "About me", subtitle: "Introduction and selected commissions", style: "clay" },
  { id: "plotline", kind: "slide", name: "Writing workshop", subtitle: "Plan and revise a plot twist", style: "gold" },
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
  { id: "showroom", kind: "base", name: "Product catalog", subtitle: "Inventory, prices and restock list", style: "gold" },
  { id: "roster", kind: "base", name: "People directory", subtitle: "Portraits, teams and contact details", style: "violet" },
  { id: "negatives", kind: "base", name: "Asset library", subtitle: "Images, credits and usage rights", style: "blue" },
  { id: "meridian", kind: "base", name: "Product roadmap", subtitle: "Delivery windows and milestones", style: "ink" },
  { id: "indigo", kind: "base", name: "Contract tracker", subtitle: "Invoices, collection status and forecast", style: "violet" },
  { id: "switchboard", kind: "base", name: "Support desk", subtitle: "Queue, response time and workload", style: "blue" },
  { id: "daylight", kind: "base", name: "Team tasks", subtitle: "Priorities, owners and progress", style: "fern" },
  { id: "nightwatch", kind: "base", name: "Quality control", subtitle: "Inspection outcomes and defect counts", style: "ink" },
  { id: "bookings", kind: "base", name: "Studio calendar", subtitle: "Bookings, disciplines and deadlines", style: "violet" },
  { id: "newsroom", kind: "base", name: "Content pipeline", subtitle: "Illustrated story cards and due dates", style: "blue" },
  { id: "trading", kind: "base", name: "Daily sales", subtitle: "Channel totals and order volume", style: "fern" },
  { id: "shelf", kind: "base", name: "Store operations", subtitle: "Stock, reorder levels and inventory by line", style: "blue" },
  { id: "triage", kind: "base", name: "Bug triage", subtitle: "Severity, builds and fixes", style: "clay" },
  { id: "stacks", kind: "base", name: "Lending library", subtitle: "Books, ratings and due dates", style: "violet" },
  { id: "soundstage", kind: "base", name: "Podcast schedule", subtitle: "Guest lineup and air dates", style: "fern" },
  { id: "storecheck", kind: "base", name: "Store audits", subtitle: "Visit log and scores by district", style: "blue" },
  { id: "soundings", kind: "base", name: "User research", subtitle: "Interview findings and follow-up", style: "violet" },
  { id: "workorders", kind: "base", name: "Facilities requests", subtitle: "Locations, priority and repair costs", style: "blue" },
  { id: "property", kind: "base", name: "Property pipeline", subtitle: "Listings, viewings and asking prices", style: "fern" },
  { id: "feedback", kind: "base", name: "Satisfaction survey", subtitle: "Ratings, topics and resolution status", style: "violet" },
];

export const templateById = (id?: string) => templates.find((template) => template.id === id);

/** A cell that reads the same in every language: empty, a number, a time, or a formula that names no text. */
const sameEverywhere = (cell: string | number) => typeof cell === "number" || /^[\d:.,]*$/.test(cell) || (cell.startsWith("=") && !cell.includes('"'));

/**
 * A template in `locale`, so that a new file starts in the language of the person who made it, as Google's
 * templates do. Its texts are messages under `office.template.<kind>.<id>`: `line.<n>` of a document,
 * `cell.<row>.<column>` of a spreadsheet, and `slide.<n>.title` or `.subtitle` of a presentation. A formula that
 * names a text, such as `=COUNTIF(D2:D4,"No")`, is a message of its own, so that it counts the translated text.
 */
export function localTemplate(id: string | undefined, locale: Locale): Template | undefined {
  const template = templateById(id);
  if (!template) return undefined;
  const text = (key: string, english: string) => translateText(`office.template.${template.kind}.${template.id}.${key}`, english, locale);
  return {
    ...template,
    lines: template.lines?.map((line, index) => text(`line.${index}`, line)),
    rows: template.rows?.map((row, index) => row.map((cell, column) => sameEverywhere(cell) ? cell : text(`cell.${index}.${column}`, String(cell)))),
    slides: template.slides?.map((slide, index) => ({ title: text(`slide.${index}.title`, slide.title), subtitle: text(`slide.${index}.subtitle`, slide.subtitle) })),
  };
}
