import type { Glossary } from "@open-workspace/core/glossaries";
import { token } from "./module.ts";

/** Translation providers and language pack publishers read terms from the same organization. */
export interface GlossaryReader {
  get(workspace: string, id: string): Promise<Glossary | undefined>;
}
export const GLOSSARIES = token<GlossaryReader>("localization.glossaries", "the organization's bilingual translation glossaries");

export interface GlossaryRepository extends GlossaryReader {
  put(workspace: string, glossary: Glossary): Promise<void>;
  atomically<T>(work: (repository: GlossaryRepository) => Promise<T>): Promise<T>;
}
export const GLOSSARY_REPOSITORY = token<GlossaryRepository>("localization.glossary-repository", "stored bilingual glossaries by organization");
