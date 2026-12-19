import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import { useSession } from "@open-workspace/client-core/account";
import { describe } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { Cover, RestrictedFileCover } from "@open-workspace/client-core/covers";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { download, errorText } from "@open-workspace/client-core/shell";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CalendarDays, Download, Lock, X } from "@open-workspace/client-core/ui/icons";
import { extension, uploadFormatLabel, uploadIcon } from "@open-workspace/client-core/uploads";
import {
  extractSafeHtmlText,
  isPlainMimePart,
  MAIL_HTML_MIME_PART,
  MAIL_PLAIN_MIME_PART,
  normalizeMailBodyText,
  splitMailParagraphs,
  type MailAttachment,
  type MailCalendarInvite,
  type MailCard,
  type MailMessage,
  type MailPreview,
} from "@open-workspace/mail-contracts";
import { blobOf, mailApi, type DeliveryAnswer, type RemoteImage } from "./api";
import { cardIcon } from "./cards";
import { deliveryDetail } from "./delivery";
import { stripTrailingCardLinksHtml } from "./rich-text";
import { fullTime } from "./when";

const useReaderZone = () => useLocalizationPreferences()?.context.timeZone ?? deviceTimeZone();

export function MailAttachmentName({ file }: { file: Pick<MailAttachment, "name" | "type"> }) {
  const upload = { name: file.name, mediaType: file.type };
  const Icon = uploadIcon(upload);
  const format = !extension(file.name) && uploadFormatLabel(upload);
  return <><Icon size={20} aria-hidden/><span className="ml-file-name" title={file.name}>{file.name}</span>{format && <small>{format}</small>}</>;
}

export interface MailAnchorHighlight {
  messageId: string;
  mimePart: string;
  startOffset: number;
  quote?: PassageAnchorQuote;
  status: "exact" | "moved";
}

/*
 * What Web Mail draws of a message it reads (E4): its HTML, cleaned on the server, in a frame that runs nothing and
 * fetches nothing (MAIL-060); its remote pictures held back until the reader asks, then fetched through the workspace
 * (MAT-10); the cards of the workspace's files it links to, each as the reader may see it now (MAIL-050, MAT-09); an
 * attached message opened in place (MAIL-040); each recipient's delivery under a sent message (MAIL-030).
 */

/** The frame's own rules: pictures from data addresses only, inline styles, nothing else; links open in a new tab. */
const FRAME_HEAD = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">`
  + `<base target="_blank"><style>html,body{margin:0;padding:0}body{font:14px/20px Arial,Helvetica,sans-serif;color:#1f1f1f;overflow-wrap:anywhere}img{max-width:100%;height:auto}[data-anchor-highlight="true"]{background:var(--ow-color-warning-container);color:var(--ow-color-on-warning-container);border-radius:var(--ow-radius-xs,4px);padding:1px 4px;box-shadow:inset 3px 0 0 var(--ow-color-primary)}</style>`;
const FRAME_ANCHOR_TOKENS = [
  "--ow-color-warning-container",
  "--ow-color-on-warning-container",
  "--ow-color-primary",
  "--ow-radius-xs",
] as const;

function syncFrameHighlightTokens(frameEl: HTMLIFrameElement, doc: Document) {
  const computed = window.getComputedStyle(frameEl);
  for (const token of FRAME_ANCHOR_TOKENS) {
    const value = computed.getPropertyValue(token).trim();
    if (value) doc.documentElement.style.setProperty(token, value);
  }
}
const unescape = (value: string) => value.replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const dataUrl = (type: string, content: string) => `data:${type};base64,${content}`;
const quote = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Puts the pictures that are known in place of their placeholders; only data addresses go in. */
export function filled(html: string, inline: Record<string, string>, remote: Record<number, string>) {
  return html
    .replace(/data-cid="([^"]*)"/g, (whole, cid: string) => inline[unescape(cid)]?.startsWith("data:image/") ? `src="${quote(inline[unescape(cid)])}"` : whole)
    .replace(/data-remote="(\d+)"/g, (whole, index: string) => remote[Number(index)]?.startsWith("data:image/") ? `src="${quote(remote[Number(index)])}"` : whole);
}

