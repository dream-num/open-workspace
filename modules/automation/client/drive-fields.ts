import { isContainer } from "@open-workspace/core/files";
import { fileIdInRoute } from "@open-workspace/core/navigation";
import type { FilePickerOptions } from "@open-workspace/core/file-sending";
import { driveTargets, type DriveTarget } from "@open-workspace/automation-contracts/action-inputs";
export { driveAttachments, driveTarget, driveTargets, type DriveTarget } from "@open-workspace/automation-contracts/action-inputs";

const labels: Record<string, string> = {
  sources: "sources", sourceFiles: "sources", sourceFileId: "source", source: "source", sample: "sample",
  files: "files", ids: "files", fileIds: "files", selectedFileIds: "files", attachments: "attachments",
  destinationFolderId: "destination", targetFolderId: "destination", supersedesFileId: "supersedes",
};

/** Field, card and validation message all name the same resource, including actions with several file inputs. */
export function driveLabel(target: DriveTarget, key: string, t: (id: string) => string) {
  return t(Object.hasOwn(labels, key) ? `flows.drive.${labels[key]}` : `flows.drive.target.${target}`);
}

export function acceptsTarget(target: DriveTarget, file: { kind: string; mediaType?: string }) {
  const options: FilePickerOptions = driveTargets[target];
  if (isContainer(file.kind)) return Boolean(options.folders);
  if (target === "upload") return file.kind === "upload" && Boolean(file.mediaType?.startsWith("image/"));
  if (target === "meeting" && file.kind === "upload") return file.mediaType === "application/pdf";
  if (options.mediaTypes && !options.mediaTypes.includes(file.mediaType ?? "")) return false;
  return !options.kinds || options.kinds.includes(file.kind);
}

/** Accept the editor, folder and copy-link routes. Never fetch a pasted URL or mistake its last query value for a file. */
export function driveId(text: string, origin: string): string | undefined {
  const value = text.trim();
  if (/^[^\s\\/:#?&=]+$/.test(value)) return value;
  if (!/^(?:https?:\/\/|\/|#\/)/i.test(value)) return;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password) return;
    const route = url.hash.startsWith("#/") ? url.hash.slice(1) : url.pathname;
    const match = /^\/(?:file|folder|project|d)\/([^/?#]+)(?:[/?#]|$)/.exec(route);
    return match ? fileIdInRoute(match[1]) : undefined;
  } catch {
    return;
  }
}
