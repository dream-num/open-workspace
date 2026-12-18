import type { DocLayout } from "./doc-layout";

export async function teamroom({ label, title, heading, paragraph, table, image }: DocLayout) {
  const green = "#125649", mint = "#ebf5ef";
  await image("atelier", "The studio before our weekly review", 172);
  title("Studio meetings", { color: green, size: 35 });
  label("THURSDAY   /   10 OCT     •     10:00–10:30      /      FACILITATOR   JO       NOTES   ELI", { color: green, after: 12 });
  paragraph("Today’s decision     Pick a date for our first open studio and confirm the hosts.", { bold: true, background: mint, inset: 12, spacing: 1.65 });
  heading("01   Agenda", { color: green });
  table([
    ["Time", "Topic", "Lead"],
    ["10:00", "Walk through the route for visitors", "Mina"],
    ["10:10", "Compare Friday evening with Saturday morning", "Jo"],
    ["10:25", "Assign hosts and set a guest limit", "Eli"],
  ], { widths: [16, 64, 20], header: green, stripe: mint, emphasizeFirst: true, size: 12 });
  heading("02   Decision record", { color: green });
  paragraph("We chose Saturday, October 26. The workshop is quiet that morning and both hosts can attend. Two groups of twelve will start half an hour apart.");
  heading("03   Follow-up", { color: green });
  paragraph("Mina   /   Oct 11      Print the route and check the step-free entrance.", { checked: false });
  paragraph("Eli   /   Oct 14          Send invitations with the two time slots.", { checked: false });
  paragraph("Jo   /   Oct 10           Reserve the front room for registration.", { checked: true, color: green });
  heading("Next meeting", { color: green });
  paragraph("Oct 17   /   Review sign-ups and decide whether to open a waiting list.");
}