function clearHtmlHighlight(doc: Document) {
  for (const mark of [...doc.querySelectorAll('mark[data-anchor-highlight="true"], mark[data-anchor-generated="true"]')]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
  for (const el of [...doc.querySelectorAll('[data-anchor-highlight="true"]')]) {
    el.removeAttribute("data-anchor-highlight");
    el.removeAttribute("data-anchor-part");
    el.removeAttribute("data-anchor-offset");
    el.removeAttribute("data-anchor-status");
  }
}

function chooseBestOccurrence(haystack: string, needle: string, quote?: PassageAnchorQuote): number {
  const candidates: number[] = [];
  let cursor = 0;
  while (cursor <= haystack.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) break;
    candidates.push(idx);
    cursor = idx + 1;
  }
  if (candidates.length === 0) return -1;
  if (candidates.length === 1 || (!quote?.prefix && !quote?.suffix)) return candidates[0];

  const normPrefix = quote.prefix ? quote.prefix.replace(/\s+/g, " ") : "";
  const normSuffix = quote.suffix ? quote.suffix.replace(/\s+/g, " ") : "";
  let best = candidates[0];
  let bestScore = -1;
  for (const idx of candidates) {
    let score = 0;
    if (normPrefix) {
      const before = haystack.slice(Math.max(0, idx - normPrefix.length), idx);
      if (before === normPrefix) score += 2;
      else if (before.endsWith(normPrefix.slice(-Math.min(8, normPrefix.length)))) score += 1;
    }
    if (normSuffix) {
      const afterStart = idx + needle.length;
      const after = haystack.slice(afterStart, afterStart + normSuffix.length);
      if (after === normSuffix) score += 2;
      else if (after.startsWith(normSuffix.slice(0, Math.min(8, normSuffix.length)))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = idx;
    }
  }
  return best;
}

function wrapMatchedTextNodes(doc: Document, root: HTMLElement, target: string, highlight: MailAnchorHighlight): HTMLElement | undefined {
  const segments: { node: Text; start: number; end: number }[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const value = node.nodeValue ?? "";
    if (!value.length) continue;
    segments.push({ node, start: total, end: total + value.length });
    total += value.length;
  }
  if (!segments.length) return undefined;

  const concat = segments.map((seg) => seg.node.nodeValue ?? "").join("");
  let matchStart = chooseBestOccurrence(concat, target, highlight.quote);
  let matchEnd = matchStart >= 0 ? matchStart + target.length : -1;

  if (matchStart < 0) {
    // Collapse whitespace runs across concatenated text nodes while mapping back to raw UTF-16 indices.
    const normChars: string[] = [];
    const normStart: number[] = [];
    const normEnd: number[] = [];
    let i = 0;
    while (i < concat.length) {
      if (/\s/.test(concat[i])) {
        const wsStart = i;
        while (i < concat.length && /\s/.test(concat[i])) i++;
        if (normChars.length > 0 && i < concat.length) {
          normChars.push(" ");
          normStart.push(wsStart);
          normEnd.push(i);
        }
      } else {
        normChars.push(concat[i]);
        normStart.push(i);
        normEnd.push(i + 1);
        i++;
      }
    }
    const normText = normChars.join("");
    const normTarget = target.replace(/\s+/g, " ").trim();
    const normIdx = normTarget ? chooseBestOccurrence(normText, normTarget, highlight.quote) : -1;
    if (normIdx >= 0) {
      matchStart = normStart[normIdx];
      matchEnd = normEnd[normIdx + normTarget.length - 1];
    }
  }

  if (matchStart < 0 || matchEnd <= matchStart) return undefined;

  let firstMark: HTMLElement | undefined;
  for (const seg of segments) {
    if (seg.end <= matchStart || seg.start >= matchEnd) continue;
    const parent = seg.node.parentNode;
    if (!parent) continue;
    const sliceStart = Math.max(0, matchStart - seg.start);
    const sliceEnd = Math.min(seg.node.length, matchEnd - seg.start);
    if (sliceEnd <= sliceStart) continue;
    const raw = seg.node.nodeValue ?? "";
    const before = raw.slice(0, sliceStart);
    const matched = raw.slice(sliceStart, sliceEnd);
    const after = raw.slice(sliceEnd);
    const mark = doc.createElement("mark");
    mark.setAttribute("data-anchor-generated", "true");
    mark.setAttribute("data-anchor-highlight", "true");
    mark.setAttribute("data-anchor-part", highlight.mimePart);
    mark.setAttribute("data-anchor-offset", String(highlight.startOffset));
    mark.setAttribute("data-anchor-status", highlight.status);
    mark.textContent = matched;
    if (before) parent.insertBefore(doc.createTextNode(before), seg.node);
    parent.insertBefore(mark, seg.node);
    if (after) parent.insertBefore(doc.createTextNode(after), seg.node);
    parent.removeChild(seg.node);
    firstMark ??= mark;
  }
  return firstMark;
}

function applyHtmlHighlight(frameEl: HTMLIFrameElement, htmlSource: string, highlight?: MailAnchorHighlight) {
  const doc = frameEl.contentDocument;
  if (!doc?.body) return;
  syncFrameHighlightTokens(frameEl, doc);
  clearHtmlHighlight(doc);
  if (!highlight) return;

  let target = highlight.quote?.exact?.trim() ?? "";
  if (!target) {
    const paragraphs = splitMailParagraphs(extractSafeHtmlText(htmlSource), MAIL_HTML_MIME_PART, "lines");
    const enclosing = paragraphs.find((entry) => highlight.startOffset >= entry.startOffset && highlight.startOffset < entry.endOffset)
      ?? paragraphs.find((entry) => entry.startOffset >= highlight.startOffset);
    target = enclosing?.text ?? "";
  }
  if (!target) return;

  const normalizeWs = (value: string) => value.replace(/\s+/g, " ").trim();
  const normalizedTarget = normalizeWs(target);
  const blocks = [...doc.body.querySelectorAll<HTMLElement>("p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, td, th, div")];
  const exactBlocks = blocks.filter((el) => normalizeWs(el.textContent ?? "") === normalizedTarget);
  const innermostExact = exactBlocks.filter((el) => !exactBlocks.some((other) => other !== el && el.contains(other)));
  const containingBlocks = blocks.filter((el) => normalizeWs(el.textContent ?? "").includes(normalizedTarget));
  const innermostContaining = containingBlocks.filter((el) => !containingBlocks.some((other) => other !== el && el.contains(other)));

  const candidates: HTMLElement[] = [...innermostExact, ...innermostContaining.filter((el) => !innermostExact.includes(el)), doc.body];
  let highlighted: HTMLElement | undefined;
  for (const candidate of candidates) {
    highlighted = wrapMatchedTextNodes(doc, candidate, target, highlight);
    if (highlighted) break;
  }
  if (!highlighted) return;

  const inner = doc.documentElement;
  if (inner) frameEl.style.height = `${Math.max(40, inner.scrollHeight)}px`;

  const panel = frameEl.closest(".ml-panel");
  if (panel) {
    const rect = highlighted.getBoundingClientRect();
    const frameRect = frameEl.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const targetTop = panel.scrollTop + (frameRect.top - panelRect.top) + rect.top - (panel.clientHeight / 2) + (rect.height / 2);
    panel.scrollTo({ top: Math.max(0, targetTop) });
  } else {
    highlighted.scrollIntoView({ block: "center" });
  }
}

/** A message's cleaned HTML in a sandboxed frame, with Gmail's bar for pictures not displayed. */
export function HtmlBody({ html, remote, inline = {}, label, onRemote, anchorHighlight }: {
  html: string; remote: number; inline?: Record<string, string>; label: string; onRemote: () => Promise<RemoteImage[]>;
  anchorHighlight?: MailAnchorHighlight;
}) {
  const t = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  const [pictures, setPictures] = useState<Record<number, string>>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const document = useMemo(() => `<!doctype html><html><head>${FRAME_HEAD}</head><body>${filled(html, inline, pictures ?? {})}</body></html>`, [html, inline, pictures]);
  const fit = () => {
    const doc = frame.current?.contentDocument;
    const inner = doc?.documentElement;
    if (frame.current && doc && inner) {
      syncFrameHighlightTokens(frame.current, doc);
      frame.current.style.height = `${Math.max(40, inner.scrollHeight)}px`;
    }
    if (frame.current && anchorHighlight) applyHtmlHighlight(frame.current, html, anchorHighlight);
  };
  useEffect(() => {
    if (frame.current?.contentDocument?.body) {
      applyHtmlHighlight(frame.current, html, anchorHighlight);
    }
  }, [html, anchorHighlight]);
  useEffect(() => {
    const observer = new MutationObserver(() => {
      if (frame.current?.contentDocument) syncFrameHighlightTokens(frame.current, frame.current.contentDocument);
    });
    observer.observe(window.document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-brand-color", "data-shape"] });
    return () => observer.disconnect();
  }, []);
  async function show() {
    setLoading(true);
    setProblem("");
    try {
      const images = await onRemote();
      setPictures(Object.fromEntries(images.filter((image): image is Extract<RemoteImage, { content: string }> => "content" in image).map((image) => [image.index, dataUrl(image.type, image.content)])));
      const failed = images.filter((image) => "problem" in image).length;
      if (failed) setProblem(t("mail.read.someImagesFailed", { count: failed }));
    } catch (failure) {
      setProblem(errorText(failure));
    } finally {
      setLoading(false);
    }
  }
  return <div className="ml-html">
    {remote > 0 && !pictures && <div className="ml-images-bar" role="status">
      <span>{t("mail.read.imagesBlocked")}</span>
      <button type="button" className="ml-text-button" disabled={loading} onClick={() => void show()}>{t(loading ? "mail.read.imagesLoading" : "mail.read.showImages")}</button>
    </div>}
    {problem && <p className="ml-why" role="alert">{problem}</p>}
    {/* No scripts may run in it; the same origin only lets the page measure its height. */}
    <iframe ref={frame} className="ml-html-frame" title={label} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={document} onLoad={fit}/>
  </div>;
}

function renderPlainLinks(slice: string, keyPrefix: string) {
  return slice.split(/^(https?:\/\/[^\s<>"']+)$/gim).map((part, index) => {
    if (index % 2 === 0) return part;
    try {
      const url = new URL(part);
      if (url.username || url.password) return part;
      return <a key={`${keyPrefix}-${index}`} href={url.href} target="_blank" rel="noopener noreferrer">{part}</a>;
    } catch {
      return part;
    }
  });
}

function resolvePlainHighlightRange(normalized: string, highlight?: MailAnchorHighlight): { start: number; end: number } | undefined {
  if (!highlight) return undefined;
  if (highlight.quote?.exact) {
    const exact = highlight.quote.exact;
    if (highlight.startOffset >= 0 && normalized.slice(highlight.startOffset, highlight.startOffset + exact.length) === exact) {
      return { start: highlight.startOffset, end: highlight.startOffset + exact.length };
    }
    const idx = normalized.indexOf(exact);
    if (idx >= 0) return { start: idx, end: idx + exact.length };
  }
  if (highlight.startOffset >= 0 && highlight.startOffset < normalized.length) {
    const paragraphs = splitMailParagraphs(normalized, MAIL_PLAIN_MIME_PART);
    const enclosing = paragraphs.find((entry) => highlight.startOffset >= entry.startOffset && highlight.startOffset < entry.endOffset)
      ?? paragraphs.find((entry) => entry.startOffset >= highlight.startOffset);
    if (enclosing) return { start: enclosing.startOffset, end: enclosing.endOffset };
    const nextBreak = normalized.indexOf("\n", highlight.startOffset);
    return { start: highlight.startOffset, end: nextBreak >= 0 ? nextBreak : normalized.length };
  }
  return undefined;
}

/** Keep plain mail as text. A web address on a line of its own can be opened without fetching it while reading. */
function PlainBody({ text, anchorHighlight }: { text: string; anchorHighlight?: MailAnchorHighlight }) {
  const highlightRef = useRef<HTMLElement>(null);
  const normalized = useMemo(() => normalizeMailBodyText(text), [text]);
  const range = useMemo(() => resolvePlainHighlightRange(normalized, anchorHighlight), [normalized, anchorHighlight]);
  useEffect(() => {
    if (range && highlightRef.current) {
      highlightRef.current.scrollIntoView({ block: "center" });
    }
  }, [range?.start, range?.end, anchorHighlight?.mimePart, anchorHighlight?.status]);
  if (!range || !anchorHighlight) {
    return <div className="ml-body-text">{renderPlainLinks(normalized, "body")}</div>;
  }
  return <div className="ml-body-text">
    {range.start > 0 ? renderPlainLinks(normalized.slice(0, range.start), "before") : null}
    <mark
      ref={highlightRef}
      className="ml-anchor-highlight"
      data-anchor-highlight="true"
      data-anchor-part={anchorHighlight.mimePart}
      data-anchor-offset={String(range.start)}
      data-anchor-status={anchorHighlight.status}
    >
      {renderPlainLinks(normalized.slice(range.start, range.end), "match")}
    </mark>
    {range.end < normalized.length ? renderPlainLinks(normalized.slice(range.end), "after") : null}
  </div>;
}

/** A message's body: its cleaned HTML with its inline pictures, or its text. */
export function MessageBody({ mailbox, message, anchorHighlight }: { mailbox: string; message: MailMessage; anchorHighlight?: MailAnchorHighlight }) {
  const t = useT();
  const [inline, setInline] = useState<Record<string, string>>({});
  const activeHighlight = anchorHighlight?.messageId === message.id ? anchorHighlight : undefined;
  useEffect(() => {
    if (!message.html) return;
    const wanted = message.attachments.filter((file) => file.cid && message.html!.includes(`data-cid="${quote(file.cid)}"`) && file.type.startsWith("image/"));
    let current = true;
    void Promise.all(wanted.map(async (file) => [file.cid!, dataUrl(file.type, (await mailApi.attachment(mailbox, message.id, file)).content)] as const))
      .then((found) => { if (current) setInline(Object.fromEntries(found)); }, () => undefined);
    return () => { current = false; };
  }, [mailbox, message.id, message.html]);
  if (!message.html) return <PlainBody text={message.text} anchorHighlight={activeHighlight}/>;
  if (activeHighlight && isPlainMimePart(activeHighlight.mimePart) && activeHighlight.quote?.exact) {
    const htmlPlain = normalizeMailBodyText(extractSafeHtmlText(message.html));
    if (!htmlPlain.includes(activeHighlight.quote.exact)) {
      return <PlainBody text={message.text} anchorHighlight={activeHighlight}/>;
    }
  }
  // Hide trailing Drive card link paragraphs appended for external mail clients when Web Mail renders cards below.
  const displayHtml = message.cards?.length
    ? stripTrailingCardLinksHtml(message.html, window.location.origin).html
    : message.html;
  return <HtmlBody html={displayHtml} remote={message.remote ?? 0} inline={inline} label={t("mail.read.body", { from: message.from })} onRemote={() => mailApi.remote(mailbox, message.id)} anchorHighlight={activeHighlight}/>;
}

/**
 * A workspace file in a message, as a card (MAIL-050): its current cover and name for a reader who may open it, a
 * restricted card with nothing of the file for one who may not. Either way it opens in a new tab, where the
 * workspace's sharing decides.
 */
export function FileCard({ card }: { card: MailCard }) {
  const t = useT();
  const link = useRef<HTMLAnchorElement>(null);
  const [visible, setVisible] = useState(false);
  const [checked, setChecked] = useState<{ card: MailCard; file: WorkspaceFile | null }>();
  // A freshly read message can already deny access while an older Drive request is still in flight.
  const file = checked?.card === card ? checked.file : undefined;
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    if (link.current) observer.observe(link.current);
    return () => observer.disconnect();
  }, []);
  useLiveEvents(visible ? ["files.file.*"] : [], event => {
    if (event.subject === card.file) setRefresh(value => value + 1);
  }, () => setRefresh(value => value + 1));
  useEffect(() => {
    let current = true, timer: number;
    async function check() {
      if (!document.hidden) {
        const found = await fileAsNow(card.file).catch(() => null);
        if (!current) return;
        setChecked({ card, file: found });
      }
      // As in the editor, recheck access even when a revoked reader stops receiving file events.
      if (visible) timer = window.setTimeout(check, 3000);
    }
    void check();
    return () => { current = false; window.clearTimeout(timer); };
  }, [card, visible, refresh]);
  if (file === null || (file === undefined && card.access !== "open")) {
    return <a ref={link} className="ml-card restricted" href={card.link} target="_blank" rel="noopener noreferrer" aria-label={t("mail.card.restrictedLabel")}>
      <RestrictedFileCover/>
      <span className="ml-card-name"><Lock size={16} aria-hidden="true"/><span>{t("mail.card.restricted")}</span></span>
    </a>;
  }
  const name = file?.name ?? card.name ?? "";
  // A sheet, a document, a presentation or any other Drive file: its cover where its app draws one, else its icon.
  const kind = file?.kind ?? card.kind;
  const Icon = cardIcon(kind, name, file?.mediaType);
  const color = kind ? describe(kind).color : undefined;
  return <a ref={link} className="ml-card" href={card.link} target="_blank" rel="noopener noreferrer" aria-label={t("mail.card.openLabel", { name })} title={t("mail.card.opensInNewTab")} data-kind={kind}>
    <span className="ml-card-cover" aria-hidden="true">{file ? <Cover file={file}><Icon size={40} style={{ color }}/></Cover> : <Icon size={40} style={{ color }}/>}</span>
    <span className="ml-card-name"><Icon size={16} aria-hidden="true" style={{ color }}/><span>{name}</span>{(card.aiDisclosure?.containsAiGenerated || file?.aiDisclosure?.containsAiGenerated) && <span className="ml-ai-badge" data-testid="mail-card-ai-badge">{t("mail.aiDisclosure.containsAi")}</span>}</span>
  </a>;
}

/** Each recipient's delivery under a sent message (MAIL-030), or why nothing is known (MAIL-031, MAIL-032). */
export function Delivery({ mailbox, message }: { mailbox: string; message: string }) {
  const t = useT();
  const locale = useLocale();
  const zone = useReaderZone();
  const [answer, setAnswer] = useState<DeliveryAnswer>();
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let current = true;
    void mailApi.delivery(mailbox, message).then((found) => { if (current) setAnswer(found); }, (failure) => { if (current) setProblem(errorText(failure)); });
    return () => { current = false; };
  }, [mailbox, message]);
  if (problem) return <p className="ml-delivery ml-why">{problem}</p>;
  if (!answer) return null;
  if (!answer.available) return <p className="ml-delivery">{t("mail.web.deliveryUnavailable")}<span className="ml-visually-hidden">: </span><span className="ml-why"> {answer.reason}</span></p>;
  const when = (time: number) => fullTime(time, locale, zone);
  return <section className="ml-delivery" aria-label={t("mail.read.delivery")}>
    <h3>{t("mail.read.delivery")}</h3>
    <ul>{answer.recipients.map((record) => <li key={record.recipient} className={`ml-delivery-${record.status}`}>
      <span className="ml-delivery-who">{record.recipient}</span>
      <span className="ml-delivery-status">{t(`mail.delivery.${record.status}`)}</span>
      <span className="ml-muted">{deliveryDetail(t, record, when)}</span>
      {record.reason && <span className="ml-why">{record.reason}</span>}
    </li>)}</ul>
  </section>;
}

