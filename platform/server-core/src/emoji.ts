import { token } from "./module.ts";

/** Resolve a packaged or approved workspace emoji before accepting its identifier in a new reaction. */
export interface EmojiCatalog {
  available(workspace: string, value: string): Promise<boolean>;
}

export const EMOJI_CATALOG = token<EmojiCatalog>("emoji.catalog", "checks availability of image emoji in a workspace", "on-use");
