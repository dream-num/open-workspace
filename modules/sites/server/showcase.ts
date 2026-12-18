import type { SiteFileInput } from "@open-workspace/sites-contracts";
import { photos } from "./starter-art.ts";
import type words from "./showcase-words.ts";

export const showcases = ["services", "negative", "lightbox", "type", "cinema", "projects", "advisor", "tower", "mood", "crimson", "puppet", "valley", "blueprint", "citrus", "launch"] as const;
type Showcase = (typeof showcases)[number];
export function isShowcase(id: string): id is Showcase {
  return showcases.some(key => key === id);
}

type Copy = (typeof words)[Showcase];

const base = `* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 "Helvetica Neue", Arial, sans-serif; color: #1c1c19; background: #fbfaf6; overflow-wrap: anywhere; }
a { text-decoration: none; color: inherit; }
a:hover { text-decoration: underline; text-underline-offset: .3em; }
a:focus-visible, summary:focus-visible { outline: 3px solid; outline-offset: 4px; }
h1, h2, p { margin: 0; }
h1 { font-weight: 500; letter-spacing: -.07em; line-height: 1; font-size: clamp(3.4rem, 9.4vw, 16rem); text-wrap: balance; }
h1:lang(zh) { letter-spacing: -.025em; line-height: 1.14; }
header, footer { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; padding-block: 1.5rem; }
header strong { letter-spacing: -.025em; font-size: clamp(1rem, 1.65vw, 1.85rem); }
header a { font-size: .92rem; border: 1px solid; padding: .65rem 1.2rem; border-radius: 3rem; }
.hero { padding: 0 5vw 6vw; }
.lead { max-width: 38ch; font-size: clamp(1rem, 1.5vw, 1.5rem); text-wrap: pretty; }
.jump { display: inline-block; margin-top: 1.6rem; border-bottom: 1px solid; padding-bottom: .32rem; }
#more { margin-inline: 5vw; padding-block: clamp(3rem, 8vw, 9rem); }
h2 { font: 400 clamp(2rem, 4vw, 5rem)/1.18 Georgia, serif; letter-spacing: -.035em; margin-bottom: 2rem; }
details { border-top: 1px solid; }
summary { display: grid; grid-template-columns: 12% 1fr auto; align-items: center; gap: .5em; list-style: none; font-size: clamp(1.25rem, 2.2vw, 2.5rem); padding: 1.1rem 0; cursor: pointer; }
summary small { font: .85rem monospace; }
summary::after { content: "+"; }
details[open] summary::after { content: "−"; }
details p { max-width: 56ch; margin: 0 0 2em calc(12% + 1vw); font-size: clamp(1rem, 1.4vw, 1.35rem); }
footer { border-top: 1px solid; margin-inline: 5vw; }
footer a:first-child { font-size: 1.35rem; }
@media (max-width: 600px) { header, footer { gap: .55rem; } header a { font-size: .83rem; padding: .55rem .85rem; } }
`;

const contact = (w: Copy) => `<a href="mailto:hello@example.com">${w.action} ↗</a>`;
const header = (w: Copy) => `<header><strong>${w.name}</strong>${contact(w)}</header>`;
const intro = (w: Copy) => `<div class="intro"><h1>${w.title}</h1><p class="lead">${w.intro}</p><a class="jump" href="#more">${w.more} ↓</a></div>`;
const tiles = (count: number) => `<div class="art" aria-hidden="true">${Array.from({ length: count }, () => "<i></i>").join("")}</div>`;

function page(hero: string, style: string, assets: SiteFileInput[] = []) {
  return { hero, style, assets };
}

