import type { FlowPlan, FlowTemplate } from "@open-workspace/automation-contracts/ai";

/** The employee chooses the schedule in Studio. Each step delivers privately to its owner. */
export const secretaryTemplates: (Omit<FlowTemplate, "definition" | "missing"> & { plan: FlowPlan })[] = [
  {
    id: "personal-weekly-report", category: "files", name: "Draft my weekly report",
    description: "Choose when your agent prepares an editable report from your work and delivers it to your private Chat.",
    steps: ["Choose your weekly time", "Collect my work this week", "Review the private report"],
    plan: { name: "Draft my weekly report", starter: { kind: "schedule", cron: "0 15 * * 5" },
      steps: [{ kind: "step", name: "prepareReport", function: "copilot.routine.weekly", input: {} }] },
  },
  {
    id: "personal-mail-followups", category: "files", name: "Find mail I need to follow up",
    description: "On your schedule, find requests you have not answered and promises you made. Review the pending to-do and proposed reply privately.",
    steps: ["Choose when to check my personal mail", "Find unanswered requests and promises", "Review the to-do and decide whether to reply"],
    plan: { name: "Find mail I need to follow up", starter: { kind: "schedule", cron: "0 10 * * 1-5" },
      steps: [{ kind: "step", name: "findFollowups", function: "copilot.routine.mail", input: { days: 7 } }] },
  },
];
