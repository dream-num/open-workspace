import type { Glossary } from "@open-workspace/core/glossaries";
import { token } from "./module.ts";

/** Translation providers and language pack publishers read terms from the same organization. */
export interface GlossaryReader {
  get(workspace: string, id: string): Promise<Glossary | undefined>;
}
export const GLOSSARIES = token<GlossaryReader>("localization.glossaries", "the organization's bilingual translation glossaries");
