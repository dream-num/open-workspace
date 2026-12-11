import type { ResolvedCard, ResolvedCardOk } from "@open-workspace/core/resource-links";
import { useEffect, useMemo, useRef, useState } from "react";
import { appById } from "./apps";
import { callCapability } from "./capabilities";
import { useCover } from "./covers";
import { useT } from "./i18n";
import { Miniature } from "./Miniature";
import type { Kind, WorkspaceFile } from "./model";
import {
  registerResourceCardRenderer,
  ResourceCardBodySlot,
  type ResourceCardSlotProps,
} from "./resource-card-slot";
import { DRIVE_FILE_GET_CAP, DRIVE_FILE_TYPE, DRIVE_FOLDER_TYPE, isDriveFileCardType } from "./resource-links";
import { ProductIcon } from "./shell";
import { askSecretary } from "./surface";
import { Check, CircleAlert, File, History, Link as LinkIcon, Lock, Sparkles, Trash2 } from "./ui/icons";
import "./resource-card.css";

/*
 * Shared workspace resource card (LK3; CHAT-134, CHAT-135, CHAT-136, CHAT-137).
 *
 * Follows Google Chat's file card anatomy:
 *  1. Header: kind product icon, title in link blue (1-line ellipsis, full-name tooltip, underline on hover), Copy link.
 *  2. Cover well: Drive's cover service cached by `savedAt` (via `useCover`), falling back to `Miniature` when
 *     `WORKSPACE_COVERS_URL` is absent; omitted completely when `card.cover` is absent (protected/label-restricted).
 *  3. Owner row: owner avatar, owner label + reader role for non-owners, and caller-provided right-aligned access control.
 *  4. Activity row: history icon + changes since last viewed / never opened.
 *  5. Summarize pill: tonal "Summarize this file" button opening Copilot with the file as context when `card.summarize`.
 *
 * Non-file resource kinds can delegate their card body through `ResourceCardBodySlot`.
 */

function defaultHref(card: ResolvedCard): string {
  const params = new URLSearchParams();
  if (card.target?.range) params.set("range", card.target.range);
  if (card.target?.slide) params.set("slide", card.target.slide);
  if (card.target?.heading) params.set("heading", card.target.heading);
  const query = params.toString();
  if (card.ref.type === DRIVE_FOLDER_TYPE) {
    return `#/drive/folder/${encodeURIComponent(card.ref.id)}${query ? `?${query}` : ""}`;
  }
  if (isDriveFileCardType(card.ref.type)) {
    return `#/file/${encodeURIComponent(card.ref.id)}${query ? `?${query}` : ""}`;
  }
  return card.url ?? `#/file/${encodeURIComponent(card.ref.id)}`;
}

function copyUrlOf(card: ResolvedCard, href?: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  const params = new URLSearchParams();
  if (card.target?.range) params.set("range", card.target.range);
  if (card.target?.slide) params.set("slide", card.target.slide);
  if (card.target?.heading) params.set("heading", card.target.heading);
  const query = params.toString();
  if (isDriveFileCardType(card.ref.type)) {
    return new URL(`/#/file/${encodeURIComponent(card.ref.id)}${query ? `?${query}` : ""}`, origin).href;
  }
  if (card.ref.type === DRIVE_FOLDER_TYPE) {
    return new URL(`/#/drive/folder/${encodeURIComponent(card.ref.id)}${query ? `?${query}` : ""}`, origin).href;
  }
  if (card.url) return card.url;
  if (href) return new URL(href.startsWith("#") ? `/${href}` : href, origin).href;
  return origin;
}

function ResourceCardCover({ card }: { card: ResolvedCardOk }) {
  const coverSpec = card.cover;
  const unitCover = coverSpec && "unit" in coverSpec ? coverSpec : undefined;
  const syntheticFile = useMemo<WorkspaceFile>(() => ({
    id: card.ref.id,
    kind: (card.kind === "smartdoc" ? "smartdoc" : card.kind) as Kind,
    name: card.name,
    parentId: null,
    createdAt: card.activity.savedAt,
    modifiedAt: card.activity.savedAt,
    savedAt: unitCover?.savedAt ?? card.activity.savedAt,
  }), [card.ref.id, card.kind, card.name, card.activity.savedAt, unitCover?.savedAt]);

  const rendered = useCover(syntheticFile);

  if (!coverSpec) return null;
  if ("image" in coverSpec) {
    return <img className="ow-rc-cover-img" src={coverSpec.image} alt={card.name} draggable={false}/>;
  }
  if (rendered) {
    const whole = Boolean(coverSpec.whole && !(coverSpec.unit === "slide" && rendered.width > 0 && rendered.height > rendered.width * 1.15));
    return (
      <img
        className={whole ? "ow-rc-cover-img whole" : "ow-rc-cover-img"}
        src={rendered.url}
        alt=""
        draggable={false}
        style={coverSpec.ownBackground ? { background: rendered.edge } : undefined}
      />
    );
  }
  return (
    <span className="ow-rc-miniature" aria-hidden="true">
      <Miniature kind={syntheticFile.kind}/>
    </span>
  );
}

