import {
  CHAT_LINK_PREVIEW_IMAGE_KEY,
  CHAT_LINK_PREVIEW_IMAGES,
  chatLinkPreviewImageUrl,
  type OutsideLinkPreview,
} from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { Globe, X } from "@open-workspace/client-core/ui/icons";

/*
 * Outside https link preview card (LK4; CHAT-131).
 * Renders in a ResourceCard-compatible frame with favicon + title on top, sanitized workspace-hosted
 * cover image in the middle, and description + site name below. Never makes a request to the outside
 * origin: only workspace-hosted `/workspace-api/chat/link-previews/...` paths are ever loaded in <img>.
 */

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function safeWorkspaceImage(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const prefix = `${CHAT_LINK_PREVIEW_IMAGES}/`;
  if (!url.startsWith(prefix)) return undefined;
  const key = url.slice(prefix.length);
  return CHAT_LINK_PREVIEW_IMAGE_KEY.test(key) ? url : undefined;
}

export function OutsideLinkPreviewCard({
  preview,
  onRemove,
}: {
  preview: OutsideLinkPreview;
  onRemove?: () => void;
}) {
  const t = useT();
  const safeFavicon = safeWorkspaceImage(preview.faviconUrl);
  const safeCover = preview.imageKey && CHAT_LINK_PREVIEW_IMAGE_KEY.test(preview.imageKey)
    ? chatLinkPreviewImageUrl(preview.imageKey)
    : undefined;
  const site = preview.siteName || hostnameOf(preview.url);
  const safeHref = preview.url.startsWith("https://") ? preview.url : undefined;

  return (
    <div
      className={`ch-link-preview${onRemove ? " composer" : ""}`}
      role="group"
      aria-label={t("chat.linkPreview.card", { title: preview.title })}
      data-testid="outside-link-preview-card"
    >
      <div className="ch-link-preview-head">
        {safeFavicon
          ? <img className="ch-link-preview-favicon" src={safeFavicon} alt="" width={16} height={16} draggable={false} />
          : <Globe size={16} className="ch-link-preview-icon" aria-hidden="true" />}
        {safeHref
          ? (
            <a className="ch-link-preview-title" href={safeHref} target="_blank" rel="noopener noreferrer">
              {preview.title}
            </a>
          )
          : <span className="ch-link-preview-title">{preview.title}</span>}
        {onRemove && (
          <button
            type="button"
            className="ch-link-preview-remove"
            aria-label={t("chat.linkPreview.remove")}
            title={t("chat.linkPreview.remove")}
            onClick={onRemove}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {safeCover && (
        safeHref
          ? (
            <a className="ch-link-preview-cover" href={safeHref} target="_blank" rel="noopener noreferrer" tabIndex={-1}>
              <img src={safeCover} alt="" loading="lazy" draggable={false} />
            </a>
          )
          : (
            <div className="ch-link-preview-cover">
              <img src={safeCover} alt="" loading="lazy" draggable={false} />
            </div>
          )
      )}
      {preview.description && <p className="ch-link-preview-desc">{preview.description}</p>}
      <div className="ch-link-preview-site">{site}</div>
    </div>
  );
}
