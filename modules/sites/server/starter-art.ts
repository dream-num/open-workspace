import { readFileSync } from "node:fs";
import type { SiteFileInput } from "@open-workspace/sites-contracts";

const artwork = {
  frames: new URL("./starter-art/frames.webp", import.meta.url),
  spaces: new URL("./starter-art/spaces.webp", import.meta.url),
  crimson: new URL("./starter-art/crimson.webp", import.meta.url),
  puppet: new URL("./starter-art/puppet.webp", import.meta.url),
  tower: new URL("./starter-art/tower.webp", import.meta.url),
  cinema: new URL("./starter-art/cinema.webp", import.meta.url),
  valley: new URL("./starter-art/valley.webp", import.meta.url),
  studio: new URL("./starter-art/studio.webp", import.meta.url),
  folio: new URL("./starter-art/folio.webp", import.meta.url),
  hub: new URL("./starter-art/hub.webp", import.meta.url),
};

// Only these immutable server-created objects can carry images into a draft without a Drive reference.
// A JSON input with the same path or even the same bytes is still an upload.
const originals = new WeakSet<SiteFileInput>();
export const isStarterPhoto = (file: SiteFileInput) => originals.has(file);

/** Recreate the trusted object only for a verified bundled file recovered from a saved Site. */
export function savedPhoto(path: string, content: string) {
  const name = path.slice(0, -5);
  if (!path.endsWith(".webp") || !Object.hasOwn(artwork, name)) return undefined;
  const [photo] = photos(name as keyof typeof artwork);
  return photo.content === content ? photo : undefined;
}

export function photos(...names: (keyof typeof artwork)[]): SiteFileInput[] {
  return names.map((name) => {
    const photo = Object.freeze({ path: `${name}.webp`, encoding: "base64", content: readFileSync(artwork[name], "base64") });
    originals.add(photo);
    return photo;
  });
}