const posters = {
  cinema: `body { background: #0d181b; color: #eee3d4; }
.hero { background: linear-gradient(90deg, #07161999, transparent 76%), url(cinema.webp) center / cover; }
header strong::before { content: "◉　"; }
header a { background: #101a1f8c; }
h1 { text-transform: uppercase; font: 400 clamp(3rem, 7.8vw, 12rem)/.94 Georgia, serif; max-width: 11ch; }
h1:lang(zh) { max-width: 3.2em; }
.jump { color: #f1cba0; }
@media (max-width: 700px) { .hero { background-position: 67% center; } }
`,
  crimson: `body { background: #f6eae0; color: #8d1104; }
.hero { background: linear-gradient(90deg, #43040547, transparent), url(crimson.webp) center / cover; color: #fff6e9; }
h1 { font: 400 clamp(5.5rem, 13vw, 18rem)/.79 Georgia, serif; max-width: 5ch; }
h1:lang(zh) { max-width: 3em; font-size: 11vw; }
header { border-bottom: 1px solid #fff8; }
@media (max-width: 700px) { .hero { background-position: 72% center; } h1:lang(zh) { font-size: 16vw; } }
`,
  puppet: `body { background: #f7edcf; }
.hero { background: #b30417 url(puppet.webp) center / cover; color: white; }
header strong { transform: rotate(-6deg); font-weight: 900; }
h1 { max-width: 4.4ch; font-size: clamp(5.2rem, 12.7vw, 19rem); font-weight: 900; letter-spacing: -.085em; line-height: .85; color: #fff2b2; }
h1:lang(zh) { max-width: 3.3em; }
.jump, header a { background: #fff8e6; color: #352b14; border-radius: 3rem; border: none; padding: .9rem 1.5rem; font-weight: 600; }
@media (max-width: 700px) { .hero { background-position: 76% center; } }
`,
  tower: `.hero { background: linear-gradient(0deg,#031529bb,transparent 56%), url(tower.webp) 58% center / cover; color: white; }
header { color: #0a263c; }
header strong::before { content: "◩　"; }
.hero .intro { margin-top: auto; }
h1 { font-size: clamp(4rem, 15.6vw, 24rem); }
h1:lang(zh) { font-size: 15vw; }
@media (min-width: 900px) { .intro { display: grid; grid-template-columns: 1fr 24%; align-items: end; } h1 { grid-row: span 2; } .jump { justify-self: start; } }
`,
};

function poster(id: keyof typeof posters, w: Copy) {
  const layout = `.hero { min-height: max(600px,100svh); display: flex; flex-direction: column; justify-content: space-between; padding-bottom: 7vh; }
.intro { margin-top: 8vh; }
.lead { margin-top: 2rem; }
@media (min-width: 701px) { .lead { max-width: min(40vw, 39ch); } }
@media (max-width: 700px) {
  .hero { position: relative; isolation: isolate; }
  .hero::before { content: ""; position: absolute; inset: 0; z-index: -1; background: linear-gradient(0deg, #130902d9, transparent 74%); }
  .lead { margin-top: 1.25rem; }
}
`;
  return page(header(w) + intro(w), layout + posters[id], photos(id));
}

const frameGrid = `.art { display: grid; grid-template-columns: repeat(2, 1fr); }
.art i { display: block; aspect-ratio: 1; background: url(frames.webp) 0 0 / 201% 201%; }
.art i:nth-child(2) { background-position: right top; }
.art i:nth-child(3) { background-position: left bottom; }
.art i:nth-child(4) { background-position: right bottom; }
`;

