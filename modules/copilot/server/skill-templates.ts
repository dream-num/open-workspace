import type { SkillTemplate } from "@open-workspace/core/skills";

/*
 * The skills the workspace offers to start from (WSA-006), after the templates Workspace Studio shows on its Skills page
 * (docs/ui/flows.md, "What Studio can do"): Quick overviews, Shorten text, Team celebration and Project summary. Their
 * English is here, as the server's; the page shows a template's name and line in the person's language by its id
 * (`copilot.skillTemplate.<id>.name`, `.description`). A skill made from one is the person's own, off until turned on.
 */
export const skillTemplates: readonly SkillTemplate[] = [
  {
    id: "quick-overview", source: "workspace", name: "Quick overview",
    description: "When asked for an overview, a gist or a summary of a document, a thread or a page.",
    instructions: [
      "Give a quick overview in this order:",
      "", "1. One sentence that says what it is and why it matters.",
      "2. Three to five bullets with the main points, each under 20 words.",
      "3. What the reader is asked to do, if anything, and by when.",
      "", "Keep the names, numbers and dates exactly as they are written. Leave out what is not in the source.",
    ].join("\n"),
  },
  {
    id: "shorten-text", source: "workspace", name: "Shorten text",
    description: "When asked to shorten, tighten or cut a text down.",
    instructions: [
      "Shorten the text to about half its length.",
      "", "- Keep every fact, name, number and date, and the author's tone.",
      "- Cut repetition, filler words and long introductions.",
      "- Prefer short sentences and plain words.",
      "", "Give the shortened text alone, without a preamble.",
    ].join("\n"),
  },
  {
    id: "team-celebration", source: "workspace", name: "Team celebration",
    description: "When asked to write a note that celebrates a team's or a person's achievement.",
    instructions: [
      "Write a short, warm note that celebrates the achievement.",
      "", "- Name who did it and what exactly they did, with one concrete detail.",
      "- Say what it made possible for the team or for customers.",
      "- End with a thank-you. No more than 120 words, and no exaggeration.",
    ].join("\n"),
  },
  {
    id: "project-summary", source: "workspace", name: "Project summary",
    description: "When asked to summarize a project's status, progress or next steps.",
    instructions: [
      "Summarize the project under these headings:",
      "", "## Status", "One line: on track, at risk or off track, and why.",
      "## Done since last time", "Bullets.",
      "## Next", "Bullets, each with an owner and a date where the source gives them.",
      "## Risks and decisions needed", "Bullets; write \"None\" when there are none.",
    ].join("\n"),
  },
];
