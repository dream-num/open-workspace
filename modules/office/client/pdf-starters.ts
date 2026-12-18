import type { IPdfUnitData } from "@univerjs-pro/pdfs";
import { publication, type Publication } from "./pdf-layout";
import { uplands, bluewater, hirebrief, quarterly, milestones } from "./pdf-reports";
import { designweek, identity, facilitate, summer, seasons } from "./pdf-guides";
import { archive, postmark, orchard, farmfold, imprint } from "./pdf-editions";
import { specimen, ratecard, furnish, nocturne, foresee } from "./pdf-business";

const editions: Record<string, (book: Publication) => void> = {
  uplands, bluewater, hirebrief, quarterly, milestones,
  designweek, identity, facilitate, summer, seasons,
  archive, postmark, orchard, farmfold, imprint,
  specimen, ratecard, furnish, nocturne, foresee,
};

export async function preparePdf(initial: IPdfUnitData, id: string) {
  if (!Object.hasOwn(editions, id)) return;
  const book = publication(initial);
  editions[id](book);
  await book.ready();
}
