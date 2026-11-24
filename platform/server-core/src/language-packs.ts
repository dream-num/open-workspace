import type { LanguagePackVersion, PackEntry } from "@open-workspace/core/language-packs";
import { token } from "./module.ts";

/*
 * Where the localization module keeps the organizations' language packs (G3.2). Beside the glossaries, which are
 * here for the same reason: the database layer answers it for the module, and the module's capabilities are the only
 * way in. A version is added and never changed, so a rollback is a new version and every version stays readable.
 */

export interface StoredPack { version: LanguagePackVersion; entries: Record<string, PackEntry> }

export interface LanguagePackRepository {
  /** The newest version of each language the organization published a pack for. */
  current(workspace: string): Promise<LanguagePackVersion[]>;
  /** The newest version of one language's pack. */
  latest(workspace: string, locale: string): Promise<LanguagePackVersion | undefined>;
  /** One version with its texts. */
  get(workspace: string, locale: string, version: number): Promise<StoredPack | undefined>;
  /** Every version of one language's pack, newest first. */
  history(workspace: string, locale: string): Promise<LanguagePackVersion[]>;
  /** Adds the next version. Refused when the version exists, which `atomically` keeps from happening. */
  add(workspace: string, pack: StoredPack): Promise<void>;
  atomically<T>(work: (repository: LanguagePackRepository) => Promise<T>): Promise<T>;
}
export const LANGUAGE_PACK_REPOSITORY = token<LanguagePackRepository>("localization.language-pack-repository", "the organizations' published language packs, by language and version");
