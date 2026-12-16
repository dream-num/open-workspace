import { useT } from "@open-workspace/client-core/i18n";
import { Paperclip, X } from "@open-workspace/client-core/ui/icons";
import { isSafeHttpUrl, validImageData, type FormAttachment, type FormImage, type FormLayoutBlock, type FormQuestion } from "@open-workspace/forms-contracts";

// Layout blocks occupy slots within a section. Shuffling changes only the questions in the remaining slots.
export function sectionItems(questions: FormQuestion[], blocks: FormLayoutBlock[] = []) {
  const items: (FormQuestion | FormLayoutBlock)[] = [...questions];
  for (const block of [...blocks].sort((a, b) => a.order - b.order)) {
    items.splice(Math.max(0, block.order), 0, block);
  }
  return items;
}

function youtubeId(url: URL) {
  const host = url.hostname.toLowerCase();
  if (!["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtube-nocookie.com"].includes(host)) return;
  const [, path, video] = url.pathname.split("/");
  const id = host === "youtu.be" ? path : path === "watch" ? url.searchParams.get("v") : video;
  return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : undefined;
}

export function FormMedia({ block }: { block: FormLayoutBlock }) {
  const t = useT();
  if (block.kind === "image") return <Picture image={block} />;
  if (!block.url || !isSafeHttpUrl(block.url)) return null;
  if (block.kind !== "video") return null;
  const id = youtubeId(new URL(block.url));
  return (
    <>
      {id ? (
        <iframe className="fm-media" loading="lazy" title={block.title || t("forms.builder.addVideo")}
          src={`https://www.youtube-nocookie.com/embed/${id}`} allowFullScreen referrerPolicy="strict-origin-when-cross-origin" />
      ) : (
        <video className="fm-media" controls preload="metadata" src={block.url} />
      )}
      <a className="fm-media-link" href={block.url} target="_blank" rel="noreferrer">{block.caption || t("forms.builder.openVideo")}</a>
    </>
  );
}

export function Picture({ image }: { image: FormImage }) {
  const src = validImageData(image.data) ? image.data : isSafeHttpUrl(image.url) ? image.url : undefined;
  if (!src) return null;
  return <img className="fm-media" loading="lazy" referrerPolicy="no-referrer" src={src} alt={image.alt ?? ""} />;
}

export function Attachments({ files, onRemove }: { files?: FormAttachment[]; onRemove?: (id: string) => void }) {
  const t = useT();
  if (!files?.length) return null;
  return (
    <div className="fm-attachments">
      {files.map((file) => (
        <span key={file.id}>
          <a href={`#/file/${encodeURIComponent(file.id)}`} target="_blank" rel="noreferrer">
            <Paperclip size={16} />{file.name}
          </a>
          {onRemove && (
            <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.media.removeFile", { name: file.name })}
              onClick={() => onRemove(file.id)}><X size={16} /></button>
          )}
        </span>
      ))}
      <small>{t("forms.media.access")}</small>
    </div>
  );
}
