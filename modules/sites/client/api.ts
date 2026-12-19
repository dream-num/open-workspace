import { API } from "@open-workspace/core/api";
import type { BindingState, DataBinding, SiteAnalyticsReport, SiteAnnouncementBanner, SiteInfo, SiteProject, SiteProposal, SitePublicationReview, SiteRelease, SiteVersion } from "@open-workspace/sites-contracts";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";

/*
 * What the Sites app asks the server: the sites module's capabilities, the same programs call, and the frame of a Site,
 * which only the page asks for (POST /workspace-api/sites/frame).
 */

export type Project = SiteProject & { preview?: string; publishedUrl: string | null };

export const getProject = (site: string) => callCapability<Project>("sites.project.get", { site });
export const listReleases = (site: string) => callCapability<SiteRelease[]>("sites.release.list", { site });
export const listVersions = (site: string) => callCapability<SiteVersion[]>("sites.draft.versions", { site });
export const listProposals = (site: string) => callCapability<SiteProposal[]>("sites.proposal.list", { site });
export const readFile = (site: string, path: string) => callCapability<{ content: string; encoding: string; version: number }>("sites.file.read", { site, path });
export const readPart = (site: string, version: number, path: string, start: number) =>
  callCapability<{ parts: { tag: string; html: string; binding?: string }[] }>("sites.part.read", { site, version, path, start });
export const updateDraft = (input: object) => callCapability<{ version: number; preview: string }>("sites.draft.update", input);
export const reviewPublication = (site: string, version: number) => callCapability<{ version: number; publication: SitePublicationReview }>("sites.preview.create", { site, version, publication: true });
export const publish = (input: { site: string; version?: number; address?: string; confirmRepair?: boolean; review?: string }) =>
  callCapability<{ release: SiteRelease; address: string; url: string }>("sites.release.publish", input);
export const unpublish = (site: string) =>
  callCapability<{ site: string; previousRelease: string; unpublishedAt: number }>("sites.release.unpublish", { site });
export const updateProject = (input: {
  site: string;
  address?: string;
  editorsPublish?: boolean;
  publicAccess?: boolean;
  customDomain?: string | null;
  searchIndexing?: boolean;
  analyticsId?: string | null;
  announcementBanner?: SiteAnnouncementBanner | null;
}) => callCapability<Project>("sites.project.update", input);
export const getAnalytics = (site: string, days = 30) =>
  callCapability<SiteAnalyticsReport>("sites.analytics.get", { site, days });
export const restore = (site: string, release: string) => callCapability<{ release: SiteRelease; address: string; url: string }>("sites.release.restore", { site, release });

/** What the server answers for a frame: its address on the Site's origin, until when, and what the page may learn of the Site. */
export interface Frame { url: string; origin: string; expiresAt: number; aiNotice?: string; info: SiteInfo; address: string | null }

async function readFrame<T>(path: string, input: object): Promise<T> {
  const response = await fetch(`${API}/sites/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), cache: "no-store" });
  const body = await response.json().catch(() => ({ code: "internal" }));
  if (!response.ok) throw new CapabilityRefusal(body.code ?? "internal", body.message ?? response.statusText);
  return body as T;
}

export const openFrame = (input: { site: string; version?: number; page?: string; language?: string }) =>
  readFrame<Frame | { starter: string }>("frame", input.version ? { ...input, allowStarter: true } : input);
export const frameInfo = (site: string, ticket: string) => readFrame<SiteInfo>("frame-info", { site, ticket });
export const openPublicFrame = (input: { site?: string; domain?: string; page?: string; language?: string }) => readFrame<Frame>("public-frame", input);
export const publicFrameInfo = (site: string, ticket: string) => readFrame<SiteInfo>("public-frame-info", { site, ticket });

/* Bound to sheets (S2): the draft's bindings as its editors see them, and what a spreadsheet offers to bind to. */
export const createDashboardSheet = (name: string, rows: (string | number)[][]) =>
  callCapability<{ id: string }>("office.document.create", { kind: "sheet", name, rows });
export const listBindings = (site: string) => callCapability<{ version: number; bindings: DataBinding[] }>("sites.binding.list", { site });
export const validateBindings = (site: string, version?: number) =>
  callCapability<{ version: number; bindings: BindingState[] }>("sites.binding.validate", { site, ...(version ? { version } : {}) });
export const createBinding = (input: { site: string; baseVersion: number; binding: object }) => callCapability<{ version: number; binding: DataBinding }>("sites.binding.create", input);
export const removeBinding = (input: { site: string; baseVersion: number; binding: string }) => callCapability<{ version: number }>("sites.binding.remove", input);
/** A spreadsheet's worksheets, named ranges and tables, by the ids a binding keeps. Answered by the office module, when the workspace has it. */
export interface SheetRanges {
  sheets: { id: string; name: string }[];
  names: { id: string; name: string; sheet: string | null; range: string | null }[];
  tables: { id: string; name: string; sheet: string; range: string }[];
}
export const listRanges = (id: string) => callCapability<SheetRanges>("office.range.list", { id });
export const readHeaders = async (id: string, target: { sheet: string; name?: string; table?: string } | { sheetName: string; range: string }) => {
  if ("range" in target) {
    const block = await callCapability<{ values: unknown[][] }>("office.sheet.read", { id, sheet: target.sheetName, range: target.range });
    return (block.values[0] ?? []).map((cell) => String(cell ?? "").trim()).filter(Boolean);
  }
  const found = await callCapability<{ headers?: string[] }>("office.range.read", { id, ...target });
  return (found.headers ?? []).filter(Boolean);
};

/** What the page in a frame asks about one of the Site's bindings, carried to the server under the visitor's own session. */
export const frameData = <T,>(site: string, ticket: string, action: string, input?: unknown) => readFrame<T>("frame-data", { site, ticket, action, ...(input && typeof input === "object" ? { input } : {}) });
