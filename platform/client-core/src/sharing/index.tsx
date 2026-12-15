import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSession } from "../account";
import { appById, kindById, turnedOff, type DeliveryItem } from "../apps";
import { useT } from "../i18n";
import type { WorkspaceFile } from "../model";
import { errorText, Popover } from "../shell";
import { sharingHere } from "../storage";
import { ChevronDown, Link, Mail, MessageSquareText, UserPlus } from "../ui/icons";
import "./button.css";

const Dialog = lazy(() => import("./ShareDialog").then(module => ({ default: module.DeliveryDialog })));

type Action = "manage" | "copy" | "chat" | "mail";
type Target = WorkspaceFile | { resolve: () => Promise<DeliveryItem> };
type Panel = { item: DeliveryItem; files?: WorkspaceFile[]; mode: "manage" | "chat" };

function resolver(target: Target) {
  if ("resolve" in target) return target.resolve;
  const resolve = kindById(target.kind)?.delivery;
  return resolve ? () => resolve(target.id) : undefined;
}

/** One action list feeds split buttons, context menus and existing app commands. Resolve at use time so
 * a revoked publication or a changed recipient scope is never taken from a cached list card. */
export function useSharing(files?: WorkspaceFile[] | (() => Promise<WorkspaceFile[]>)) {
  const t = useT();
  const session = useSession();
  const [panel, setPanel] = useState<Panel>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const scope = session?.principal;
  const identity = scope?.workspace?.id + "/" + scope?.user.id;
  const current = useRef(identity);
  useEffect(() => {
    current.current = identity;
    setPanel(undefined);
    setNotice("");
    return () => { current.current = ""; };
  }, [identity]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  function enabled(id: string) {
    const app = appById(id);
    return app && app.state !== "planned" && !turnedOff(app, session?.servicesOff) ? app : undefined;
  }

  async function open(action: Action, target: Target) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice("");
    try {
      const resolve = resolver(target);
      const item: DeliveryItem | undefined = resolve ? await resolve() : "id" in target ? { file: target, title: target.name } : undefined;
      if (!item || current.current !== identity) return;
      const { file, publication } = item;
      if (action === "manage" || action === "chat") {
        if (!sharingHere() || (action === "manage" ? !file : !enabled("chat"))) {
          setNotice(t("workspace.askForAccess"));
          return;
        }
        const catalog = action === "manage" && typeof files === "function" ? await files() : undefined;
        if (current.current === identity) setPanel({ item, mode: action, files: catalog });
        return;
      }
      if (publication && !publication.reply) {
        setNotice(t("workspace.send.unpublished"));
        return;
      }
      const link = publication?.reply && location.origin + "/" + publication.reply;
      if (action === "copy") {
        const url = link || (file && location.origin + "/d/" + file.id);
        if (!url) return;
        await navigator.clipboard.writeText(url);
        setNotice(t("workspace.share.linkCopied"));
        return;
      }
      const compose = enabled("mail")?.composeShared;
      if (!compose || !scope?.workspace) {
        setNotice(t("workspace.send.noMailbox"));
        return;
      }
      // Preparing a draft never grants rights. Mail checks the actual recipients before it sends.
      await compose({ user: scope.user.id, workspace: scope.workspace.id, subject: item.title, text: link || "", file: publication ? undefined : file });
    } catch (error) {
      setNotice(action === "copy" ? t("workspace.send.copyFailed") : errorText(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function actions(target: Target) {
    const server = sharingHere();
    const entry = (action: Action, label: string, Icon: typeof Link, disabled = false) => ({
      id: "share." + action, label, icon: <Icon size={18}/>, disabled: disabled || busy, run: () => void open(action, target),
    });
    return [
      entry("copy", t(resolver(target) ? "workspace.send.copyReply" : "workspace.copyLink"), Link),
      ...(server && enabled("chat") ? [entry("chat", t("workspace.send.chat"), MessageSquareText)] : []),
      ...(server && enabled("mail")?.composeShared ? [entry("mail", t("workspace.send.email"), Mail)] : []),
      entry("manage", t("workspace.send.manage"), UserPlus, !server),
    ];
  }

  const renderOverlay = (onParts?: () => void) => <>
    {panel && <Suspense fallback={null}>
      <Dialog item={panel.item} mode={panel.mode} onParts={onParts} files={Array.isArray(files) ? files : panel.files} onClose={() => setPanel(undefined)}/>
    </Suspense>}
    {notice && createPortal(<div className="sh-feedback" role="status">{notice}</div>, document.body)}
  </>;
  return { actions, open, renderOverlay, overlay: renderOverlay(), busy, isOpen: Boolean(panel) };
}

/** The primary button always opens access management. The arrow only opens shortcuts. */
export function ShareButton({ sharing, target, compact, beforeOpen }: {
  sharing: ReturnType<typeof useSharing>; target: Target; compact?: boolean; beforeOpen?: (open: () => void) => void;
}) {
  const t = useT();
  const run = (open: () => void) => beforeOpen ? beforeOpen(open) : open();
  return <span className={compact ? "sh-split sh-compact" : "sh-split"}>
    <button type="button" className="sh-primary" aria-label={t("workspace.share")} disabled={sharing.busy || !sharingHere()}
      title={t(sharingHere() ? "workspace.send.manage" : "workspace.availableOnceTheServerIsConnected")}
      onClick={() => run(() => void sharing.open("manage", target))}>
      <UserPlus size={18}/><span>{t("workspace.share")}</span>
    </button>
    <Popover className="sh-shortcuts" label={t("workspace.send.options")} icon={<ChevronDown size={17}/>}>
      {sharing.actions(target).map(action => <button key={action.id} type="button" disabled={action.disabled}
        onClick={() => run(action.run)}>{action.icon}{action.label}</button>)}
    </Popover>
  </span>;
}
