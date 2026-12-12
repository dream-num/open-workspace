import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CustomRangeType, generateRandomId, type IDocumentBody, type Injector, type ICustomRange } from "@univerjs/core";
import { DOC_INTERCEPTOR_POINT, DocInterceptorService, DocSkeletonManagerService } from "@univerjs/docs";
import { DocCanvasPopManagerService, IDocClipboardService } from "@univerjs/docs-ui";
import { IRenderManagerService, type IRender } from "@univerjs/engine-render";
import * as commentUi from "@univerjs/thread-comment-ui";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { DRIVE_FOLDER_TYPE, isDriveFileCardType, parseResourceLink } from "@open-workspace/client-core/resource-links";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { ExternalLink, Link, Lock } from "@open-workspace/client-core/ui/icons";
import { CommentFileIcon } from "./comment-file-icon";

// Both exports are optional until the host link slots ship with the pinned SDK.
const sdk: {
  THREAD_COMMENT_LINK_COMPONENT?: string;
  findCommentLinks?(text: string): { start: number; end: number; url: string }[];
} = commentUi as object;
export const commentLinkComponent = sdk.THREAD_COMMENT_LINK_COMPONENT;

/** The visible title belongs to the reader. Copy, undo and storage all use the original address. */
export function markCommentLinks(body: IDocumentBody): IDocumentBody {
  if (!sdk.findCommentLinks) return body;
  const ranges = body.customRanges ?? [];
  const links: ICustomRange[] = [];
  for (const { start, end, url } of sdk.findCommentLinks(body.dataStream)) {
    if (ranges.some((range) => range.startIndex < end && start <= range.endIndex)) continue;
    links.push({ rangeType: CustomRangeType.HYPERLINK, rangeId: generateRandomId(12), startIndex: start,
      endIndex: end - 1, wholeEntity: true, properties: { url } });
  }
  return links.length ? { ...body, customRanges: [...ranges, ...links].sort((a, b) => a.startIndex - b.startIndex) } : body;
}

interface Description { title: string; icon: ReactNode; restricted?: boolean }
const pending = new Map<string, Promise<Description>>();

async function describe(url: string): Promise<Description> {
  const resource = parseResourceLink(url);
  if (resource && (isDriveFileCardType(resource.ref.type) || resource.ref.type === DRIVE_FOLDER_TYPE)) {
    const file = await fileAsNow(resource.ref.id);
    if (!file) return { title: "", icon: <Lock size={15}/>, restricted: true };
    return { title: file.name, icon: <CommentFileIcon file={file} size={15}/> };
  }
  const address = new URL(url);
  if (address.protocol === "https:" && address.origin !== location.origin && !address.username && !address.password) {
    const { preview } = await callCapability<{ preview: { title: string } | null }>("chat.link.preview", { url });
    if (preview?.title?.trim()) return { title: preview.title.trim(), icon: <ExternalLink size={15}/> };
  }
  return { title: url, icon: <Link size={15}/> };
}

type Measure = (url: string, width: number) => void;

function LinkLabel({ url, measure }: { url: string; measure?: Measure }) {
  const text = useRef<HTMLElement>(null);
  const t = useT();
  const [value, setValue] = useState<Description>();
  useEffect(() => {
    let live = true;
    const load = () => {
      let request = pending.get(url);
      if (!request) {
        request = describe(url).catch(() => ({ title: url, icon: <Link size={15}/> })).finally(() => pending.delete(url));
        pending.set(url, request);
      }
      void request.then((next) => { if (live) setValue(next); });
    };
    load();
    if (parseResourceLink(url)) window.addEventListener("focus", load);
    return () => { live = false; window.removeEventListener("focus", load); };
  }, [url]);
  const label = value?.restricted ? t("workspace.resourceCard.restricted") : value?.title || "\u2026";
  useLayoutEffect(() => {
    // A 15px product mark, the label gap and a pixel for fractional text widths.
    if (value && text.current && measure) measure(url, text.current.scrollWidth + 19);
  }, [measure, label, url, value]);
  const content = <>{value?.icon ?? <Link size={15}/>}<bdi ref={text}>{label}</bdi></>;
  if (measure || value?.restricted || !value) return <span className="office-comment-link">{content}</span>;
  return <a className="office-comment-link" href={url} title={new URL(url).hostname} target="_blank" rel="noopener noreferrer"
    onClick={(event) => event.stopPropagation()}>{content}</a>;
}

export function CommentLink({ url, label }: { url: string; label: string }) {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    return <a href={url} target="_blank" rel="noopener noreferrer" className="office-comment-link" onClick={(event) => event.stopPropagation()}>{label}</a>;
  }
  return <LinkLabel key={url} url={url}/>;
}

interface PlacedLink { key: string; url: string; left: number; top: number; width: number; height: number; clipPath?: string }

