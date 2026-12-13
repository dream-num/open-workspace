import type { HomeFrameProps } from "@open-workspace/client-core/frames/places";

/**
 * Slack's file-product home frame (Docs, Sheets, Slides, Bases, Boards, PDF):
 * renders inside the rounded content sheet with its 49px header, template gallery, and recent files.
 */
export function HomeFrame({ variants, style, bar, navigation, templates, recent, create, overlays }: HomeFrameProps) {
  return (
    <div className={["ph", "ph-file-home", "ow-slack-home", ...variants].join(" ")} style={style}>
      {bar}
      {navigation}
      <main>
        {templates}
        {recent}
      </main>
      {create}
      {overlays}
    </div>
  );
}
