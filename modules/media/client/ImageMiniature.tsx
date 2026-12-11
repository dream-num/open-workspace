import type { MiniatureProps } from "@open-workspace/client-core/apps";
import { PlainMiniature } from "@open-workspace/client-core/Miniature";

/** An image file in a list: the small picture kept with it, filling its card as an uploaded picture's does, or the kind's icon while it has none. */
export function ImageMiniature({ kind, preview }: MiniatureProps) {
  return preview?.startsWith("data:image/")
    ? <img src={preview} alt="" loading="lazy" draggable={false} style={{ display: "block", width: "100%", height: "100%", objectFit: "cover", objectPosition: "top" }}/>
    : <PlainMiniature kind={kind}/>;
}
