import type { DocLayout } from "./doc-layout";

export async function annualreport({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const ink = "#17191c", ochre = "#ffad00";
  label("AXIS    /    BUILT ENVIRONMENT                                  ANNUAL REVIEW     01", { rule: ochre, after: 22 });
  await image("facade", "Office tower seen from the street", 405);
  title("Annual report", { size: 55, color: ink, before: 11, after: 0 });
  paragraph("2026", { size: 46, bold: true, color: ink, rule: ochre, after: 22 });
  paragraph("Keeping buildings in use", { size: 22, face: serif });
  paragraph("A year of renewal across three cities. We put the space we already have to work for more people.", { size: 14, color: "#55585d" });
  paragraph("18 buildings     /     34,800 m² back in use     /     89% occupied", { before: 26, bold: true, background: "#ffcd54", color: ink, inset: 12, spacing: 2 });
  label("AXIS    /    PERFORMANCE                                                      02", { nextPage: true, rule: ochre, after: 24 });
  heading("More space, less demolition", { size: 32, color: ink });
  paragraph("We reopened 18 buildings this year. Across those sites, 34,800 square metres of vacant offices now house workshops, clinics and classrooms. In the largest project we kept the frame and façades of a former print works.", { size: 14, face: serif, after: 18 });
  table([
    ["Portfolio", "2025", "2026", "Change"],
    ["Buildings reopened", "12", "18", "+6"],
    ["Area in use (m²)", "26,000", "34,800", "+34%"],
    ["Occupied after 90 days", "81%", "89%", "+8 pp"],
    ["Project revenue", "$7.4m", "$8.8m", "+19%"],
  ], { widths: [39, 19, 19, 23], header: ink, stripe: "#fff3d5", right: [1, 2, 3] });
  heading("What changed on site");
  paragraph("We invited tenants into the design process six weeks earlier. Four teams chose to share a loading bay. That left enough floor space for a tool library beside the main entrance.");
  paragraph("The shared bay saved 240 m². Three floors now share a single goods lift, which cut annual maintenance costs by $18,600.", { size: 16, face: serif, background: "#fff3d5", spacing: 1.5, inset: 12 });
  heading("Next investment");
  paragraph("In March the board will review a $420,000 retrofit of two riverfront warehouses. We will seek commitments for half of each building before authorizing construction.", { after: 16 });
  label("SOURCE    /    Project closeout records and leases signed by 31 December 2026.", { rule: ochre });
}