function linkUrl(range: ICustomRange) {
  const url = range.properties?.url;
  if (range.rangeType === CustomRangeType.HYPERLINK && range.wholeEntity && typeof url === "string" && /^https?:\/\//i.test(url) && URL.canParse(url)) return url;
}

/** Give a pasted URL one glyph in the SDK layout. The host paints its icon and title in that glyph's bounds. */
export function CommentLinkDraft({ editorId, injector, children }: { editorId: string; injector: Injector; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const measure = useRef<Measure>(() => {});
  const [links, setLinks] = useState<PlacedLink[]>([]);
  useLayoutEffect(() => {
    const root = host.current!;
    const renders = injector.get(IRenderManagerService);
    const popups = injector.get(DocCanvasPopManagerService);
    const clipboard = injector.get(IDocClipboardService).addClipboardHook({
      onBeforePaste: (body, context) => context.targetUnitId === editorId ? markCommentLinks(body) : body,
    });
    function attach(render: IRender) {
      const manager = render.with(DocSkeletonManagerService);
      const widths = new Map<string, number>();
      const canvas = render.engine.getCanvasElement();
      const initialWidth = 12;
      let pixelsPerEm = 14;
      let layoutFrame = 0;
      function relayout() {
        manager.getSkeleton().makeDirty(true);
        manager.recalculate();
        render.scene.makeDirty(true);
      }
      measure.current = (url, width) => {
        const em = Math.min(width, Math.max(40, (canvas?.clientWidth || root.clientWidth) - 12)) / pixelsPerEm;
        if (widths.get(url) === em) return;
        widths.set(url, em);
        cancelAnimationFrame(layoutFrame);
        layoutFrame = requestAnimationFrame(relayout);
      };
      const interceptor = render.with(DocInterceptorService).intercept(DOC_INTERCEPTOR_POINT.CUSTOM_RANGE, {
        priority: 110,
        handler: (range, _context, next) => {
          const current = next(range);
          if (!current) return current;
          const url = linkUrl(current);
          if (!url) return current;
          return { ...current, show: false, glyphAscentEm: 0.92, glyphDescentEm: 0.25, glyphWidthEm: widths.get(url) ?? initialWidth };
        },
      });
      let frame = 0;
      const place = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const ranges = manager.getViewModel().getBody()?.customRanges ?? [];
          if (!ranges.length) {
            setLinks((previous) => previous.length ? [] : previous);
            return;
          }
          const origin = root.getBoundingClientRect();
          const viewport = canvas?.getBoundingClientRect();
          const result: PlacedLink[] = [];
          for (const range of ranges) {
            const url = linkUrl(range);
            if (!url) continue;
            const bounds = popups.getRangeBounds({ startOffset: range.startIndex, endOffset: range.endIndex + 1, collapsed: false, segmentId: "" }, editorId)?.[0];
            if (!bounds) continue;
            if (!widths.has(url) && bounds.right > bounds.left) pixelsPerEm = (bounds.right - bounds.left) / initialWidth;
            // Keep wrapped links mounted while the canvas grows. Their titles can change the line breaks.
            const above = viewport ? Math.max(0, viewport.top - bounds.top) : 0;
            const below = viewport ? Math.max(0, bounds.bottom - viewport.bottom) : 0;
            result.push({
              key: range.rangeId, url, left: bounds.left - origin.left, top: bounds.top - origin.top,
              width: bounds.right - bounds.left, height: bounds.bottom - bounds.top,
              clipPath: above || below ? `inset(${above}px 0 ${below}px)` : undefined,
            });
          }
          setLinks(result);
        });
      };
      const layout = manager.currentSkeleton$.subscribe(place);
      const scroll = render.scene.getMainViewport()?.onScrollAfter$.subscribeEvent(place);
      const observer = new ResizeObserver(place);
      observer.observe(root);
      if (canvas) observer.observe(canvas);
      if (manager.getViewModel().getBody()?.customRanges?.some(linkUrl)) {
        relayout();
      }
      return () => {
        cancelAnimationFrame(layoutFrame);
        cancelAnimationFrame(frame);
        observer.disconnect();
        layout.unsubscribe();
        scroll?.unsubscribe();
        interceptor.dispose();
      };
    }
    const existing = renders.getRenderUnitById(editorId);
    let detach = existing && attach(existing);
    const created = renders.created$.subscribe((render) => {
      if (render.unitId !== editorId) return;
      detach?.();
      detach = attach(render);
    });
    return () => { clipboard.dispose(); created.unsubscribe(); detach?.(); };
  }, [editorId, injector]);
  return <div className="office-comment-draft" ref={host}>{children}
    {links.map(({ key, url, ...position }) => <span className="office-comment-draft-link" key={key} style={position}><LinkLabel url={url} measure={measure.current}/></span>)}
  </div>;
}
