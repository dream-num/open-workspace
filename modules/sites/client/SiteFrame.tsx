import { useEffect, useId, useRef, useState } from "react";
import { BRIDGE, bridgeActions, siteResourceAddress, type BindingView, type BoundExport, type SiteNavigationItem, type BridgeAnswer, type BridgeRequest } from "@open-workspace/sites-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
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
 */

/** The texts of the list and the form the bridge draws in a page, by the names its script knows them. */
const boundTexts = ["noAccess", "unavailable", "empty", "previous", "next", "range", "download", "downloadAll", "cannotDownload", "downloaded", "submit", "sending", "submitted", "cannotSubmit"] as const;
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

/** What the frame shows: the published site, or a version of the draft. */
export interface FrameTarget { site: string; version?: number; page?: string }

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

export function SiteFrame({ target, title, className, onOpened, reload = 0, ownNavigation = true }: {
  target: FrameTarget; title: string; className?: string; onOpened?: (frame: Frame) => void; reload?: number;
  /** false where the workspace draws the navigation itself, around the frame, as it does for the company home. */
  ownNavigation?: boolean;
}) {
  const t = useT();
  const frameName = useId();
  const [navigation, setNavigation] = useState<SiteNavigationItem[]>([]);
  const element = useRef<HTMLIFrameElement>(null);
  const [frame, setFrame] = useState<Frame>();
  const [failure, setFailure] = useState("");
  const [renewal, setRenewal] = useState(0);
  const opened = useRef(onOpened);
  opened.current = onOpened;
  const texts = useRef(t);
  texts.current = t;

  useEffect(() => {
    let live = true;
    setFailure("");
    setFrame(undefined);
    setNavigation([]);
    openFrame(target).then((answer) => {
      if (!live) return;
      setFrame(answer);
      opened.current?.(answer);
    }, (error: unknown) => { if (live) { setFrame(undefined); setFailure(errorText(error)); } });
    return () => { live = false; };
  }, [target.site, target.version, target.page, reload, renewal]);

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
    return () => { active = false; window.removeEventListener("message", handler); };
  }, [frame]);

  if (failure) return <div className={`ss-frame-message ${className ?? ""}`} role="alert"><p>{failure}</p></div>;
  if (!frame) return <div className={`ss-frame-message ${className ?? ""}`} role="status"><p>{t("sites.opening")}</p></div>;
  const root = new URL(frame.url);
  confine(root.origin);
  const siteRoot = `${root.origin}/t/${root.pathname.split("/")[2]}/`;
  return <div className={`ss-frame-shell ${className ?? ""}`}>
    {ownNavigation && navigation.length > 0 && <nav className="ss-site-navigation" aria-label={t("sites.settingsNavigation")}>
      {navigation.map(({ label, target }, index) => {
        if ("page" in target) return <a key={index} href={siteRoot + target.page} target={frameName}>{label}</a>;
        if ("url" in target) return <a key={index} href={target.url} target="_blank" rel="noopener noreferrer">{label}</a>;
        const href = siteResourceAddress(target.resource);
        return href ? <a key={index} href={href}>{label}</a> : null;
      })}
    </nav>}
    <iframe ref={element} name={frameName} key={frame.url} className="ss-frame" title={title} src={frame.url} referrerPolicy="no-referrer"
      sandbox="allow-scripts"/>
  </div>;
}
