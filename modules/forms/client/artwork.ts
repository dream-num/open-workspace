import { translateText } from "@open-workspace/client-core/i18n";
import { isSafeHttpUrl, validImageData, type FormTemplateDefinition, type FormTheme } from "@open-workspace/forms-contracts";

// Resolve a stored key only against bundled assets. The browser loads an image when it is displayed.
const images = import.meta.glob<string>("./headers/*.webp", { eager: true, query: "?url&no-inline", import: "default" });

export function artwork(theme: Pick<FormTheme, "headerArtwork" | "headerImageUrl" | "headerImageData">) {
  if (isSafeHttpUrl(theme.headerImageUrl)) return theme.headerImageUrl;
  if (validImageData(theme.headerImageData)) return theme.headerImageData;
  if (!theme.headerArtwork) return;
  return images[`./headers/${theme.headerArtwork}.webp`];
}

export function imagePosition({ headerImageData, headerImageUrl, headerPosition }: Pick<FormTheme, "headerImageData" | "headerImageUrl" | "headerPosition">) {
  if (headerImageData && !headerImageUrl && headerPosition) return `${headerPosition.x}% ${headerPosition.y}%`;
}

export function templateName(template: FormTemplateDefinition) {
  return translateText(`forms.template.form.${template.id}.name`, template.name);
}
