import { photos } from "./starter-art.ts";
import type english from "./template-words.ts";

type Words = typeof english;

const base = `* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 "Helvetica Neue", Arial, sans-serif; }
h1, h2, h3, p, figure { margin: 0; }
a { color: inherit; text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: .3em; }
summary { cursor: pointer; }
header, nav, footer, .row { display: flex; align-items: center; justify-content: space-between; gap: 1.25rem; flex-wrap: wrap; }
header, footer { padding-block: 1.5rem; }
small { font-size: .82rem; letter-spacing: .04em; }
h1 { font-weight: 400; letter-spacing: -.065em; line-height: 1.04; }
:lang(zh) h1 { letter-spacing: 0; }
h2 { font-weight: 500; letter-spacing: -.035em; }
:focus-visible { outline: 3px solid currentColor; outline-offset: 5px; }
@media (max-width: 600px) { header, nav, footer { gap: .8rem; font-size: .85rem; } }
`;

export function studioHome(w: Words["studio"]) {
  const body = `<main id="top">
<section class="cover">
  <header><strong>◩　${w.name}</strong><nav><a href="#house">${w.work}</a><a href="#studio">${w.info}</a></nav><a href="#contact">${w.contact} ↗</a></header>
  <div class="mast"><h1>${w.name}</h1><div class="row"><small>01 — 03</small><i></i><small>${w.discipline}</small></div></div>
  <div class="row credit"><div><small>${w.year}</small><h2>${w.title}　/　${w.city}</h2></div><a href="#house">${w.next} ↓</a></div>
</section>
<section class="project" id="house"><div><small>01　/　${w.title}</small><h2>${w.headline}</h2><p>${w.story}</p><p>${w.materials}</p></div><img src="studio.webp" alt="${w.image}" loading="lazy"></section>
<section class="project" id="studio"><small>02　/　${w.info}</small><h2>${w.practice}</h2></section>
<footer id="contact"><small>03　/　${w.contact}</small><a href="mailto:studio@example.com">${w.contact} ↗</a><a href="#top">${w.back} ↑</a></footer>
</main>`;
  const css = base + `body { background: #eae6dc; color: #28251d; }
.cover { display: flex; flex-direction: column; justify-content: space-between; min-height: max(560px, 100svh); color: #fffcf3; padding: 0 5vw 5vh; background: linear-gradient(#100d0a77, #170e0633 48%, #0a0600b3), url(studio.webp) center / cover; }
header { border-bottom: 1px solid #ffffff66; }
header strong { font-size: 1.25rem; font-weight: 500; letter-spacing: -.025em; }
.mast { margin-block: 8vh; }
h1 { font-size: clamp(4rem, 19vw, 32rem); margin-left: -.045em; }
:lang(zh) h1 { margin-bottom: .18em; font-size: clamp(3.5rem, 15.2vw, 24rem); }
.mast .row { text-transform: uppercase; margin-top: .8rem; }
.mast i { height: 1px; background: #fff9; flex: 1; }
.credit h2 { font-size: clamp(1rem, 2vw, 1.5rem); }
.credit a { padding: .7rem 1.2rem; border: 1px solid #fffcf380; border-radius: 3rem; }
.project { margin: 0 5vw; padding: 9vw 0; border-bottom: 1px solid #28251d66; display: grid; grid-template-columns: 2fr 3fr; align-items: start; gap: 6vw; }
.project h2 { font: 400 clamp(2rem, 4vw, 5rem)/1.14 Georgia, serif; margin: 1rem 0; }
.project p { max-width: 36ch; margin-top: 2rem; }
img { width: 100%; aspect-ratio: 5/4; object-fit: cover; object-position: right; }
footer { margin: 0 5vw; }
@media (max-width: 640px) { .project { grid-template-columns: 1fr; } header nav { order: 3; width: 100%; justify-content: start; } .cover { background-position: 34% center; } }
`;
  return { body, css, assets: photos("studio") };
}

export function portfolioHome(w: Words["folio"]) {
  const body = `<header><strong>✳　${w.name}</strong><span>${w.role}</span><nav><a href="#about">${w.about}</a><a href="mailto:hello@example.com">${w.contact} ↗</a></nav></header>
<main>
  <div class="row"><h1>${w.title}<sup>03</sup></h1><p>${w.intro}</p></div>
  <section aria-label="${w.image}">${w.titles.map((title, i) => `
    <article><div class="photo" role="img" aria-label="${title}"></div>
      <details><summary><small>0${i + 1}</small>${title}<span>${w.kinds[i]}</span></summary><p>${w.captions[i]}</p></details>
    </article>`).join("")}
  </section>
</main>
<footer id="about"><span>${w.name}　/　${w.place}</span><a href="mailto:hello@example.com">${w.contact} ↗</a></footer>`;
  const css = base + `body { background: #faf9f5; color: #171817; padding-inline: 4vw; }
header { border-bottom: 1px solid; font-size: .9rem; }
header strong { font-size: 1.3rem; letter-spacing: -.035em; }
main .row { padding-block: 4vw 3vw; align-items: end; }
h1 { font: 400 clamp(3rem, 9.4vw, 14rem)/1 Georgia, serif; letter-spacing: -.075em; }
sup { font: 400 .29em/1 Arial, sans-serif; vertical-align: top; display: inline-block; margin: .35em 0 0 .18em; letter-spacing: -.04em; }
p { font-size: clamp(1rem, 1.3vw, 1.3rem); max-width: 29ch; }
section { display: grid; grid-template-columns: 1fr 1.16fr 1fr; gap: 1.2vw; margin-bottom: 5vw; }
article { padding-top: 7vw; }
article:nth-child(2) { padding-top: 0; }
.photo { height: 26vw; background: url(folio.webp) left center / 301% auto no-repeat; border-radius: 4px; }
article:nth-child(2) .photo { height: 33vw; background-position: center; }
article:nth-child(3) .photo { background-position: right; }
summary { list-style: none; display: flex; align-items: baseline; gap: .8rem; padding: .8rem 0; font-size: 1.35rem; }
summary span { margin-left: auto; font-size: .8rem; }
summary::after { content: "+"; }
details[open] summary::after { content: "−"; }
footer { border-top: 1px solid; }
@media (max-width: 700px) { section { grid-template-columns: 1fr; } main .row { padding-block: 3rem; } article { padding: 0; } .photo, article:nth-child(2) .photo { height: 90vw; } }
`;
  return { body, css, assets: photos("folio") };
}