function Dialog({ label, onClose, children, wide }: { label: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const t = useT();
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [onClose]);
  return <div className="ml-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className={`ml-dialog ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={label}>
      <header><h2>{label}</h2><button type="button" className="ml-round" onClick={onClose} aria-label={t("mail.read.close")} title={t("mail.read.close")}><X size={20}/></button></header>
      <div className="ml-dialog-body">{children}</div>
    </section>
  </div>;
}

/** An attached message opened in place (MAIL-040), under the same cleaning as any message. */
export function MessagePreview({ mailbox, message, attachment, name, onClose }: { mailbox: string; message: string; attachment: string; name: string; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const zone = useReaderZone();
  const [preview, setPreview] = useState<MailPreview>();
  const [problem, setProblem] = useState("");
  useEffect(() => { void mailApi.preview(mailbox, message, attachment).then(setPreview, (failure) => setProblem(errorText(failure))); }, [mailbox, message, attachment]);
  const save = (part: string) => void mailApi.part(mailbox, message, attachment, part).then((file) => download(blobOf(file.content, file.type), file.name), (failure) => setProblem(errorText(failure)));
  return <Dialog label={preview?.subject || name} onClose={onClose} wide>
    {problem && <p className="ml-problem" role="alert">{problem}</p>}
    {!preview && !problem && <LoadingBar label={t("mail.web.loading")}/>}
    {preview && <article className="ml-preview" aria-label={t("mail.read.attachedMessage")}>
      <dl className="ml-preview-head">
        <dt>{t("mail.web.from")}</dt><dd>{preview.from}</dd>
        <dt>{t("mail.web.to")}</dt><dd>{[...preview.to, ...preview.cc].join(", ")}</dd>
        {preview.date !== undefined && <><dt>{t("mail.read.date")}</dt><dd>{fullTime(preview.date, locale, zone)}</dd></>}
      </dl>
      {preview.html
        ? <HtmlBody html={preview.html} remote={preview.remote} label={t("mail.read.body", { from: preview.from })} onRemote={() => mailApi.remote(mailbox, message, attachment)}/>
        : <PlainBody text={preview.text}/>}
      {preview.attachments.length > 0 && <ul className="ml-attachments" aria-label={t("mail.web.attachments")}>
        {preview.attachments.map((file) => <li key={file.part}>
          <MailAttachmentName file={file}/>
          <button type="button" className="ml-round small" onClick={() => save(file.part)} aria-label={t("mail.web.download", { name: file.name })} title={t("mail.web.download", { name: file.name })}><Download size={16}/></button>
        </li>)}
      </ul>}
    </article>}
  </Dialog>;
}

/** Show original (MAIL-040): the message as it is, with its headers, and a download of it as an .eml. */
export function Original({ mailbox, message, onClose }: { mailbox: string; message: string; onClose: () => void }) {
  const t = useT();
  const [file, setFile] = useState<{ name: string; type: string; content: string }>();
  const [problem, setProblem] = useState("");
  useEffect(() => { void mailApi.original(mailbox, message).then(setFile, (failure) => setProblem(errorText(failure))); }, [mailbox, message]);
  const text = useMemo(() => file ? new TextDecoder("utf-8").decode(Uint8Array.from(atob(file.content), (character) => character.charCodeAt(0))) : "", [file]);
  return <Dialog label={t("mail.read.original")} onClose={onClose} wide>
    {problem && <p className="ml-problem" role="alert">{problem}</p>}
    {!file && !problem && <LoadingBar label={t("mail.web.loading")}/>}
    {file && <>
      <div className="ml-dialog-actions"><button type="button" className="ml-outlined" onClick={() => download(blobOf(file.content, file.type), file.name)}><Download size={20}/>{t("mail.read.downloadOriginal")}</button></div>
      <pre className="ml-original" aria-label={t("mail.read.original")}>{text}</pre>
    </>}
  </Dialog>;
}

/** Inline calendar invitation card (BP22): shows parsed iCalendar details with direct RSVP into Calendar. */
export function CalendarInviteCard({ mailbox, invite }: { mailbox: string; invite: MailCalendarInvite }) {
  const t = useT();
  const session = useSession();
  const attendee = session?.principal?.user.email || mailbox;
  const [reply, setReply] = useState<"ACCEPTED" | "TENTATIVE" | "DECLINED">();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [problem, setProblem] = useState("");
  const safeIcs = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
  async function respond(partstat: "ACCEPTED" | "TENTATIVE" | "DECLINED") {
    if (busy) return;
    setBusy(true); setStatus(""); setProblem("");
    try {
      const uid = safeIcs(invite.uid);
      if (uid.endsWith("@open-workspace")) {
        const ics = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "METHOD:REPLY",
          "BEGIN:VEVENT",
          `UID:${uid}`,
          `SUMMARY:${safeIcs(invite.summary)}`,
          ...(invite.start ? [`DTSTART:${safeIcs(invite.start)}`] : []),
          ...(invite.end ? [`DTEND:${safeIcs(invite.end)}`] : []),
          ...(invite.organizer ? [`ORGANIZER:mailto:${safeIcs(invite.organizer)}`] : []),
          `ATTENDEE;PARTSTAT=${partstat}:mailto:${safeIcs(attendee)}`,
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n");
        await callCapability("calendar.event.respond", { ics });
      } else if (partstat !== "DECLINED") {
        // External iCalendar invitations live outside the local calendar; accepting or marking tentative imports the event.
        await callCapability("calendar.event.import", { ics: invite.raw });
      }
      setReply(partstat);
      setStatus(t(`mail.invite.responded.${partstat.toLowerCase()}`));
    } catch (failure) {
      if (failure instanceof CapabilityRefusal && (failure.code === "not_found" || failure.code === "not_enabled")) {
        setReply(partstat);
        setStatus(t(`mail.invite.responded.${partstat.toLowerCase()}`));
      } else {
        setProblem(errorText(failure));
      }
    } finally {
      setBusy(false);
    }
  }
  return <section className="ml-invite" aria-label={t("mail.invite.title")}>
    <header className="ml-invite-head">
      <CalendarDays size={20} aria-hidden="true"/>
      <div>
        <h3>{invite.summary}</h3>
        <p className="ml-muted">
          {invite.start && <span>{invite.start}{invite.end ? ` – ${invite.end}` : ""}</span>}
          {invite.location && <span> · {invite.location}</span>}
          {invite.organizer && <span> · {t("mail.invite.organizer", { organizer: invite.organizer })}</span>}
        </p>
      </div>
      <a className="ml-text-button" href="#/calendar">{t("mail.invite.openCalendar")}</a>
    </header>
    <div className="ml-invite-actions" role="group" aria-label={t("mail.invite.rsvp")}>
      {(["ACCEPTED", "TENTATIVE", "DECLINED"] as const).map(choice => <button key={choice} type="button"
        className={reply === choice ? "ml-filled" : "ml-outlined"} disabled={busy} aria-pressed={reply === choice}
        onClick={() => void respond(choice)}>{t(`mail.invite.${choice.toLowerCase()}`)}</button>)}
      {status && <span className="ml-muted" role="status">{status}</span>}
      {problem && <span className="ml-why" role="alert">{problem}</span>}
    </div>
  </section>;
}
