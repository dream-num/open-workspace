import { useEffect, useId, useRef, useState } from "react";
import { BRIDGE, type BridgeAnswer, type BridgeRequest, type SiteNavigationItem } from "@open-workspace/sites-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { openPublicFrame, publicFrameInfo, type Frame } from "./api";
import "./sites.css";

/*
 * Anonymous public Site viewer (`#/public-sites/<address>[/<page>]`; BP38; ORG-BP-004).
 * Mounted through `AppManifest.publicPage` without requiring a workspace sign-in session.
 * Renders the published release inside a strict sandboxed iframe on the separate Sites origin,
 * with announcement banner, public navigation and language switching, and zero access to private bindings.
 */

function languageName(tag: string) {
  try { return new Intl.DisplayNames([tag], { type: "language" }).of(tag) ?? tag; } catch { return tag; }
}

const confined = new Set<string>();
function confine(origin: string) {
  if (confined.has(origin)) return;
  confined.add(origin);
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = `frame-src 'self' blob: ${origin}`;
  document.head.appendChild(policy);
}

export default function PublicSite({ route }: { route: string }) {
  const t = useT();
  const frameName = useId();
  const segments = route.replace(/^\/+/, "").split("/");
  const site = (() => {
    try { return decodeURIComponent(segments[1] ?? ""); } catch { return ""; }
  })();
  const page = segments.slice(2).join("/") || undefined;

  const element = useRef<HTMLIFrameElement>(null);
  const [frame, setFrame] = useState<Frame>();
  const [navigation, setNavigation] = useState<SiteNavigationItem[]>([]);
  const [chosen, setChosen] = useState<string>();
  const [failure, setFailure] = useState("");

  const texts = useRef(t);
  texts.current = t;

  useEffect(() => {
    if (!site) {
      setFailure(texts.current("sites.public.notFound"));
      return;
    }
    let live = true;
    setFailure("");
    setFrame(undefined);
    openPublicFrame({ site, ...(page ? { page } : {}), ...(chosen ? { language: chosen } : {}) }).then(
      (answer) => {
        if (!live) return;
        setFrame(answer);
        setNavigation(answer.info.navigation ?? []);
        document.title = answer.info.name;
      },
      (error: unknown) => {
        if (live) setFailure(errorText(error));
      },
    );
    return () => { live = false; };
  }, [site, page, chosen]);

  useEffect(() => {
    if (!frame) return;
    const launch = new URL(frame.url);
    if (launch.origin !== frame.origin || launch.hostname === window.location.hostname) return;
    const ticket = launch.pathname.split("/")[2];
    const siteId = frame.info.site;
    let active = true;

    async function listen(event: MessageEvent) {
      if (event.source !== element.current?.contentWindow) return;
      const request = event.data as Partial<BridgeRequest> | undefined;
      const port = event.ports[0];
      if (!port || !request || request.bridge !== BRIDGE || typeof request.id !== "string" || request.ticket !== ticket) return;
      const answer = (body: Omit<BridgeAnswer, "bridge" | "id">) => {
        port.postMessage({ bridge: BRIDGE, id: request.id, ...body });
        port.close();
      };
      if (request.site !== siteId) {
        answer({ ok: false, error: { code: "forbidden", message: "This frame has no access to that action." } });
        return;
      }
      if (request.action === "site.info") {
        try {
          const info = await publicFrameInfo(siteId, ticket);
          if (!active) return;
          setNavigation(info.navigation ?? []);
          answer({ ok: true, output: info });
        } catch (error) {
          answer({ ok: false, error: { code: error instanceof CapabilityRefusal ? error.code : "internal", message: errorText(error) } });
        }
        return;
      }
      // Anonymous public Sites never expose private sheet bindings.
      answer({ ok: false, error: { code: "forbidden", message: "Bound workspace data requires signing in." } });
    }
    const handler = (event: MessageEvent) => void listen(event);
    window.addEventListener("message", handler);
    return () => {
      active = false;
      window.removeEventListener("message", handler);
    };
  }, [frame]);

  if (failure) return <div className="ss-published"><div className="ss-frame-message" role="alert"><p>{failure}</p></div></div>;
  if (!frame) return <div className="ss-published"><LoadingBar label={t("sites.opening")}/></div>;

  const root = new URL(frame.url);
  confine(root.origin);
  const siteRoot = `${root.origin}/p/${root.pathname.split("/")[2]}/`;
  const language = frame.info.language;
  const banner = frame.info.announcementBanner;
  const isHomePage = !page || page === "index.html";
  const showBanner = Boolean(banner?.enabled && banner.message && (!banner.homeOnly || isHomePage));

  return <div className="ss-published">
    <div className="ss-frame-shell ss-published-frame">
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
      {navigation.length > 0 && <nav className="ss-site-navigation" aria-label={t("sites.settingsNavigation")}>
        {navigation.map(({ label, target }, index) => {
          if ("page" in target) return <a key={index} href={siteRoot + target.page} target={frameName}>{label}</a>;
          if ("url" in target) return <a key={index} href={target.url} target="_blank" rel="noopener noreferrer">{label}</a>;
          return null;
        })}
      </nav>}
      <iframe ref={element} name={frameName} key={frame.url} className="ss-frame" title={frame.info.name || t("sites.publishedSite")}
        src={frame.url} referrerPolicy="no-referrer" sandbox="allow-scripts"/>
      {frame.aiNotice && <footer className="ss-published-source">{frame.aiNotice}</footer>}
    </div>
  </div>;
}
