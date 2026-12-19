import type { Glossary, GlossarySummary } from "@open-workspace/core/glossaries";
import { token } from "./module.ts";

export interface GlossaryListFilter {
  /** Optional target language tag to match glossaries for this target language. */
  to?: string;
  /** Optional case-insensitive substring filter matched against glossary ID and language tags. */
  query?: string;
  /** Maximum number of summaries returned. */
  limit?: number;
}

/** Translation providers and language pack publishers read terms from the same organization. */
export interface GlossaryReader {
  get(workspace: string, id: string): Promise<Glossary | undefined>;
  list?(workspace: string, filter?: GlossaryListFilter): Promise<GlossarySummary[]>;
}
export const GLOSSARIES = token<GlossaryReader>("localization.glossaries", "the organization's bilingual translation glossaries");

export interface GlossaryRepository extends GlossaryReader {
  list(workspace: string, filter?: GlossaryListFilter): Promise<GlossarySummary[]>;
  put(workspace: string, glossary: Glossary): Promise<void>;
  atomically<T>(work: (repository: GlossaryRepository) => Promise<T>): Promise<T>;
}
export const GLOSSARY_REPOSITORY = token<GlossaryRepository>("localization.glossary-repository", "stored bilingual glossaries by organization");