export function teamHome(w: Words["hub"]) {
  const body = `<header id="top"><strong>◒　${w.name}　/　${w.home}</strong><nav><a href="#stories">${w.news}</a><a href="#week">${w.schedule}</a><a href="#resources">${w.links}</a></nav></header>
<main>
  <section class="cover"><h1>${w.title}</h1><p>${w.subtitle}</p>
    <nav>${[w.guide, w.people, w.help].map((label, i) => `<a href="#resource-${i}">${label}　↓</a>`).join("")}</nav>
  </section>
  <section id="stories"><h2>${w.news}</h2><div class="grid">${w.stories.map((story, i) => `
    <article><div class="photo"></div><small>0${i + 1}　/　${w.topics[i]}</small>
    <details><summary>${story}</summary><p>${w.text[i]}</p></details></article>`).join("")}
  </div></section>
  <section id="week"><h2>${w.schedule}</h2>${w.events.map((event, i) => `
    <div class="row"><small>${w.days[i]}　${["09:30", "14:00", "16:00"][i]}</small><strong>${event}</strong><span>${w.rooms[i]}</span></div>`).join("")}
  </section>
  <section id="resources"><h2>${w.links}</h2><div class="grid">${[w.guide, w.people, w.help].map((label, i) => `
    <article id="resource-${i}"><h3>${label}</h3><p>${w.actions[i]}</p>${i === 1 ? w.teams.map((team, j) => `<a href="mailto:${["ops", "design", "people"][j]}@example.com">${team} ↗</a>`).join(" ") : `<a href="mailto:${i ? "support" : "people"}@example.com">${i ? w.contact : w.teams[2]} ↗</a>`}</article>`).join("")}
  </div></section>
</main>
<footer><strong>${w.name}</strong><a href="#top">${w.back} ↑</a></footer>`;
  const css = base + `body { background: #071f26; color: #f4faf6; }
header, section, footer { padding-inline: 6vw; }
header { background: #04171b; }
header strong { font-size: 1.15rem; }
.cover { background: linear-gradient(90deg,#03181ca8,transparent), url(hub.webp) 50% 50% / cover; padding-block: clamp(3rem, 7vw, 8rem) 3rem; }
h1 { font-size: clamp(3rem, 6.8vw, 9rem); font-weight: 600; }
.cover p { text-wrap: balance; font-size: 1.12rem; margin: .9rem 0 3.6rem; }
.cover nav { justify-content: start; gap: .8rem; }
.cover a { background: #09292dca; border-radius: 4rem; padding: .8rem 1.4rem; border: 1px solid #fff5; backdrop-filter: blur(12px); }
.cover a:first-child { background: #c7f9df; color: #062027; }
section { padding-block: 2.6rem; }
h2 { font-size: clamp(1.65rem, 2.3vw, 3rem); margin-bottom: 1.2rem; }
.grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 2vw; }
.photo { background: url(folio.webp) center / 302% auto; aspect-ratio: 2; border-radius: 14px; margin-bottom: 1rem; }
article:nth-child(2) .photo { background: url(studio.webp) center / cover; }
article:nth-child(3) .photo { background: url(folio.webp) left 40% / 302% auto; }
small, article a { color: #a6e3cc; }
summary { font-size: 1.25rem; font-weight: 500; list-style: none; }
summary::after { content: "+"; float: right; }
details[open] summary::after { content: "−"; }
article p { margin: .8rem 0; color: #d3dfdf; }
#week, footer { background: #0c2c33; }
.row { border-top: 1px solid #ffffff45; padding-block: 1rem; }
.row strong { flex: 1; }
#resources article { padding: 1.35rem; border: 1px solid #fff3; border-radius: 14px; }
article:target { border-color: #a6e3cc !important; }
@media (max-width: 720px) { .grid { grid-template-columns: 1fr; gap: 2rem; } .cover a { font-size: .85rem; padding: .65rem .8rem; } .row { gap: .7rem; } .cover { background-position: 22% center; } }
`;
  return { body, css, assets: photos("hub", "studio", "folio") };
}
