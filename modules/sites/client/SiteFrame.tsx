import { useEffect, useRef, useState } from "react";
import { BINDING_CHANGED, BRIDGE, bridgeActions, bridgeCapabilities, SOURCE_SAVED, type BridgeAction, type BridgeAnswer, type BridgeNotice, type BridgeRequest } from "@open-workspace/sites-contracts";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { openFrame, type Frame } from "./api";

/*
 * A Site's page in a frame from the Site's own origin, and the workspace's half of the bridge (docs/design/sites.md,
 * section 4; SITE-10, SAT-12). The frame may run scripts and keep its own storage on its origin; it may not navigate
 * the workspace's page. The workspace answers a request only when it comes from the frame it made, from the Site's
 * origin, for the Site it shows, and only for the bridge's actions; each of those it asks the server as the visitor, who
 * checks again. Nothing of the workspace's session reaches the frame.
 */

/** What the frame shows: the published site, or a version of the draft. */
export interface FrameTarget { site?: string; home?: boolean; version?: number; page?: string }

/** How often an open page asks whether the visitor may still see the data it shows: access taken away ends within it (SITE-14). */
const RECHECK_MS = 4000;

export function SiteFrame({ target, title, className, onOpened, reload = 0 }: {
  target: FrameTarget; title: string; className?: string; onOpened?: (frame: Frame) => void; reload?: number;
}) {
  const t = useT();
  const element = useRef<HTMLIFrameElement>(null);
  const [frame, setFrame] = useState<Frame>();
  const [failure, setFailure] = useState("");
  const [renewal, setRenewal] = useState(0);
  const opened = useRef(onOpened);
  opened.current = onOpened;
  // The bindings the page asked about, with their spreadsheet and what the visitor may do now (S3).
  const watched = useRef(new Map<string, { source?: string; read?: boolean; write?: boolean }>());
  const notify = (binding: string) => {
    const window_ = element.current?.contentWindow;
    if (window_ && frame) window_.postMessage({ bridge: BRIDGE, event: "binding.changed", binding } satisfies BridgeNotice, frame.origin);
  };
  const check = async (binding: string) => {
    if (!frame) return;
    const before = watched.current.get(binding);
    const now = await callCapability<{ source: string; read: boolean; write: boolean }>("sites.binding.check", {
      site: frame.info.site, binding, ...(frame.info.release === null ? { version: frame.info.version } : {}),
    }).catch(() => ({ source: before?.source, read: false, write: false }));
    watched.current.set(binding, now);
    if (before?.read !== undefined && (before.read !== now.read || before.write !== now.write)) notify(binding);
  };
  // What someone else changes in a bound spreadsheet arrives as its save; the page reads it again, and nothing it shows is written back.
  useLiveEvents(frame ? [SOURCE_SAVED, BINDING_CHANGED] : [], (event) => {
    const changed = event.type === BINDING_CHANGED ? undefined : (event.data as { id?: string } | undefined)?.id ?? event.subject;
    for (const [binding, state] of watched.current) if (!changed || state.source === changed) notify(binding);
  });
  useEffect(() => {
    if (!frame) return;
    watched.current.clear();
    const timer = window.setInterval(() => { for (const binding of watched.current.keys()) void check(binding); }, RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [frame]);

  useEffect(() => {
    let live = true;
    setFailure("");
    openFrame(target).then((answer) => {
      if (!live) return;
      setFrame(answer);
      opened.current?.(answer);
    }, (error: unknown) => { if (live) { setFrame(undefined); setFailure(errorText(error)); } });
    return () => { live = false; };
  }, [target.site, target.home, target.version, target.page, reload, renewal]);

  // A frame's address opens the Site for a while; a new one is asked for before it runs out.
  useEffect(() => {
    if (!frame) return;
    const timer = window.setTimeout(() => setRenewal((count) => count + 1), Math.max(10_000, frame.expiresAt - Date.now() - 60_000));
    return () => window.clearTimeout(timer);
  }, [frame]);

  useEffect(() => {
    if (!frame) return;
    async function listen(event: MessageEvent) {
      const window_ = element.current?.contentWindow;
      // Only the frame this page made speaks on its bridge; a message from any other window is not its.
      if (!window_ || event.source !== window_) return;
      const request = event.data as Partial<BridgeRequest> | null;
      if (!request || request.bridge !== BRIDGE || typeof request.id !== "string") return;
      const answer = (body: Omit<BridgeAnswer, "bridge" | "id">) => window_.postMessage({ bridge: BRIDGE, id: request.id, ...body }, frame!.origin);
      const refuse = (code: string, message: string) => answer({ ok: false, error: { code, message } });
      // A page that is not on the Site's origin any more, or says it is another Site, is refused (SAT-12).
      if (event.origin !== frame!.origin) return;
      if (request.site !== frame!.info.site) return refuse("forbidden", "This frame shows another Site: a page asks only for its own.");
      if (!(bridgeActions as readonly string[]).includes(String(request.action))) return refuse("unsupported", `The bridge does not do ${String(request.action)}.`);
      if (request.action === "site.info") return answer({ ok: true, output: frame!.info });
      const capability = bridgeCapabilities[request.action as BridgeAction];
      if (!capability) return refuse("unsupported", `The bridge does not do ${String(request.action)}.`);
      const given = request.input && typeof request.input === "object" ? request.input as Record<string, unknown> : {};
      if (typeof given.binding === "string" && !watched.current.has(given.binding)) {
        watched.current.set(given.binding, {});
        void check(given.binding);
      }
      try {
        // What the frame shows is the page's to say, not the frame's: its Site, and its release or draft version.
        const output = await callCapability(capability, { ...given, site: frame!.info.site, ...(frame!.info.release === null ? { version: frame!.info.version } : {}) });
        answer({ ok: true, output });
      } catch (error) {
        refuse(error instanceof CapabilityRefusal ? error.code : "internal", errorText(error));
      }
    }
    const handler = (event: MessageEvent) => void listen(event);
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [frame]);

  if (failure) return <div className={`ss-frame-message ${className ?? ""}`} role="alert"><p>{failure}</p></div>;
  if (!frame) return <div className={`ss-frame-message ${className ?? ""}`} role="status"><p>{t("sites.opening")}</p></div>;
  return <iframe ref={element} key={frame.url} className={`ss-frame ${className ?? ""}`} title={title} src={frame.url} referrerPolicy="no-referrer"
    sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"/>;
}
