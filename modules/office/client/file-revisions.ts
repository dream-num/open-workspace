import { lazy } from "react";
import type { FileRevisions } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import type { OfficeKind } from "./kinds";

const Comparison = lazy(() => import("./ProjectComparison"));

export function fileRevisions(kind: OfficeKind): FileRevisions {
  return {
    async current(fileId, signal) {
      const result = await callCapability<{ fileId: string; kind: string; nativeRevision?: number }>(
        "office.version.current", { id: fileId }, { signal },
      );
      const revision = result.nativeRevision;
      if (result.fileId !== fileId || result.kind !== kind || !revision || !Number.isSafeInteger(revision) || revision < 1) return;
      return revision;
    },
    async history(fileId, signal) {
      const result = await callCapability<FileVersionsAndApprovals>("drive.file.versions", { id: fileId }, { signal });
      if (result.fileId !== fileId || result.fileKind !== kind) return [];
      // The first Drive save may already be collab:2. The native document starts at revision 1
      // regardless of that checkpoint. Office verifies retention when linking the chosen revision.
      const revisions = new Set([1]);
      for (const version of result.versions) {
        const match = version.note?.match(/\bcollab:(\d+)\b/);
        if (!match || version.fileId !== fileId) continue;
        const revision = Number(match[1]);
        if (Number.isSafeInteger(revision) && revision > 0) revisions.add(revision);
      }
      return [...revisions].sort((a, b) => b - a);
    },
    href: (fileId, revision) => "#/file/" + encodeURIComponent(fileId) + "?viewSnapshot=1&nativeRevision=" + revision,
    Comparison: kind === "doc" || kind === "smartdoc" || kind === "sheet" ? Comparison : undefined,
  };
}
