import type { SiteFileInput, SiteNavigationItem } from "@open-workspace/sites-contracts";

/*
 * What a new Site starts from: a blank site, or one of the templates Google Sites' start page offers, by its names.
 * Each is a few static files that read the Site's theme from the CSS custom properties the bridge sets, so that
 * changing the theme in the editor changes them without rewriting the HTML.
 */

export const templateIds = ["blank", "event", "club", "project", "team", "help-center"] as const;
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

const pageOf = (title: string, navigation: SiteNavigationItem[], body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(title)}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
${navigation.length ? `<nav class="site">${navigation.map((item) => `<a href="${"page" in item.target ? item.target.page : "#"}">${item.label}</a>`).join("")}</nav>\n` : ""}${body}
</body>
</html>
`;

interface Template { pages: { path: string; title: string; body: string }[] }

const templates: Record<TemplateId, Template> = {
  blank: { pages: [{ path: "index.html", title: "Home", body: `<header class="banner"><h1>Your page title</h1></header>\n<main>\n<section><p>Start writing here.</p></section>\n</main>` }] },
  event: { pages: [
    { path: "index.html", title: "Home", body: `<header class="banner"><h1>Event name</h1><p>Date · Place</p></header>\n<main>\n<section><h2>About the event</h2><p>Say what it is, who it is for and why to come.</p><a class="button" href="schedule.html">See the schedule</a></section>\n</main>` },
    { path: "schedule.html", title: "Schedule", body: `<header class="banner"><h1>Schedule</h1></header>\n<main>\n<section class="cards"><div class="card"><h3>9:00</h3><p>Welcome</p></div><div class="card"><h3>10:00</h3><p>First session</p></div><div class="card"><h3>12:00</h3><p>Lunch</p></div></section>\n</main>` },
  ] },
  club: { pages: [
    { path: "index.html", title: "Home", body: `<header class="banner"><h1>Club name</h1><p>Who we are and what we do</p></header>\n<main>\n<section><h2>Join us</h2><p>When and where the club meets.</p></section>\n</main>` },
    { path: "members.html", title: "Members", body: `<header class="banner"><h1>Members</h1></header>\n<main>\n<section class="cards"><div class="card">Name</div><div class="card">Name</div><div class="card">Name</div></section>\n</main>` },
  ] },
  project: { pages: [
    { path: "index.html", title: "Home", body: `<header class="banner"><h1>Project name</h1><p>The goal in one line</p></header>\n<main>\n<section><h2>Overview</h2><p>What the project delivers, and by when.</p></section>\n<section class="cards"><div class="card"><h3>Milestones</h3><p>What is done and what is next.</p></div><div class="card"><h3>Team</h3><p>Who works on it.</p></div></section>\n</main>` },
    { path: "resources.html", title: "Resources", body: `<header class="banner"><h1>Resources</h1></header>\n<main>\n<section><p>Documents, sheets and links the project uses.</p></section>\n</main>` },
  ] },
  team: { pages: [
    { path: "index.html", title: "Home", body: `<header class="banner"><h1>Team name</h1><p>What the team is responsible for</p></header>\n<main>\n<section><h2>How to reach us</h2><p>Where to ask, and when we answer.</p></section>\n</main>` },
    { path: "people.html", title: "People", body: `<header class="banner"><h1>People</h1></header>\n<main>\n<section class="cards"><div class="card">Name · Role</div><div class="card">Name · Role</div></section>\n</main>` },
  ] },
  "help-center": { pages: [
    { path: "index.html", title: "Help center", body: `<header class="banner"><h1>How can we help?</h1></header>\n<main>\n<section class="cards"><div class="card"><h3>Getting started</h3><p>The first steps.</p></div><div class="card"><h3>Questions</h3><p>What people ask most.</p></div><div class="card"><h3>Contact</h3><p>When the answers are not enough.</p></div></section>\n</main>` },
    { path: "faq.html", title: "Questions", body: `<header class="banner"><h1>Questions</h1></header>\n<main>\n<section><h2>A question</h2><p>Its answer.</p></section>\n</main>` },
  ] },
};

/** The files and the navigation a Site starts with from a template. */
export function templateFiles(id: TemplateId, name: string): { files: SiteFileInput[]; navigation: SiteNavigationItem[] } {
  const { pages } = templates[id];
  const navigation = pages.length > 1 ? pages.map((entry) => ({ label: entry.title, target: { page: entry.path } })) : [];
  const files = pages.map((entry) => ({ path: entry.path, content: pageOf(entry.path === "index.html" ? name : `${entry.title} - ${name}`, navigation, entry.body) }));
  return { files: [...files, { path: "style.css", content: style }], navigation };
}