function gallery(id: "negative" | "lightbox" | "type" | "projects" | "advisor" | "mood", w: Copy) {
  const mast = header(w) + intro(w);
  switch (id) {
    case "negative": return page(mast + tiles(4), frameGrid + `body { background: #151312; color: #f1eee8; }
.hero { padding: 1.5vw; display: grid; grid-template-columns: 30% 1fr; gap: 2vw; }
.hero > header { align-self: start; }
.intro { align-self: end; }
h1 { font-size: clamp(3.4rem,6vw,10rem); }
.lead { margin-top: 2rem; font-size: clamp(1rem,1.3vw,1.4rem); }
.art { grid-column: 2; grid-row: 1 / 3; gap: .6vw; }
.art i { border-radius: 8px; }
@media (max-width: 800px) { .hero { padding: 0 4vw; display: flex; flex-direction: column; } header { width: 100%; } .intro { align-self: start; } .art { margin-top: 1.5rem; } }
`, photos("frames"));
    case "lightbox": return page(header(w) + tiles(4) + intro(w), frameGrid + `body { background: #0d0c0b; color: #f2ebdf; }
.hero { position: relative; min-height: max(670px,100svh); isolation: isolate; overflow: hidden; display: flex; flex-direction: column; }
.intro { display: grid; justify-items: center; margin-block: auto 0; text-align: center; }
h1 { font-size: 18vw; line-height: .95; margin: 4vw 0 16vh; font-weight: 600; text-shadow: 0 .04em .3em #1116; }
.art { position: absolute; inset: 12% 0 18%; display: flex; align-items: center; justify-content: center; z-index: -1; perspective: 900px; }
.art i { width: 23vw; box-shadow: 0 12px 30px #0006; transform: translateY(13%) rotateY(32deg); }
.art i:first-child { background: url(crimson.webp) 80% center / cover; }
.art i:nth-child(2) { transform: translateY(-20%) rotateY(17deg); }
.art i:nth-child(3) { transform: translateY(24%) rotateY(-17deg); }
.art i:nth-child(4) { transform: translateY(-14%) rotateY(-32deg); }
@media (max-width: 760px) { .art { display: grid; inset: 14% 8% auto; transform: rotate(-9deg); } .art i:nth-child(n) { width: 100%; transform: none; opacity: .82; } h1 { margin-bottom: 12vh; } }
`, photos("frames", "crimson"));
    case "type": return page(mast + tiles(2), `body { background: white; color: #111; }
.hero { padding: 0 3vw; }
header { border-bottom: 2px solid; }
h1 { font-size: 21.5vw; letter-spacing: -.095em; line-height: 1.03; grid-column: 1 / -1; }
h1:lang(zh) { font-size: 18vw; }
.intro { display: grid; grid-template-columns: 1fr auto; gap: 2rem; align-items: end; }
.lead { font-size: clamp(1rem, 1.25vw, 1.35rem); }
.art { display: grid; grid-template-columns: 1fr 1fr; margin-top: 4rem; gap: 1.1vw; }
.art i { aspect-ratio: 1.5; background: url(folio.webp) left center / 302% auto; }
.art i + i { background-position: right center; }
@media (max-width: 700px) { .intro, .art { grid-template-columns: 1fr; gap: .6rem; } .jump { justify-self: start; } }
`, photos("folio"));
    case "projects": return page(mast + tiles(3), `body { background: #f4f0e8; }
.hero { padding: 0 3vw; }
header { border-bottom: 1px solid; }
h1 { font-size: 11.8vw; font-weight: 550; text-transform: uppercase; line-height: 1.25; grid-column: 1 / -1; }
h1:lang(zh) { font-size: 12vw; margin-block: .15em; }
.intro { display: grid; grid-template-columns: 1fr auto; align-items: end; }
.lead { max-width: 46ch; }
.jump { color: #fff; padding: .8rem 1.2rem; background: #b53c1a; border: none; }
.art { margin-top: 3rem; display: grid; grid-template-columns: 1.7fr 1fr .8fr; gap: .6rem; }
.art i { height: 35vw; background: url(spaces.webp) left center / 303% auto; }
.art i:nth-child(2) { background-position: center; }
.art i:last-child { background-position: right center; }
@media (max-width: 700px) { .intro { display: block; } .art { grid-template-columns: 1fr 1fr; } .art i { height: 62vw; } .art i:first-child { grid-column: span 2; } }
`, photos("spaces"));
    case "advisor": return page(mast + tiles(1), `body { background: #f6f6f2; color: #3a362e; }
.hero { min-height: 97svh; padding: 2vw; display: grid; grid-template-columns: 1fr 48%; column-gap: 4vw; }
header { padding-inline: 2vw; align-self: start; }
header strong { font-weight: 400; }
.intro { padding: 2vw; align-self: end; }
h1 { font: 400 clamp(4rem, 8vw, 12rem)/.96 Georgia, serif; }
.lead { margin-top: 2rem; }
.art { grid-row: 1 / 3; grid-column: 2; background: url(spaces.webp) center / max(304%, 74vh) auto; }
@media (max-width: 760px) { .hero { display: block; } .intro { margin-block: 1.1rem; } .art { height: 65svh; } }
`, photos("spaces"));
    case "mood": return page(mast + tiles(6), `body { background: #faf4e8; }
.hero { overflow: hidden; position: relative; isolation: isolate; min-height: max(720px, 98svh); display: flex; flex-direction: column; background-image: linear-gradient(#77653c15 1px, transparent 1px), linear-gradient(90deg,#77653c15 1px, transparent 1px); background-size: 6vw 6vw; }
header strong::before { content: "✱ "; color: #f14c10; }
.intro { margin: auto; text-align: center; }
h1 { font-size: clamp(3rem, 7.8vw, 11rem); max-width: 11ch; font-weight: 650; }
h1:lang(zh) { font-family: Georgia, serif; color: #c73f14; }
.lead { margin: 1.5rem auto 0; max-width: 34ch; }
.jump { background: #191919; color: white; padding: .9rem 1.4rem; border-radius: 2em; }
.art i { position: absolute; z-index: -1; width: 16vw; aspect-ratio: 1; border: .7vw solid white; box-shadow: 0 .3em 1.4em #65341c38; }
.art i:nth-child(1) { background: url(folio.webp) left center / 302% auto; left: 7%; top: 21%; transform: rotate(-10deg); }
.art i:nth-child(2) { background: url(folio.webp) center / 302% auto; right: 4%; top: 18%; transform: rotate(10deg); }
.art i:nth-child(3) { background: url(frames.webp) right bottom / 201%; left: 13%; bottom: 6%; transform: rotate(12deg); }
.art i:nth-child(4) { background: url(folio.webp) right center / 302% auto; right: 14%; bottom: 5%; transform: rotate(-8deg); }
.art i:nth-child(n+5) { border: none; width: 7vw; border-radius: 50%; background: #ff5a1b; display: grid; place-items: center; color: white; font: 5vw/1 Georgia; }
.art i:nth-child(5) { top: 40%; left: 5%; }
.art i:last-child { bottom: 16%; right: 8%; }
.art i:nth-child(n+5)::before { content: "✳"; }
@media (max-width: 820px) { .art i:nth-child(-n+4) { width: min(25vw, 152px); } .art i:nth-child(-n+2) { top: 13%; } .art i:nth-child(n+5) { bottom: 2%; top: auto; } }
`, photos("frames", "folio"));
  }
}

