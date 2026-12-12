import { imageEmojiPattern, imageEmojiUrl } from "@open-workspace/chat-contracts";
import { text } from "@open-workspace/intl/text";
import { useRef, useState, type ReactNode } from "react";
import "./animated-emoji.css";

// Each drawing is an optional presentation of one complete Unicode grapheme. Keep the original
// character in the text layer for selection, copy, screen readers and clients without the artwork.
const heart = <path fill="#ff375d" d="M24 43C19 39 3 29 3 16 3 3 18 1 24 12 30 1 45 3 45 16 45 29 29 39 24 43Z"/>;
const star = <path fill="#ffcb2e" stroke="#f4981c" strokeWidth="2" strokeLinejoin="round" d="M24 3 30 16 45 18 34 29 37 44 24 37 11 44 14 29 3 18 18 16Z"/>;
const eyes = <g className="blink" fill="#472336"><ellipse cx="16" cy="20" rx="2.7" ry="4"/><ellipse cx="32" cy="20" rx="2.7" ry="4"/></g>;
const smile = <path d="M13 27Q24 31 35 27C34 41 14 41 13 27Z" fill="#512235"/>;
const grin = <path d="M11 19Q16 12 21 19M27 19Q32 12 37 19" fill="none" stroke="#472336" strokeWidth="3.5" strokeLinecap="round"/>;
const tear = <path fill="#32bcff" d="M10 22Q-3 29 3 34C10 38 12 29 10 22Z"/>;
const palm = <path fill="#ffcb34" stroke="#e89120" strokeWidth="1.5" strokeLinejoin="round"
  d="M14 40 4 24C2 19 6 17 9 20L14 26 11 9C10 5 15 4 16 8L19 21 18 5C18 1 23 1 24 5L25 20 26 6C27 2 32 3 32 7L31 21 34 11C35 7 40 9 39 13L37 31Q36 45 22 45Z"/>;
const glint = <path fill="#ffbd12" d="M24 1Q26 22 43 24 26 26 24 47 22 26 5 24 22 22 24 1Z"/>;
const rays = <path className="pulse" fill="none" stroke="#f79117" strokeWidth="3" strokeLinecap="round" d="M24 3V8M14 6 17 10M34 6 31 10"/>;

function face(features: ReactNode, color = "#ffcf38") {
  return <g className="bob">
    <circle cx="24" cy="25" r="21" fill={color === "#ffcf38" ? "#f59a20" : "#d93448"}/>
    <circle cx="24" cy="23" r="20.5" fill={color}/>
    <path d="M10 13Q14 7 21 7" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" opacity=".55"/>
    {features}
  </g>;
}

