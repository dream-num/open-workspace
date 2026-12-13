import type { ShellBarFrameProps } from "@open-workspace/client-core/frames/places";

/**
 * Slack's inner product header for pages that still render via `ShellBarFrame` (such as `HomeFrame`):
 * keeps the product mark, drawer button, and optional navigation/language inside the 49px sheet header,
 * omitting `search`, `panels`, `launcher`, and `account` because the outer `AppShell` already owns them.
 */
export function ShellBarFrame({ variant, drawer, mark, navigation, language }: ShellBarFrameProps) {
  return (
    <header className={variant ? `ph-bar ow-slack-inner-bar ${variant}` : "ph-bar ow-slack-inner-bar"}>
      <div className="ph-bar-start">{drawer}{mark}</div>
      {navigation ? <div className="ph-bar-navigation">{navigation}</div> : <div/>}
      <div className="ph-bar-end">{language}</div>
    </header>
  );
}
