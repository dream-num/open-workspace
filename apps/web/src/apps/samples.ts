import type { WorkspaceFile } from "../../../../platform/client-core/src/model";
import { templateById } from "../../../../modules/office/client/templates";

// The sample files of a new workspace. Templates added later are offered on the home pages only.
const samples = ["brief", "notes", "guidelines", "budget", "roadmap", "inventory", "launch", "pitch", "workshop"];

/** What a workspace holds when it is opened for the first time: two folders and a file from each sample template. */
export function starterFiles(): WorkspaceFile[] {
  const now = Date.now();
  const daysAgo = (days: number) => now - days * 86_400_000;
  return [
    { id: "sample-studio", kind: "folder", name: "Studio projects", parentId: null, createdAt: daysAgo(34), modifiedAt: daysAgo(4) },
    { id: "sample-ops", kind: "folder", name: "Operations", parentId: null, createdAt: daysAgo(34), modifiedAt: daysAgo(6) },
    ...samples.flatMap((id) => templateById(id) ?? []).map((template, index) => ({
      id: `sample-${template.id}`,
      name: template.name,
      kind: template.kind,
      parentId: ["roadmap", "brief", "launch"].includes(template.id) ? "sample-studio"
        : ["notes", "budget", "inventory"].includes(template.id) ? "sample-ops" : null,
      templateId: template.id,
      createdAt: daysAgo(index + 12),
      modifiedAt: daysAgo(index),
      openedAt: index < 6 ? daysAgo(index) : undefined,
      starred: ["brief", "roadmap", "launch"].includes(template.id),
    })),
  ];
}
