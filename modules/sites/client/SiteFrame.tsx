import { useEffect, useId, useRef, useState } from "react";
import {
  BINDING_RECHECK_MS, BRIDGE, bindingLiveEvents, bridgeActions, FRAME_WATCH, siteResourceAddress,
  type BindingAccess, type BindingView, type BindingWatch, type BoundExport, type BridgeAnswer, type BridgeNotice, type BridgeRequest, type SiteNavigationItem,
} from "@open-workspace/sites-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { frameData, frameInfo, openFrame, type Frame } from "./api";

/*
 * A Site's page in a frame from the Site's own origin, and the workspace's half of the bridge (docs/design/sites.md,
 * section 4; SITE-10, SAT-12). Sandboxed documents have opaque origins. Match the frame window and its
 * private launch ticket before responding on the requesting document's MessagePort. The server authorizes
 * every call against the visitor's session, site, release and current permissions.
 *
 * A page bound to a sheet asks for its data the same way (S2): the request names a binding, this page carries it to the
 * server with the frame's ticket, and the server answers as the person signed in here. A download is saved by this
 * page, since the frame may not save files, and the frame is told only that it was. The texts the page's own list and
 * form show are this workspace's, in the visitor's language, handed over with the bindings.
 *
 * Live values (S3). A page that asks `binding.live` keeps that request's port, and this page tells it on that port when
 * the workbook behind one of its bindings changed, and when what the visitor may do with a binding changed. It learns
 * the first from the workspace's live channel, whose events reach only someone who may read the workbook, asked again
 * for every event; and the second by asking the server for all the frame's bindings at once every few seconds. A notice
 * carries no data: the page asks for the records again, through this page, as the visitor, and the server asks Drive
 * again before it answers. The Site's page itself connects to nothing.
 */

/** The texts of the list and the form the bridge draws in a page, by the names its script knows them. */
const boundTexts = ["noAccess", "unavailable", "empty", "previous", "next", "range", "download", "downloadAll", "cannotDownload", "downloaded", "submit", "sending", "submitted", "cannotSubmit", "unsaved", "trying"] as const;
/** What the script fills in itself, left in place when the text is translated. */
const filledByPage = { from: "{from}", to: "{to}", total: "{total}", records: "{records}" };

/** Saves a file the server answered with, as a download of this page. */
function save(file: BoundExport) {
  const address = URL.createObjectURL(new Blob([file.content], { type: `${file.type}; charset=utf-8` }));
  const link = document.createElement("a");
  link.href = address;
  link.download = file.filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(address), 10_000);
}

/** The access a binding has when the visitor may no longer see the Site, or the binding left it. */
const gone: BindingAccess = { read: false, append: false, download: false, reasons: { read: "You no longer have access to this." } };
/** How long notices about one workbook are gathered before they are sent, so that a burst of changes is read once. */
const GATHER_MS = 250;

/** What the frame shown now listens to on the live channel: the workbooks of its bindings, and what to do on a change. */
interface Listening { changed(file: string): void; reset(): void }

/** What the frame shows: the published site, or a version of the draft. */
export interface FrameTarget { site: string; version?: number; page?: string }

/** A language's own name, as a language menu shows it; the tag where the browser has none. */
function languageName(tag: string) {
  try { return new Intl.DisplayNames([tag], { type: "language" }).of(tag) ?? tag; } catch { return tag; }
}

/**
 * A Site's page is untrusted and may read what its visitor may read. Its own policy lets it fetch, post and connect
 * nowhere, but a frame may still send itself to another address, and an address can carry data. Where a frame of
 * this page may go is the page's to say: from the first Site on, only the workspace's own addresses and the origin
 * Sites are served from. A policy given this way holds until the page is loaded again and can only be narrowed.
 */
const confined = new Set<string>();
function confine(origin: string) {
  if (confined.has(origin)) return;
  confined.add(origin);
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = `frame-src 'self' blob: ${origin}`;
  document.head.append(policy);
}

