import { useEffect, useId, useRef, useState } from "react";
import { BRIDGE, siteResourceAddress, type SiteNavigationItem, type BridgeAnswer, type BridgeRequest } from "@open-workspace/sites-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { frameInfo, openFrame, type Frame } from "./api";

/*
 * A Site's page in a frame from the Site's own origin, and the workspace's half of the bridge (docs/design/sites.md,
 * section 4; SITE-10, SAT-12). Sandboxed documents have opaque origins. Match the frame window and its
 * private launch ticket before responding on the requesting document's MessagePort. The server authorizes
 * every call against the visitor's session, site, release and current permissions.
 */

/** What the frame shows: the published site, or a version of the draft. */
export interface FrameTarget { site: string; version?: number; page?: string }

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
      if (request.site !== site || request.action !== "site.info") {
        answer({ ok: false, error: { code: "forbidden", message: "This frame has no access to that action." } });
        return;
      }
      try {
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