function services(w: Copy, empty: string) {
  const leaf = `<div class="leaves" aria-hidden="true">${"<i></i>".repeat(8)}</div>`;
  const hero = header(w) + `<section>${leaf}<div><p>${w.intro}</p><h1>${w.title}</h1>
  <input type="search" placeholder="${w.more}" aria-label="${w.more}">
  <nav>${w.items.map(([title], i) => `<a href="#item-${i}">${title} ↘</a>`).join("")}</nav>
  <p hidden role="status">${empty}</p></div>${leaf}</section><script src="search.js" defer></script>`;
  const content = `const search = document.querySelector("input");
const topics = [...document.querySelectorAll("details")];
const links = document.querySelectorAll("nav a");
links.forEach((link, i) => link.addEventListener("click", () => { topics[i].open = true; }));
search.oninput = () => {
  const query = search.value.trim().toLowerCase();
  topics.forEach((topic, i) => {
    const match = topic.textContent.toLowerCase().includes(query);
    topic.hidden = links[i].hidden = !match;
    topic.open = match && Boolean(query);
  });
  document.querySelector("[role=status]").hidden = topics.some(topic => !topic.hidden);
};`;
  return page(hero, `body { color: #133838; }
.hero { padding: 0; }
header { margin: 0 5vw; }
header strong::before { content: "◒ "; color: #178769; }
section { position: relative; overflow: hidden; background: #092e32; color: #fff; padding: 6rem 4vw; text-align: center; }
section > div:not(.leaves) { position: relative; z-index: 1; }
h1 { margin: 1rem 0 2rem; font-size: clamp(2.5rem,5.6vw,7rem); }
input { font: inherit; width: min(100%, 32rem); border: none; border-radius: 3rem; padding: 1rem 1.5rem; }
nav { display: flex; flex-wrap: wrap; justify-content: center; gap: 1.6rem; margin: 2rem auto 0; color: #d9ffa8; }
.leaves { display: grid; grid-template-columns: 1fr 1fr; width: 24vw; position: absolute; inset: -8% auto auto -8vw; }
.leaves:last-child { left: auto; right: -8vw; transform: rotate(180deg); }
.leaves i { aspect-ratio: 1; background: #298368; border-radius: 0 100%; }
.leaves i:nth-child(3n) { border-radius: 100% 0; background: #a6db57; }
.leaves i:nth-child(4n) { border-radius: 50%; background: #50b799; }
#more { padding-top: 3rem; }
@media (max-width: 840px) { .leaves { opacity: .3; } section { padding-block: 3rem; } }
`, [{ path: "search.js", content }]);
}