export function SiteFrame({ target, title, className, onOpened, onPick, reload = 0, ownNavigation = true }: {
  target: FrameTarget; title: string; className?: string; onOpened?: (frame: Frame) => void; reload?: number;
  onPick?: (part?: { path: string; start: number }) => void;
  /** false where the workspace draws the navigation itself, around the frame, as it does for the company home. */
  ownNavigation?: boolean;
}) {
  const t = useT();
  const frameName = useId();
  const picking = Boolean(onPick);
  const [navigation, setNavigation] = useState<SiteNavigationItem[]>([]);
  const element = useRef<HTMLIFrameElement>(null);
  const [frame, setFrame] = useState<Frame>();
  const [starter, setStarter] = useState<string>();
  const [failure, setFailure] = useState("");
  const [renewal, setRenewal] = useState(0);
  // The language the visitor chose among the Site's, for this frame only (G8): nothing of theirs or the Site's changes.
  const [chosen, setChosen] = useState<string>();
  const opened = useRef(onOpened);
  opened.current = onOpened;
  const texts = useRef(t);
  texts.current = t;
  // The live channel is listened to while a page in the frame asked for live values, and not otherwise.
  const [live, setLive] = useState(false);
  const listening = useRef<Listening | undefined>(undefined);
  useLiveEvents(live ? [...bindingLiveEvents] : [], (event) => { if (event.subject) listening.current?.changed(event.subject); }, () => listening.current?.reset());

  useEffect(() => {
    let live = true;
    setFailure("");
    setFrame(undefined);
    setStarter(undefined);
    setNavigation([]);
    openFrame({ ...target, ...(chosen ? { language: chosen } : {}) }).then((answer) => {
      if (!live) return;
      if ("starter" in answer) { setStarter(answer.starter); return; }
      setFrame(answer);
      opened.current?.(answer);
    }, (error: unknown) => {
      if (!live) return;
      setFailure(error instanceof CapabilityRefusal && error.code === "not_configured"
        ? texts.current("sites.originRequired") : errorText(error));
    });
    return () => { live = false; };
  }, [target.site, target.version, target.page, reload, renewal, chosen]);

  // A frame's address opens the Site for a while; a new one is asked for before it runs out.
  useEffect(() => {
    if (!frame) return;
    const timer = window.setTimeout(() => setRenewal((count) => count + 1), Math.max(10_000, frame.expiresAt - Date.now() - 60_000));
    return () => window.clearTimeout(timer);
  }, [frame]);

  useEffect(() => {
    if (!frame) return;
    const launch = new URL(frame.url);
    if (launch.origin !== frame.origin || launch.hostname === window.location.hostname) return;
    const ticket = launch.pathname.split("/")[2];
    const site = frame.info.site;
    let active = true;
    let managed = false;

    /* ---- live values (S3) ---- */
    const ports = new Set<MessagePort>();
    /** Each binding as last asked: what the visitor may do, and the workbook when they may read it. */
    const known = new Map<string, { name: string; access: string; read: boolean; source?: string }>();
    const notify = (notice: Omit<BridgeNotice, "bridge">) => {
      for (const port of ports) port.postMessage({ bridge: BRIDGE, ...notice } satisfies BridgeNotice);
    };
    const pending = new Set<string>();
    let gathering: number | undefined;
    const changedLater = (binding: string) => {
      pending.add(binding);
      gathering ??= window.setTimeout(() => {
        gathering = undefined;
        for (const id of pending) {
          const entry = known.get(id);
          if (entry?.read) notify({ notice: "binding.changed", binding: id, name: entry.name });
        }
        pending.clear();
      }, GATHER_MS);
    };
    let watching = false;
    async function watch() {
      if (!active || watching || !ports.size || document.visibilityState === "hidden") return;
      watching = true;
      try {
        const answer = await frameData<BindingWatch>(site, ticket, FRAME_WATCH);
        if (!active) return;
        const now = new Set<string>();
        for (const { id, name, access, source } of answer.bindings) {
          now.add(id);
          const before = known.get(id);
          const key = JSON.stringify([access.read, access.append, access.download, access.writeCell]);
          known.set(id, { name, access: key, read: access.read, ...(source ? { source } : {}) });
          if (before && before.access !== key) notify({ notice: "binding.access", binding: id, name, access });
        }
        // A binding the answer leaves out is one the visitor may no longer see at all.
        for (const [id, entry] of known) {
          if (now.has(id)) continue;
          known.delete(id);
          notify({ notice: "binding.access", binding: id, name: entry.name, access: gone });
        }
      } catch {
        // Not knowing is not a refusal: the server is asked again on the next round, and every read asks it anyway.
      } finally { watching = false; }
    }
    const rounds = window.setInterval(() => void watch(), BINDING_RECHECK_MS);
    const visible = () => void watch();
    document.addEventListener("visibilitychange", visible);
    listening.current = {
      changed(file) {
        for (const [id, entry] of known) if (entry.source === file) changedLater(id);
      },
      // Events may have been missed: every binding is read again, and access asked again.
      reset() {
        for (const id of known.keys()) changedLater(id);
        void watch();
      },
    };
    async function listen(event: MessageEvent) {
      const source = element.current?.contentWindow;
      if (!source || event.source !== source || event.origin !== "null") return;
      const request = event.data as Partial<BridgeRequest> | null;
      const port = event.ports[0];
      if (!port || !request || request.bridge !== BRIDGE || typeof request.id !== "string" || request.ticket !== ticket) return;
      const answer = (body: Omit<BridgeAnswer, "bridge" | "id">) => {
        port.postMessage({ bridge: BRIDGE, id: request.id, ...body });
        port.close();
      };
      if (request.site !== site || !(bridgeActions as readonly string[]).includes(request.action ?? "")) {
        answer({ ok: false, error: { code: "forbidden", message: "This frame has no access to that action." } });
        return;
      }
      if (picking && (request.action === "binding.cell.write" || request.action === "binding.append")) {
        answer({ ok: false, error: { code: "forbidden", message: "The element picker is read-only." } });
        return;
      }
      if (request.action === "binding.live") {
        // The port stays open for as long as the frame does: the notices go on it.
        ports.add(port);
        port.postMessage({ bridge: BRIDGE, id: request.id, ok: true, output: { live: true } } satisfies BridgeAnswer);
        setLive(true);
        void watch();
        return;
      }
      try {
        if (request.action !== "site.info") {
          const output = await frameData<unknown>(site, ticket, request.action!, request.input);
          if (!active) return;
          if (request.action === "binding.list") {
            answer({ ok: true, output: { bindings: output as BindingView[], texts: Object.fromEntries(boundTexts.map((key) => [key, texts.current(`sites.bound.text.${key}`, filledByPage)])) } });
          } else if (request.action === "binding.export") {
            const file = output as BoundExport;
            save(file);
            answer({ ok: true, output: { filename: file.filename, records: file.records, scope: file.scope, fields: file.fields } });
          } else answer({ ok: true, output });
          return;
        }
        const info = await frameInfo(site, ticket);
        if (!active) return;
        if (request.input && typeof request.input === "object" && "managedNavigation" in request.input) {
          managed = request.input.managedNavigation === true;
        }
        setNavigation(managed ? info.navigation : []);
        answer({ ok: true, output: info });
      } catch (error) {
        answer({ ok: false, error: { code: error instanceof CapabilityRefusal ? error.code : "internal", message: errorText(error) } });
      }
    }
    const handler = (event: MessageEvent) => void listen(event);
    window.addEventListener("message", handler);
    return () => {
      active = false;
      window.removeEventListener("message", handler);
      window.clearInterval(rounds);
      window.clearTimeout(gathering);
      document.removeEventListener("visibilitychange", visible);
      for (const port of ports) port.close();
      listening.current = undefined;
      setLive(false);
    };
  }, [frame, picking]);

  useEffect(() => {
    if (!onPick || !frame) return;
    const ticket = new URL(frame.url).pathname.split("/")[2];
    const listen = (event: MessageEvent) => {
      const data = event.data;
      if (!element.current || event.source !== element.current.contentWindow || event.origin !== "null" ||
        data?.bridge !== BRIDGE || data.ticket !== ticket || data.site !== target.site) return;
      if (data.action === "part.cancel") onPick();
      const page = target.page ?? "index.html";
      const localized = frame.info.language?.tag;
      if (data.action === "part.pick" && (data.path === page || localized && data.path === `${localized}/${page}`) && Number.isSafeInteger(data.start) && data.start >= 0) onPick({ path: data.path, start: data.start });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [frame, onPick, target.site, target.page]);

  if (failure) return <div className={`ss-frame-message ${className ?? ""}`} role="alert"><p>{failure}</p></div>;
  if (starter) return <div className={`ss-frame-shell ${className ?? ""}`}>
    <iframe className="ss-frame" title={title} srcDoc={starter} referrerPolicy="no-referrer" sandbox="allow-scripts"/>
    <footer className="ss-published-source">{t("sites.starterPreview")}</footer>
  </div>;
  if (!frame) return <div className={`ss-frame-shell ${className ?? ""}`}><LoadingBar label={t("sites.opening")}/></div>;
  const root = new URL(frame.url);
  if (picking) root.searchParams.set("pick", "1");
  confine(root.origin);
  const siteRoot = `${root.origin}/t/${root.pathname.split("/")[2]}/`;
  const language = frame.info.language;
  const banner = frame.info.announcementBanner;
  const isHomePage = !target.page || target.page === "index.html";
  const showBanner = Boolean(banner?.enabled && banner.message && (!banner.homeOnly || isHomePage));
  return <div className={`ss-frame-shell ${className ?? ""}`}>
    {showBanner && banner && (
      <div className="ss-announcement-banner" role="region" aria-label={t("sites.banner.region")}
        style={banner.color ? { backgroundColor: banner.color } : undefined}>
        <span>{banner.message}</span>
        {banner.linkUrl && (
          <a href={banner.linkUrl} target={banner.linkUrl.startsWith("https://") ? "_blank" : undefined} rel="noopener noreferrer">
            {banner.linkLabel || banner.linkUrl}
          </a>
        )}
      </div>
    )}
    {language && language.supported.length > 1 && <div className="ss-frame-language">
      <label htmlFor={`${frameName}-language`}>{t("sites.frameLanguage")}</label>
      <SelectControl id={`${frameName}-language`} value={language.tag} onChange={(event) => setChosen(event.target.value)}>
        {language.supported.map(({ tag, direction }) => <option key={tag} value={tag} lang={tag} dir={direction}>{languageName(tag)}</option>)}
      </SelectControl>
    </div>}
    {ownNavigation && navigation.length > 0 && <nav className="ss-site-navigation" aria-label={t("sites.settingsNavigation")}>
      {navigation.map(({ label, target }, index) => {
        if ("page" in target) return <a key={index} href={siteRoot + target.page} target={frameName}>{label}</a>;
        if ("url" in target) return <a key={index} href={target.url} target="_blank" rel="noopener noreferrer">{label}</a>;
        const href = siteResourceAddress(target.resource);
        return href ? <a key={index} href={href}>{label}</a> : null;
      })}
    </nav>}
    <iframe ref={element} name={frameName} key={frame.url} className="ss-frame" title={title} src={root.href} referrerPolicy="no-referrer"
      onLoad={picking ? () => element.current?.focus() : undefined} sandbox="allow-scripts"/>
    {frame.aiNotice && <footer className="ss-published-source">{frame.aiNotice}</footer>}
  </div>;
}
