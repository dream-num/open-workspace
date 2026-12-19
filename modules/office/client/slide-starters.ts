import { ridgeview, courtyard, fieldwork, nightshift } from "./slide-reviews";
import { glow, boldstudio, swot, perspective } from "./slide-proposals";
import { sprout, tailwind, medialab, introduce } from "./slide-companies";
import { incident, offsite, watergarden, prototype } from "./slide-sessions";
import { evergreen, silverprint, millinery, plotline } from "./slide-studios";

const designs = {
  ridgeview, courtyard, fieldwork, nightshift,
  glow, boldstudio, swot, perspective,
  sprout, tailwind, medialab, introduce,
  incident, offsite, watergarden, prototype,
  evergreen, silverprint, millinery, plotline,
};

export async function starterSlides(id: string) {
  if (Object.hasOwn(designs, id)) return designs[id as keyof typeof designs]();
}