function product(id: "valley" | "blueprint" | "citrus" | "launch", w: Copy, labels: typeof words) {
  const mast = header(w) + intro(w);
  const stages = `<ol>${w.items.map(([name], i) => `<li><a href="#step-${i}">${name}</a></li>`).join("")}</ol>`;
  const links = `ol { display: flex; flex-wrap: wrap; padding: 0; gap: .75rem; list-style: none; }
li a { display: block; padding: .7rem 1.1rem; border-radius: .45rem; border: 1px solid; }
.lead { margin-top: 1.4rem; }
.jump { color: white; border-radius: .55rem; border: none; background: #1e2023; padding: .85rem 1.6rem; }
`;
  switch (id) {
    case "valley": return page(mast + `<ol>${labels.routes.map((route, i) => `<li>${route}<b>${[4, 7, 11][i]} ${labels.unit}</b></li>`).join("")}</ol>`,
      links + `.hero { min-height: max(680px, 100svh); color: #103542; background: url(valley.webp) center / cover; }
.intro { text-align: center; margin-top: 4vh; }
h1 { font-size: clamp(3rem, 7vw, 11rem); font-weight: 600; }
.lead { margin-inline: auto; max-width: 45ch; }
.jump { background: #103542; border-radius: 4rem; }
ol { width: fit-content; margin: 6vh auto 0; justify-content: center; background: #fffd; border-radius: 1.6rem; box-shadow: 0 12px 42px #03263132; padding: 2rem; backdrop-filter: blur(16px); }
li { padding-inline: 2.5vw; flex: 1; }
li + li { border-left: 1px solid #2445; }
li b { display: block; font-size: clamp(1.3rem,3vw,3rem); letter-spacing: -.03em; white-space: nowrap; }
@media (max-width: 600px) { ol { padding: 1rem; } }
`, photos("valley"));
    case "blueprint": {
      const layer = (offset: number, color: string) => `<g transform="translate(0 ${offset})" fill="${color}">
  <path d="M40 128l180 94 180-94v46L220 268 40 174Z"/><path d="M40 128 220 34l180 94-180 94Z"/>
  <path fill="none" d="M100 97l180 94v46m-120-171 180 94v46M100 206v-46l180-94M160 237v-46l180-94M220 222v46"/></g>`;
      const blocks = `<svg aria-hidden="true" viewBox="0 0 440 470" stroke="#172033" stroke-width="1.4">
  ${layer(172, "#f5f5ea")}${layer(94, "#3858ff")}${layer(0, "#fff")}</svg>`;
      return page(mast + blocks, links + `body { background: #fdfdfa; }
.hero { display: grid; grid-template-columns: 1fr 45%; align-items: center; border-bottom: 1px solid; padding-bottom: 0; }
header { grid-column: 1 / -1; border-bottom: 1px solid; }
header strong::before { content: "⬡ "; color: #1c43ed; }
.intro { padding-block: 5rem; }
h1 { font: 400 clamp(3.4rem, 7.2vw, 10rem)/1.03 Georgia, serif; max-width: 10ch; }
.jump { background: #2449e9; }
svg { width: 100%; padding: 2vw; background: repeating-linear-gradient(30deg,#17203312 0 1px,transparent 1px 35px), repeating-linear-gradient(-30deg,#17203312 0 1px,transparent 1px 35px); }
@media (max-width: 720px) { .hero { display: block; } .intro { padding-block: 2rem; } }
`);
    }
    case "citrus": return page(mast + stages, links + `body { background: #fff6e9; }
.hero { background: #f95f1e; padding-bottom: 5vw; }
header strong { font: 400 2.25rem Georgia, serif; }
header a { color: white; background: #151614; border-color: #151614; }
.intro { margin-top: 2vw; padding: 6vw 4vw; background: #fffaf0; border-radius: 2rem 2rem 0 0; text-align: center; }
h1 { margin: auto; font: 400 clamp(3.4rem,7.7vw,10rem)/.98 Georgia, serif; max-width: 14ch; }
h1:lang(zh) { max-width: 5.2em; text-wrap: wrap; }
.lead { margin-inline: auto; }
ol { margin: 0; justify-content: center; padding: 0 3vw 4vw; background: #fffaf0; border-radius: 0 0 2rem 2rem; }
li { font-size: clamp(1rem, 2vw, 2rem); background: #c0e4c6; transform: rotate(-5deg); border-radius: .45rem; }
li:nth-child(2) { transform: translateY(-12%); background: #ffb0b8; }
li:last-child { transform: rotate(4deg); background: #9dbaf5; }
@media (max-width: 600px) { .intro { padding: 4rem 1rem 3rem; } ol { padding-bottom: 2rem; } }
`);
    case "launch": return page(mast + stages, links + `body { background: #f6f5f1; }
.hero { margin: 0 4vw; border-inline: 1px solid #ccc; padding: 0; }
header { border-bottom: 1px solid #ccc; padding-inline: 3vw; }
header strong::before { content: "✳ "; color: #e74100; }
.intro { padding: 5.5vw; }
h1 { max-width: 18ch; font-size: clamp(3rem,7vw,9rem); font-weight: 550; }
h1::first-line { color: #bc3800; }
ol { padding: 4vw 7vw; gap: 0; margin: 0; background: linear-gradient(#16161612 1px, transparent 1px), linear-gradient(90deg,#16161612 1px, transparent 1px); background-size: 6vw 6vw; }
li { flex: 1; margin-top: 6rem; }
li:nth-child(2) { margin-top: 3rem; }
li:last-child { margin-top: 0; }
li a { font-size: clamp(1.1rem,2vw,2rem); background: #ffd8be; border-color: #ff7a45; color: #862600; border-radius: 0; }
li a::before { content: "↗　"; }
details:has(:target) { color: #aa3400; }
@media (max-width: 650px) { ol { padding-inline: 0; } li a { padding: .4rem; } }
`);
  }
}

function layout(id: Showcase, w: Copy, labels: typeof words) {
  switch (id) {
    case "cinema":
    case "tower":
    case "crimson":
    case "puppet": return poster(id, w);
    case "services": return services(w, labels.empty);
    case "blueprint":
    case "citrus":
    case "launch":
    case "valley": return product(id, w, labels);
    default: return gallery(id, w);
  }
}

export function showcaseHome(id: Showcase, labels: typeof words) {
  const w = labels[id];
  const { hero, style, assets } = layout(id, w, labels);
  const body = `<main id="top">
<div class="hero">${hero}</div>
<div id="more"><h2>${w.more}</h2>${w.items.map(([title, text], i) => `
  <details id="item-${i}"><summary id="step-${i}"><small>0${i + 1}</small>${title}</summary><p>${text}</p></details>`).join("")}
</div>
<footer>${contact(w)}<a href="#top">${labels.back} ↑</a></footer>
</main>`;
  return { body, css: base + style, assets };
}
