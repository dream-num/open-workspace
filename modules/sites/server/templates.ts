import { isShowcase, showcaseHome, showcases } from "./showcase.ts";
import englishShowcase from "./showcase-words.ts";
import chineseShowcase from "./showcase-words.zh-CN.ts";
import { dashboardHome } from "./dashboard-starter.ts";
import { portfolioHome, studioHome, teamHome } from "./home-starters.ts";
import { dashboards, type SiteFileInput, type SiteNavigationItem } from "@open-workspace/sites-contracts";
import english from "./template-words.ts";
import chinese from "./template-words.zh-CN.ts";

const simpleIds = ["blank", "event", "club", "project", "team", "help-center"] as const;
export const templateIds = [...simpleIds, ...dashboards, "studio", "folio", "hub", ...showcases] as const;
export type TemplateId = (typeof templateIds)[number];

const style = `:root { --ow-site-primary: #1a73e8; --ow-site-surface: #ffffff; --ow-site-text: #202124; --ow-site-font: "Google Sans", Roboto, Arial, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; font-family: var(--ow-site-font); color: var(--ow-site-text); background: var(--ow-site-surface); }
header.banner { background: var(--ow-site-primary); color: #fff; padding: 96px 48px 64px; }
header.banner h1 { margin: 0; font-size: 44px; line-height: 52px; font-weight: 400; }
header.banner p { margin: 12px 0 0; font-size: 18px; opacity: .9; }
nav.site { display: flex; gap: 24px; padding: 16px 48px; border-bottom: 1px solid #dadce0; }
nav.site a { color: var(--ow-site-text); text-decoration: none; font-size: 15px; }
nav.site a:hover { color: var(--ow-site-primary); }
main { max-width: 960px; margin: 0 auto; padding: 48px; }
section { margin-bottom: 40px; }
h2 { font-size: 28px; line-height: 36px; font-weight: 400; margin: 0 0 16px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 24px; }
.card { border: 1px solid #dadce0; border-radius: 8px; padding: 24px; }
.button { display: inline-block; background: var(--ow-site-primary); color: #fff; padding: 10px 24px; border-radius: 4px; text-decoration: none; }
footer { padding: 24px 48px; color: #5f6368; font-size: 13px; border-top: 1px solid #dadce0; }
@media (max-width: 600px) { header.banner, nav.site, main, footer { padding-left: 20px; padding-right: 20px; } header.banner h1 { font-size: 32px; line-height: 40px; } }
`;

const escaped = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const pageOf = (title: string, body: string, language: string) => `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="workspace-navigation" content="managed">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(title)}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
${body}
</body>
</html>
`;

interface Template { pages: { path: string; title: string; body: string }[] }

