import type { IBoardData } from "@univerjs-pro/boards";
import { surface, type Surface } from "./board-layout";
import { sailboat, blackbox, climb, interviews, festival } from "./board-workshops";
import { radial, relay, fishbone, branching, branches } from "./board-maps";
import { businessmodel, quadrant, outcomes, usecases, delivery } from "./board-planning";
import { journey, moodboard, wireframes, monsters, chapters } from "./board-studio";

const layouts: Record<string, [string, string, (s: Surface) => void | Promise<void>]> = {
  sailboat: ["Sailboat retrospective", "#e4f4f3", sailboat],
  blackbox: ["Incident replay", "#1b1d21", blackbox],
  climb: ["Kickoff", "#faf5ed", climb],
  interviews: ["Switching interview", "#eff2f7", interviews],
  festival: ["Festival review", "#f8f5f2", festival],
  radial: ["Launch map", "#fff4e8", radial],
  relay: ["Returns workflow", "#f8f8fd", relay],
  fishbone: ["Cause analysis", "#f6f7fa", fishbone],
  branching: ["Request routing", "#f6f5fc", branching],
  branches: ["Working agreements", "#fff4e6", branches],
  businessmodel: ["Business model", "#fffefa", businessmodel],
  quadrant: ["Impact and effort", "#f7f5fc", quadrant],
  outcomes: ["From work to change", "#fff1db", outcomes],
  usecases: ["Technology assessment", "#f9f8ed", usecases],
  delivery: ["Gallery opening", "#eef9f0", delivery],
  journey: ["New member journey", "#191b22", journey],
  moodboard: ["Studio lookbook", "#f3f0e9", moodboard],
  wireframes: ["Class booking", "#e3e8ef", wireframes],
  monsters: ["Creature lab", "#ffe294", monsters],
  chapters: ["Story beats", "#fbf8f3", chapters],
};

export async function populateBoard(data: IBoardData, id: string) {
  if (!Object.hasOwn(layouts, id)) return;
  const [name, background, draw] = layouts[id];
  await draw(surface(data, name, background));
}
