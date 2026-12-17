import { providerId, type SurfaceDescription } from "@open-workspace/client-core/surface";

const DRIVE_DOCUMENTS_PROVIDER = providerId("drive", "documents");

export interface VoiceContextFormatter {
  contextRange(label: string, detail: string): string;
  selectedText(): string;
  selectedElement(): string;
  contextFiles(count: number): string;
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Builds a concise context badge for the bottom-center voice summon capsule, combining the active
 * document/surface name with exact editor selection details (such as a spreadsheet A1 range,
 * selected document text, or slide element) when available.
 */
export function formatVoiceContext(
  surface: Pick<SurfaceDescription, "moduleId" | "providerId" | "resources" | "selection" | "viewState" | "adminContext">,
  options: { tabTitle?: string; appLabel?: string; format: VoiceContextFormatter },
): string {
  const viewState = surface.viewState as {
    title?: unknown;
    label?: unknown;
    pdf?: { name?: unknown };
    folder?: { name?: unknown };
    file?: { name?: unknown };
  } | undefined;
  const admin = surface.adminContext;

  const baseLabel = nonEmpty(viewState?.title)
    || nonEmpty(viewState?.label)
    || nonEmpty(viewState?.pdf?.name)
    || nonEmpty(viewState?.folder?.name)
    || nonEmpty(viewState?.file?.name)
    || (admin ? (
      nonEmpty(admin.selectedSettingKey)
      || nonEmpty(admin.openIncidentId)
      || nonEmpty(admin.openAlertId)
      || nonEmpty(admin.page)
    ) : "")
    || (surface.providerId === DRIVE_DOCUMENTS_PROVIDER && surface.resources.length > 1
      ? options.format.contextFiles(surface.resources.length)
      : "")
    || (surface.resources.length > 0 ? nonEmpty(options.tabTitle) : "")
    || (surface.moduleId !== "copilot" ? nonEmpty(options.appLabel) : "");

  const selection = surface.selection as {
    range?: unknown;
    start?: unknown;
    end?: unknown;
    element?: unknown;
  } | undefined;

  let selectionDetail = "";
  const range = nonEmpty(selection?.range);
  if (range) {
    selectionDetail = range;
  } else if (typeof selection?.start === "number" && typeof selection?.end === "number" && selection.end > selection.start) {
    selectionDetail = options.format.selectedText();
  } else if (nonEmpty(selection?.element)) {
    selectionDetail = options.format.selectedElement();
  }

  if (baseLabel && selectionDetail) {
    return options.format.contextRange(baseLabel, selectionDetail);
  }
  return baseLabel || selectionDetail;
}
