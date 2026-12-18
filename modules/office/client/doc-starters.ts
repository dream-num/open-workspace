import type { IDocumentData } from "@univerjs/core";
import { docLayout } from "./doc-layout";
import { annualreport } from "./doc-reports";
import { teamroom } from "./doc-meetings";
import { ceramics, campaign, consult } from "./doc-proposals";
import { inside, casebook, progress, friday } from "./doc-updates";
import { formal, decision, forest, yearbook } from "./doc-editions";
import { encore, credits, neighbours, dispatch } from "./doc-features";
import { operating, invitation, graduatecv, finance } from "./doc-profiles";
import { clientroom, oneonone, bookshelf, weekplan } from "./doc-workspaces";
import { handbook, teatime, studyroom, palette } from "./doc-indexes";
import { storyboard, focusday, petcare, folioindex } from "./doc-stories";
import { responsibility, validate, balance } from "./doc-plans";
import { reflection, intentions, outline, timetable } from "./doc-journals";

const designs = {
  annualreport,
  teamroom,
  ceramics, campaign, consult,
  inside, casebook, progress, friday,
  formal, decision, forest, yearbook,
  encore, credits, neighbours, dispatch,
  operating, invitation, graduatecv, finance,
  clientroom, oneonone, bookshelf, weekplan,
  handbook, teatime, studyroom, palette,
  storyboard, focusday, petcare, folioindex,
  responsibility, validate, balance,
  reflection, intentions, outline, timetable,
};

export async function startDocument(doc: IDocumentData, id: string, smart: boolean) {
  if (!Object.hasOwn(designs, id)) return;
  const layout = docLayout(doc, smart);
  await designs[id as keyof typeof designs](layout);
  layout.finish();
}