export function ResourceCard({
  card,
  href,
  onOpen,
  onCopyLink,
  onSummarize,
  onRequestAccess,
  onRetry,
  accessControl,
  loading,
  error,
}: ResourceCardSlotProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [requestState, setRequestState] = useState<"idle" | "busy" | "sent" | "error">("idle");
  const copiedTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
  }, []);

  if (loading) {
    return (
      <div className="ow-rc ow-rc-loading" role="status" aria-label={t("workspace.resourceCard.loading")} data-testid="resource-card" data-state="loading">
        <div className="ow-rc-head">
          <span className="ow-rc-skel ow-rc-skel-icon" aria-hidden="true"/>
          <span className="ow-rc-skel ow-rc-skel-title" aria-hidden="true"/>
        </div>
        <div className="ow-rc-well ow-rc-well-empty" aria-hidden="true"/>
      </div>
    );
  }

  if (error) {
    return (
      <div className="ow-rc ow-rc-state ow-rc-error" role="alert" data-testid="resource-card" data-state="error">
        <CircleAlert size={20} aria-hidden="true"/>
        <span className="ow-rc-state-text">{t("workspace.resourceCard.error")}</span>
        {onRetry && (
          <button
            type="button"
            className="ow-rc-state-action"
            onClick={(event) => { event.stopPropagation(); onRetry(); }}
          >
            {t("workspace.resourceCard.retry")}
          </button>
        )}
      </div>
    );
  }

  if (card.state === "restricted") {
    const handleRequest = async () => {
      if (requestState === "busy" || requestState === "sent") return;
      if (onRequestAccess) {
        onRequestAccess();
        setRequestState("sent");
        return;
      }
      setRequestState("busy");
      try {
        await callCapability("drive.access.request", { id: card.ref.id, role: "viewer" });
        setRequestState("sent");
      } catch {
        setRequestState("error");
      }
    };
    return (
      <div className="ow-rc ow-rc-state ow-rc-restricted" role="group" aria-label={t("workspace.resourceCard.restricted")} data-testid="resource-card" data-state="restricted">
        <Lock size={20} aria-hidden="true"/>
        <span className="ow-rc-state-text">{t("workspace.resourceCard.restricted")}</span>
        {card.canRequestAccess && (
          <button
            type="button"
            className="ow-rc-state-action"
            disabled={requestState === "busy" || requestState === "sent"}
            onClick={(event) => { event.stopPropagation(); void handleRequest(); }}
          >
            {requestState === "sent" ? t("workspace.resourceCard.accessRequested") : t("workspace.resourceCard.requestAccess")}
          </button>
        )}
      </div>
    );
  }

  if (card.state === "trashed") {
    const label = card.name ? t("workspace.resourceCard.trashed", { name: card.name }) : t("workspace.resourceCard.trashedUnnamed");
    return (
      <div className="ow-rc ow-rc-state ow-rc-trashed" role="group" aria-label={label} data-testid="resource-card" data-state="trashed">
        <Trash2 size={20} aria-hidden="true"/>
        <span className="ow-rc-state-text">{label}</span>
      </div>
    );
  }

  if (card.state === "deleted") {
    return (
      <div className="ow-rc ow-rc-state ow-rc-deleted" role="group" aria-label={t("workspace.resourceCard.deleted")} data-testid="resource-card" data-state="deleted">
        <File size={20} aria-hidden="true"/>
        <span className="ow-rc-state-text">{t("workspace.resourceCard.deleted")}</span>
      </div>
    );
  }

  const okCard = card;
  const resolvedHref = href ?? defaultHref(okCard);

  function handleOpen() {
    onOpen?.();
  }

  function handleCopy() {
    if (onCopyLink) {
      onCopyLink();
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(copyUrlOf(okCard, resolvedHref)).catch(() => {});
    }
    setCopied(true);
    if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 2000);
  }

  function handleSummarize() {
    if (onSummarize) {
      onSummarize();
      return;
    }
    askSecretary({
      surface: {
        moduleId: "drive",
        surfaceId: `/file/${encodeURIComponent(okCard.ref.id)}`,
        providerId: DRIVE_FILE_TYPE,
        resources: [okCard.ref],
        contentRefs: [{
          resource: okCard.ref,
          capability: DRIVE_FILE_GET_CAP,
          input: { id: okCard.ref.id },
          description: okCard.name,
        }],
      },
      prompt: t("workspace.resourceCard.summarizeFile"),
    });
  }

  const ownerBase = card.owner.isCaller
    ? t("workspace.resourceCard.ownerYou")
    : t("workspace.resourceCard.ownerOther", { name: card.owner.name });
  const roleSuffix = !card.owner.isCaller ? t(`workspace.resourceCard.role.${card.reader.role}`) : "";
  const ownerLine = roleSuffix ? `${ownerBase} · ${roleSuffix}` : ownerBase;

  const activityLine = card.activity.openedAt === undefined
    ? t("workspace.resourceCard.activity.neverOpened")
    : card.activity.savedAt > card.activity.openedAt
      ? (card.activity.lastEditorName
        ? t("workspace.resourceCard.activity.editedBy", { name: card.activity.lastEditorName })
        : t("workspace.resourceCard.activity.edited"))
      : t("workspace.resourceCard.activity.noChanges");

  const ownerInitial = [...(card.owner.name.trim() || "?")][0]!.toUpperCase();

  const AppIcon = !isDriveFileCardType(card.ref.type) && appById(card.ref.type.split(".")[0])?.icon;
  const defaultBody = (
    <>
      {card.cover && (
        <div
          className="ow-rc-well"
          title={t("workspace.resourceCard.openFile", { name: card.name })}
          onClick={() => {
            handleOpen();
            if (typeof window !== "undefined") {
              if (resolvedHref.startsWith("#")) window.location.hash = resolvedHref;
              else window.location.assign(resolvedHref);
            }
          }}
        >
          <ResourceCardCover card={card}/>
        </div>
      )}
      <div className="ow-rc-meta">
        <div className="ow-rc-row ow-rc-owner">
          {card.owner.avatar
            ? <img className="ow-rc-avatar" src={card.owner.avatar} alt="" width={20} height={20}/>
            : <span className="ow-rc-avatar" aria-hidden="true">{ownerInitial}</span>}
          <span className="ow-rc-owner-text" title={ownerLine}>{ownerLine}</span>
          {accessControl && (
            <div className="ow-rc-access" onClick={(event) => event.stopPropagation()}>
              {accessControl}
            </div>
          )}
        </div>
        <div className="ow-rc-row ow-rc-activity">
          <span className="ow-rc-activity-icon" aria-hidden="true"><History size={16}/></span>
          <span>{activityLine}</span>
        </div>
      </div>
      {card.summarize && (
        <div className="ow-rc-footer">
          <button
            type="button"
            className="ow-rc-summarize"
            onClick={(event) => { event.stopPropagation(); handleSummarize(); }}
          >
            <Sparkles size={16} aria-hidden="true"/>
            <span>{t("workspace.resourceCard.summarizeFile")}</span>
          </button>
        </div>
      )}
    </>
  );

  return (
    <div
      className="ow-rc"
      role="group"
      aria-label={card.name}
      data-testid="resource-card"
      data-state="ok"
      data-kind={card.kind}
      data-ref={`${card.ref.type}:${card.ref.id}`}
    >
      <div className="ow-rc-head">
        <span className="ow-rc-icon" aria-hidden="true">
          {AppIcon ? <AppIcon size={20}/> : card.kind === "upload" ? <File size={20}/> : <ProductIcon kind={card.kind} size={20}/>}
        </span>
        <a
          className="ow-rc-title"
          href={resolvedHref}
          title={card.name}
          onClick={handleOpen}
        >
          {card.name}
        </a>
        <span className="ow-rc-copy-wrap">
          {copied && <span className="ow-rc-copied" role="status">{t("workspace.resourceCard.linkCopied")}</span>}
          <button
            type="button"
            className="ow-rc-copy"
            aria-label={copied ? t("workspace.resourceCard.linkCopied") : t("workspace.resourceCard.copyLink")}
            title={copied ? t("workspace.resourceCard.linkCopied") : t("workspace.resourceCard.copyLink")}
            onClick={(event) => { event.stopPropagation(); handleCopy(); }}
          >
            {copied ? <Check size={16} aria-hidden="true"/> : <LinkIcon size={16} aria-hidden="true"/>}
          </button>
        </span>
      </div>
      <ResourceCardBodySlot card={card} href={resolvedHref} onOpen={onOpen} fallback={defaultBody}/>
    </div>
  );
}

registerResourceCardRenderer(ResourceCard);

export default ResourceCard;