const artwork = new Map<string, ReactNode>([
  ["👍", <g className="pop">
    <path fill="#ffcc36" stroke="#e9941e" strokeWidth="1.5" d="M12 20Q22 16 24 5C25 0 32 4 31 10L29 17H40Q48 18 43 25L40 38Q39 43 32 43H21L12 40Z"/>
    <path stroke="#ed941d" strokeWidth="2" strokeLinecap="round" d="M43 25H36M42 31H35M40 37H34"/>
    <rect x="3" y="18" width="11" height="26" rx="4" fill="#4285f4"/><circle cx="8.5" cy="38" r="1.6" fill="white"/>
  </g>],
  ["❤️", <g className="pulse">{heart}<path d="M9 16Q10 10 16 11" stroke="white" strokeWidth="3" strokeLinecap="round" fill="none"/></g>],
  ["😂", face(<>{grin}{smile}<g className="fall">{tear}<g transform="translate(48 0) scale(-1 1)">{tear}</g></g></>)],
  ["🎉", <>
    <g className="pop"><path d="M3 45 11 16 32 37Z" fill="#ffb51b"/><path d="m9 23 16 16-7 2L7 30Zm-4 14 6 6-8 2Z" fill="#f93881"/>
      <ellipse cx="21.5" cy="26.5" rx="15" ry="5" transform="rotate(45 21.5 26.5)" fill="#782fbe"/></g>
    <g className="burst" fill="none" strokeLinecap="round" strokeWidth="3.5">
      <path stroke="#f93881" d="M22 23Q24 12 32 15T44 9"/><path stroke="#16b7cb" d="M18 19Q12 11 21 5"/>
      <path stroke="#9551ee" d="m30 27 10-3"/><path stroke="#ffb51b" d="m31 6 1-2m9 30 2 1M6 9l-2-2"/>
    </g>
  </>],
  ["🔥", <g className="flicker">
    <path fill="#ff5421" d="M24 46C8 46 1 31 11 16Q11 23 16 23C23 18 16 10 26 1Q25 13 35 18L37 11C51 32 39 46 24 46Z"/>
    <path className="pulse" fill="#ffdc3a" d="M24 44C15 44 12 36 18 28L21 32 26 19Q42 42 24 44Z"/>
  </g>],
  ["😍", face(<><g className="pulse"><g transform="translate(6 10) scale(.38)">{heart}</g><g transform="translate(24 10) scale(.38)">{heart}</g></g>{smile}</>)],
  ["🚀", <g className="launch">
    <path className="flicker" fill="#ff671b" d="M14 28Q3 30 2 46 18 45 20 34Z"/><path fill="#ffe33c" d="M15 32 7 41 17 37Z"/>
    <path fill="#f33f68" d="M10 27 2 25Q5 15 21 15L33 27Q33 43 23 46L21 38Z"/>
    <path fill="#bacafa" d="M10 27Q22 3 45 3 45 26 21 38Z"/><path fill="#f4f8ff" d="M10 27Q22 3 45 3L15 32Z"/>
    <path fill="#f33f68" d="M30 6Q36 3 45 3 45 11 42 18Z"/><circle cx="28" cy="20" r="6" fill="#2c4689"/><circle cx="28" cy="20" r="4" fill="#32d7fa"/>
  </g>],
  ["👀", <>{[12, 36].map((x) => <g key={x}>
    <ellipse cx={x} cy="24" rx="10.5" ry="16" stroke="#9dabcc" strokeWidth="2" fill="#fff"/>
    <g className="look"><ellipse cx={x} cy="25" rx="6.5" ry="10" fill="#282143"/><circle cx={x - 2} cy="21" r="2.4" fill="white"/></g>
  </g>)}</>],
  ["⭐", <g className="pop">{star}<g transform="translate(5 6) scale(.8)">{eyes}</g><path d="M20 28Q24 33 28 28" fill="none" stroke="#773519" strokeWidth="2.5" strokeLinecap="round"/></g>],
  ["😀", face(<>{eyes}{smile}<path d="M15 28Q24 30 33 28L31 31H17Z" fill="#fff"/></>)],
  ["😉", face(<><path d="M11 21Q16 15 21 21M16 30Q26 37 34 27" fill="none" stroke="#472336" strokeWidth="3.5" strokeLinecap="round"/><ellipse className="blink" cx="32" cy="20" rx="3" ry="4.5" fill="#472336"/></>)],
  ["😎", face(<><path fill="#262542" d="M5 15H43L41 24Q33 31 27 24L25 19H23L21 24Q15 31 7 24Z"/><path stroke="#839ae0" strokeWidth="3" d="m11 22 5-5m15 5 5-5"/><path d="M17 32Q26 37 33 30" fill="none" stroke="#472336" strokeWidth="3" strokeLinecap="round"/></>)],
  ["😮", face(<>{eyes}<ellipse className="pulse" fill="#512235" cx="24" cy="33" rx="5" ry="6"/></>)],
  ["😢", face(<>{eyes}<path d="M17 35Q24 27 31 35" fill="none" stroke="#472336" strokeWidth="3" strokeLinecap="round"/><g className="fall" transform="translate(4 0)">{tear}</g></>)],
  ["😡", face(<>{eyes}<path d="m10 13 10 5m8 0 10-5M17 35Q24 27 31 35" fill="none" stroke="#472336" strokeWidth="3.5" strokeLinecap="round"/></>, "#ff6552")],
  ["💡", <><g className="pulse"><path fill="#ffcf24" d="M17 34C17 27 10 26 10 17A14 14 0 0 1 38 17C38 26 31 27 31 34Z"/><path d="M22 33 18 18 24 22 30 18 26 33" fill="none" stroke="white" strokeWidth="3"/></g><path fill="#687da4" d="M17 34H31V40L26 45H22L17 40Z"/><path stroke="#d2def5" strokeWidth="2" d="m17 39 14-2"/></>],
  ["✅", <g className="pop"><rect x="3" y="3" width="42" height="42" rx="12" fill="#10b67c"/><path className="tick" d="m12 24 8 8 16-17" fill="none" stroke="white" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round"/></g>],
  ["👋", <>
    <g transform="translate(8 1) rotate(-18 24 24) scale(.9)"><g className="wave">{palm}</g></g>
    <path d="M4 20Q3 12 9 8M38 40Q44 37 44 29" fill="none" stroke="#4d93f6" strokeWidth="3" strokeLinecap="round"/>
  </>],
  ["👏", <>{rays}
    <g transform="translate(7 11) scale(.72) rotate(-33 24 24)">{palm}</g>
    <g transform="translate(9 12) scale(.76) rotate(-14 24 24)"><g className="clap">{palm}</g></g>
  </>],
  ["🙌", <>{rays}<g className="bob">
    <g transform="translate(0 12) scale(.58 .77)">{palm}</g>
    <g transform="translate(48 12) scale(-.58 .77)">{palm}</g>
  </g></>],
  ["✨", <>
    <g transform="translate(12 5) scale(.84)"><g className="pulse">{glint}</g></g>
    <g transform="translate(1 0) scale(.45)"><g className="pop">{glint}</g></g>
    <g transform="translate(0 29) scale(.38)"><g className="pop">{glint}</g></g>
  </>],
  ["💯", <g className="pop" fill="none" stroke="#f32b44" strokeWidth="3.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 19 13 11 6 33M18 39 38 35M10 44 32 41"/>
    {[22, 36].map((x) => <ellipse key={x} cx={x} cy="19" rx="5" ry="12" transform={`rotate(20 ${x} 19)`}/>)}
  </g>],
  ["🎯", <>
    <circle cx="21" cy="27" r="19" fill="#f63452"/><circle cx="21" cy="27" r="14" fill="#fff"/>
    <circle cx="21" cy="27" r="9" fill="#f63452"/><circle cx="21" cy="27" r="4" fill="#fff"/>
    <g className="dart"><path d="M21 27 39 9" stroke="#413462" strokeWidth="4" strokeLinecap="round"/><path d="M33 15V8L41 1V7H47L40 15Z" fill="#23bde4"/></g>
  </>],
  ["🥳", <>
    <g transform="translate(2 6) scale(.86)">{face(<>{grin}<circle cx="27" cy="31" r="4" fill="#562033"/></>)}</g>
    <g className="pop"><path d="M1 2 24 9 7 22Z" fill="#9a52ed"/><circle cx="4" cy="4" r="3.5" fill="#ff4462"/>
      <path d="M26 32 41 36Q46 37 44 31" fill="none" stroke="#00bad4" strokeWidth="4" strokeLinecap="round"/></g>
    <path stroke="#fb516b" strokeWidth="3" strokeLinecap="round" d="m34 6 1-3m6 12 4-2M4 37l-1 3"/>
  </>],
]);

export const animatedEmoji = [...artwork.keys()];

export function isSingleEmoji(value: string) {
  const token = value.trim();
  if (imageEmojiUrl(token)) return true;
  // Count joined families, flags, skin tones and keycaps as one visible character.
  return /^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|[\d#*]\uFE0F?\u20E3)/u.test(token) && text.count(token) === 1;
}

function ImageEmoji({ value, src }: { value: string; src: string }) {
  const [failed, setFailed] = useState(false);
  const still = useRef<HTMLCanvasElement>(null);
  if (failed) return <span className="ch-missing-emoji" title={value}>{value}</span>;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const image = <img className="ch-image-emoji" src={src} alt={value} title={value} loading="lazy" decoding="async"
    onError={() => setFailed(true)} onLoad={event => {
      // Drawing an animated image to a canvas uses its default frame.
      if (!still.current) return;
      const element = event.currentTarget;
      const scale = 128 / Math.max(element.naturalWidth, element.naturalHeight);
      const w = element.naturalWidth * scale;
      const h = element.naturalHeight * scale;
      still.current.getContext("2d")?.drawImage(element, (128 - w) / 2, (128 - h) / 2, w, h);
    }}/>;
  if (!reduce) return image;
  return <span className="ch-still-emoji">{image}<canvas ref={still} width={128} height={128} aria-hidden="true"/></span>;
}

export function EmojiGlyph({ value }: { value: string }) {
  const src = imageEmojiUrl(value);
  if (src) return <ImageEmoji key={src} value={value} src={src}/>;
  const drawing = artwork.get(value);
  if (!drawing) return value;
  return <span className="ch-motion"><span>{value}</span><svg viewBox="0 0 48 48" aria-hidden="true">{drawing}</svg></span>;
}

export function emojiText(value: string) {
  if (!value.includes(":")) return unicodeText(value);
  const parts: ReactNode[] = [];
  let start = 0;
  for (const match of value.matchAll(imageEmojiPattern)) {
    const src = imageEmojiUrl(match[0]);
    if (!src) continue;
    parts.push(unicodeText(value.slice(start, match.index)), <ImageEmoji key={match.index + src} value={match[0]} src={src}/>);
    start = match.index + match[0].length;
    if (parts.length >= 48) break;
  }
  parts.push(unicodeText(value.slice(start)));
  return parts;
}

function unicodeText(value: string) {
  if (!animatedEmoji.some((glyph) => value.includes(glyph))) return value;
  // Keep adjoining modifiers, variation selectors and joiners together. Limit SVG work in long pastes.
  const parts: ReactNode[] = [];
  let start = 0;
  for (const { segment, index } of text.provider.segment(value, undefined, "grapheme")) {
    if (!artwork.has(segment)) continue;
    parts.push(value.slice(start, index), <EmojiGlyph key={index} value={segment}/>);
    start = index + segment.length;
    if (parts.length >= animatedEmoji.length * 2) break;
  }
  parts.push(value.slice(start));
  return parts;
}
