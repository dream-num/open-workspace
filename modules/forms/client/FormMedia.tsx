import { useT } from "@open-workspace/client-core/i18n";
import { isSafeHttpUrl, type FormLayoutBlock, type FormQuestion } from "@open-workspace/forms-contracts";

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
  if (!block.url || !isSafeHttpUrl(block.url)) return null;
  if (block.kind === "image") {
    return <img className="fm-media" loading="lazy" referrerPolicy="no-referrer" src={block.url} alt={block.alt ?? ""} />;
  }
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
