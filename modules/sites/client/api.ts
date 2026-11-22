import { API } from "@open-workspace/core/api";
import type { SiteInfo, SiteProject, SiteProposal, SiteRelease, SiteVersion } from "@open-workspace/sites-contracts";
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
export const updateDraft = (input: object) => callCapability<{ version: number; preview: string }>("sites.draft.update", input);
export const publish = (input: { site: string; version?: number; address?: string }) =>
  callCapability<{ release: SiteRelease; address: string; url: string }>("sites.release.publish", input);
export const restore = (site: string, release: string) => callCapability<{ release: SiteRelease; address: string; url: string }>("sites.release.restore", { site, release });

/** What the server answers for a frame: its address on the Site's origin, until when, and what the page may learn of the Site. */
export interface Frame { url: string; origin: string; expiresAt: number; info: SiteInfo; address: string | null }

async function readFrame<T>(path: string, input: object): Promise<T> {
  const response = await fetch(`${API}/sites/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), cache: "no-store" });
  const body = await response.json().catch(() => ({ code: "internal" }));
  if (!response.ok) throw new CapabilityRefusal(body.code ?? "internal", body.message ?? response.statusText);
  return body as T;
}

export const openFrame = (input: { site: string; version?: number; page?: string }) => readFrame<Frame>("frame", input);
export const frameInfo = (site: string, ticket: string) => readFrame<SiteInfo>("frame-info", { site, ticket });
