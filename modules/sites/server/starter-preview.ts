import { createHash } from "node:crypto";
import { dashboards, HOME_PAGE, type SiteFile } from "@open-workspace/sites-contracts";
import { dashboardHome } from "./dashboard-starter.ts";
import words from "./starter-words.ts";
import { templateFiles, templateIds } from "./templates.ts";

/**
 * A deployment without a Sites hostname can display the bundled gallery example, never run a draft.
 * A Drive template id survives edits, so check the whole saved version and assemble only from our
 * packaged sources. This document gets no ticket, bridge, external requests or access to sheets.
 */
export function starterPreview(template: string | undefined, name: string, files: SiteFile[]) {
  const id = templateIds.find(candidate => candidate === (template ?? "blank"));
  if (!id) return;
  const matches = (locale: string) => {
    const { files: starter, navigation } = templateFiles(id, name, locale);
    if (navigation.length || starter.length !== files.length) return;
    for (const input of starter) {
      const file = files.find(saved => saved.path === input.path);
      if (!file || file.driveFile || input.content === undefined) return;
      const hash = createHash("sha256").update(input.content, input.encoding ?? "utf8").digest("hex");
      if (hash !== file.hash) return;
    }
    return starter;
  };
  const starter = matches("en-US") ?? (id === "blank" ? matches("zh-CN") : undefined);
  if (!starter) return;

  // Relative URLs in srcdoc resolve against the editor. Keep jumps inside this document.
  let html = starter.find(file => file.path === HOME_PAGE)!.content!.replaceAll('href="#', 'href="about:srcdoc#');
  let css = starter.find(file => file.path === "style.css")!.content!;
  for (const file of starter) {
    if (!file.path.endsWith(".webp")) continue;
    const url = `data:image/webp;base64,${file.content}`;
    css = css.replaceAll(`url(${file.path})`, `url(${url})`);
    html = html.replaceAll(`src="${file.path}"`, `src="${url}"`);
  }
  const dashboard = dashboards.find(value => value === id);
  const script = dashboard ? dashboardHome(dashboard, words.dashboard, true).assets[0].content
    : starter.find(file => file.path === "search.js")?.content;
  const source = script ? `'sha256-${createHash("sha256").update(script).digest("base64")}'` : "'none'";
  const policy = `default-src 'none'; script-src ${source}; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`;
  html = html.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`)
    .replace('<link rel="stylesheet" href="style.css">', () => `<style>${css}</style>`);
  // Run the packaged script after the complete body, including the service directory's searchable topics.
  return html.replace(/<script src="[^"]+"[^>]*><\/script>/, "")
    .replace("</body>", () => script ? `<script>${script}</script></body>` : "</body>");
}
