import { currentPack } from "../interface";
import type { HomeFrameProps } from "./places";

/**
 * The home page of Google's editors (docs/ui/home.md): the bar and the drawer, then the strip of templates over the
 * recent files, and the button that makes a new file where the strip is not shown.
 */
export function HomeFrame({ variants, style, bar, navigation, templates, recent, create, overlays }: HomeFrameProps) {
  return <div className={["ph", "ph-file-home", ...variants].join(" ")} style={style}>
    {bar}
    {navigation}
    <main>
      {templates}
      {recent}
    </main>
    {create}
    {overlays}
  </div>;
}

/** The installed pack's frame, or this one. */
export const homeFrame = () => currentPack()?.frames?.home ?? HomeFrame;