function templates(w: typeof english): Record<(typeof simpleIds)[number], Template> {
  return {
    blank: { pages: [{ path: "index.html", title: w.home, body: `<header class="banner"><h1>${w.pageTitle}</h1></header>\n<main>\n<section><p>${w.start}</p></section>\n</main>` }] },
    event: { pages: [
      { path: "index.html", title: w.home, body: `<header class="banner"><h1>${w.event}</h1><p>${w.when}</p></header>\n<main>\n<section><h2>${w.about}</h2><p>${w.aboutText}</p><a class="button" href="schedule.html">${w.seeSchedule}</a></section>\n</main>` },
      { path: "schedule.html", title: w.schedule, body: `<header class="banner"><h1>${w.schedule}</h1></header>\n<main>\n<section class="cards"><div class="card"><h3>9:00</h3><p>${w.welcome}</p></div><div class="card"><h3>10:00</h3><p>${w.firstSession}</p></div><div class="card"><h3>12:00</h3><p>${w.lunch}</p></div></section>\n</main>` },
    ] },
    club: { pages: [
      { path: "index.html", title: w.home, body: `<header class="banner"><h1>${w.club}</h1><p>${w.clubText}</p></header>\n<main>\n<section><h2>${w.join}</h2><p>${w.joinText}</p></section>\n</main>` },
      { path: "members.html", title: w.members, body: `<header class="banner"><h1>${w.members}</h1></header>\n<main>\n<section class="cards"><div class="card">${w.name}</div><div class="card">${w.name}</div><div class="card">${w.name}</div></section>\n</main>` },
    ] },
    project: { pages: [
      { path: "index.html", title: w.home, body: `<header class="banner"><h1>${w.project}</h1><p>${w.goal}</p></header>\n<main>\n<section><h2>${w.overview}</h2><p>${w.deliverables}</p></section>\n<section class="cards"><div class="card"><h3>${w.milestones}</h3><p>${w.progress}</p></div><div class="card"><h3>${w.team}</h3><p>${w.roles}</p></div></section>\n</main>` },
      { path: "resources.html", title: w.resources, body: `<header class="banner"><h1>${w.resources}</h1></header>\n<main>\n<section><p>${w.links}</p></section>\n</main>` },
    ] },
    team: { pages: [
      { path: "index.html", title: w.home, body: `<header class="banner"><h1>${w.teamName}</h1><p>${w.responsibility}</p></header>\n<main>\n<section><h2>${w.reachUs}</h2><p>${w.reachUsText}</p></section>\n</main>` },
      { path: "people.html", title: w.people, body: `<header class="banner"><h1>${w.people}</h1></header>\n<main>\n<section class="cards"><div class="card">${w.nameAndRole}</div><div class="card">${w.nameAndRole}</div></section>\n</main>` },
    ] },
    "help-center": { pages: [
      { path: "index.html", title: w.helpCenter, body: `<header class="banner"><h1>${w.help}</h1></header>\n<main>\n<section class="cards"><div class="card"><h3>${w.gettingStarted}</h3><p>${w.steps}</p></div><div class="card"><h3>${w.questions}</h3><p>${w.frequent}</p></div><div class="card"><h3>${w.contact}</h3><p>${w.moreHelp}</p></div></section>\n</main>` },
      { path: "faq.html", title: w.questions, body: `<header class="banner"><h1>${w.questions}</h1></header>\n<main>\n<section><h2>${w.question}</h2><p>${w.answer}</p></section>\n</main>` },
    ] },
  };
}

const englishTemplates = templates(english);
const chineseTemplates = templates(chinese);

/** The files and the navigation a Site starts with from a template. */
export function templateFiles(id: TemplateId, name: string, locale?: string): { files: SiteFileInput[]; navigation: SiteNavigationItem[] } {
  const isChinese = locale === "zh-CN";
  const words = isChinese ? chinese : english;
  const singlePage = ({ body, css, assets }: { body: string; css: string; assets: SiteFileInput[] }) => ({
    files: [
      { path: "index.html", content: pageOf(name, body, isChinese ? "zh-CN" : "en") },
      { path: "style.css", content: css },
      ...assets,
    ],
    navigation: [],
  });
  switch (id) {
    case "studio": return singlePage(studioHome(words.studio));
    case "folio": return singlePage(portfolioHome(words.folio));
    case "hub": return singlePage(teamHome(words.hub));
    case "growth":
    case "revenue": return singlePage(dashboardHome(id, words.dashboard));
  }
  if (isShowcase(id)) return singlePage(showcaseHome(id, isChinese ? chineseShowcase : englishShowcase));
  const { pages } = (isChinese ? chineseTemplates : englishTemplates)[id];
  const navigation = pages.length > 1 ? pages.map((entry) => ({ label: entry.title, target: { page: entry.path } })) : [];
  const files = pages.map((entry) => ({ path: entry.path, content: pageOf(entry.path === "index.html" ? name : `${entry.title} - ${name}`, entry.body, isChinese ? "zh-CN" : "en") }));
  return { files: [...files, { path: "style.css", content: style }], navigation };
}
