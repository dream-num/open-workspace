import { useEffect, useMemo, useRef } from "react";
import type { FormCoverContent } from "@open-workspace/core/api";
import type { MiniatureProps } from "@open-workspace/client-core/apps";
import { useLocale } from "@open-workspace/client-core/i18n";
import { PlainMiniature } from "@open-workspace/client-core/Miniature";
import { localizeStarter, templateById, type FormTemplateDefinition } from "@open-workspace/forms-contracts";
import { coverHeight, coverOf, coverWidth, headerHeight, paintCover } from "@open-workspace/forms-contracts/cover";
import { artwork, imagePosition, templateName } from "./artwork";

export function TemplatePreview({ template }: { template: FormTemplateDefinition }) {
  const title = templateName(template);
  const cover = useMemo(() => coverOf({ ...template, title }), [template, title]);
  return <CoverPreview cover={cover} />;
}

export function CoverPreview({ cover }: { cover: FormCoverContent }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const src = artwork(cover);
  useEffect(() => {
    const target = canvas.current;
    const ctx = target?.getContext("2d");
    if (target && ctx) paintCover(ctx, cover, target.width, Boolean(src));
  }, [cover, src]);
  return (
    <span style={{ display: "block", position: "relative", width: "100%", height: "100%" }} aria-hidden="true">
      <canvas ref={canvas} width={coverWidth * 2} height={coverHeight * 2} style={{ display: "block", width: "100%", height: "100%" }} />
      {src && <img src={src} alt="" loading="lazy" style={{
        position: "absolute", inset: 0, width: "100%", height: `${headerHeight / coverHeight * 100}%`, objectFit: "cover", objectPosition: imagePosition(cover),
      }} />}
    </span>
  );
}

export default function FormMiniature({ kind, templateId }: MiniatureProps) {
  const locale = useLocale();
  const template = useMemo(() => {
    const source = templateId && templateById(templateId);
    return source && localizeStarter(source, locale);
  }, [locale, templateId]);
  return template ? <TemplatePreview template={template} /> : <PlainMiniature kind={kind} />;
}
