import { createHash, randomUUID } from "node:crypto";
import { roles, type Role, type Subject } from "@open-workspace/core/access";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfirmedAct } from "@open-workspace/core/request";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  defaultTheme, isPage, proposalKinds, SITE_KIND, sitesAddresses,
  type BindingState, type DataBinding, type ProposalKind, type SiteAnalyticsReport, type SiteAnnouncementBanner, type SiteFile, type SiteFileInput, type SiteProject, type SiteProposal, type SitePublicationReview,
} from "@open-workspace/sites-contracts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { confirmedActOf, holdToConfirmed, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { siteRef, type SiteAccessService } from "./access.ts";
import { bindingStateSchema, newBindingInput } from "./binding.capabilities.ts";
import { checkedBindingTarget, type BindingInput, type Bindings } from "./bindings.ts";
import { checkedNavigation, personOf, releaseOf, versionSummary, viaOf, type DraftChange, type Drafts, type Limits } from "./drafts.ts";
import type { SitesRepository, StoredProject, StoredProposal, StoredVersion } from "./repository.ts";
import { declaredCells, pageParts, selectedPart } from "./page-parts.ts";
import { templateFiles, templateIds, type TemplateId } from "./templates.ts";

/*
 * What people and programs do with Sites (docs/design/sites.md, section 2), each described once and served by every
 * channel it names: the Sites app calls them over HTTP, agents over MCP, the command line and flows. A draft changes
 * through one capability whoever calls it, based on the version the change was made from. Previews are for those who
 * edit or publish. Publishing and restoring are their own permission, and a program publishes only where the
 * organization allows it (`sites.programsPublish`), for a person who may, with the audit naming the app (AG-03).
 * Who sees and who publishes the published site is changed by people, never by agents, as Drive's sharing is.
 */

const base = { version: 1, module: "sites", execution: "inline", openWorld: false } as const;
const everywhere = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: everywhere, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: everywhere, requires: { scopes: ["write"] } } as const;

const site = { type: "string", description: "The Site's id, as sites.project.list or sites.project.create give it." };
const person: JsonSchema = { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const themeSchema: JsonSchema = {
  type: "object", required: ["name"], additionalProperties: false,
  description: "A theme by its name (Simple, Aristotle, Diplomat, Vision, Level, Impression), with any of its colors (#rrggbb) or its font changed.",
  properties: { name: { type: "string" }, primary: { type: "string" }, surface: { type: "string" }, text: { type: "string" }, font: { type: "string" } },
};
const navigationSchema: JsonSchema = {
  type: "array", maxItems: 50,
  items: {
    type: "object", required: ["label", "target"],
    properties: {
      label: { type: "string" },
      target: { type: "object", description: "{ page: <path of the Site> }, { url: <https address> } or { resource: { type, id } } of the workspace." },
    },
  },
};
const fileInput: JsonSchema = {
  type: "object", required: ["path"], additionalProperties: false,
  oneOf: [{ required: ["content"], not: { anyOf: [{ required: ["driveFile"] }, { required: ["sha256"] }] } },
    { required: ["driveFile"], not: { anyOf: [{ required: ["content"] }, { required: ["encoding"] }] } }],
  properties: {
    path: { type: "string", description: "Relative to the Site, such as index.html, css/site.css or images/logo.png." },
    driveFile: { type: "string", minLength: 1, description: "An existing Drive picture, video or audio file. Its revision is retained when the draft changes." },
    sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Require these exact Drive bytes when submitting this file." },
    content: { type: "string", description: "The file's text, or its bytes in base64 when encoding is base64." },
    encoding: { enum: ["utf8", "base64"], description: "utf8, the default, for text; base64 for non-media bytes." },
  },
};
/** A Site's languages (G8, GLB-053). */
const languagesSchema: JsonSchema = {
  type: "object", required: ["supported", "default", "routing"], additionalProperties: false,
  description: "The languages the Site's pages are written in. A visitor is shown one of them: the one they choose, else the one their settings or their browser ask for, else the default; never the author's. With prefix, the pages of a language other than the default are under a folder named by its tag, such as fr-FR/index.html, and a page missing there is the default's. With single, one set of pages serves every language and is marked with the visitor's.",
  properties: {
    supported: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 2, maxLength: 64 }, description: "BCP 47 tags, such as en-US, fr-FR, ar-SA." },
    default: { type: "string", minLength: 2, maxLength: 64, description: "One of supported." },
    routing: { enum: ["prefix", "single"] },
  },
};
const brandingProperties = {
  theme: { ...themeSchema, type: ["object", "null"] }, logo: { type: ["string", "null"], description: "A path of the Site's files, or an https address." },
};
const settingsInput: JsonSchema = {
  type: "object", additionalProperties: false, description: "How the workspace draws the Site, kept with the version.",
  properties: {
    ...brandingProperties, navigation: navigationSchema,
    languages: { ...languagesSchema, type: ["object", "null"], description: `${languagesSchema.description as string} null takes the declaration away.` },
  },
};
const fileSchema: JsonSchema = {
  type: "object", required: ["path", "size", "type", "hash"],
  properties: { path: { type: "string" }, size: { type: "integer" }, type: { type: "string" }, driveFile: { type: "string", description: "The source of a media reference in an editable draft." }, hash: { type: "string", description: "SHA-256 of its bytes." } },
};
const releaseSchema: JsonSchema = {
  type: "object", required: ["id", "site", "number", "version", "publishedAt", "publishedBy", "mode"],
  properties: {
    id: { type: "string" }, site: { type: "string" }, number: { type: "integer" }, version: { type: "integer", description: "The draft version it publishes." },
    publishedAt: { type: "number" }, publishedBy: person, via: { type: "string", description: "The app that published it, when one did." },
    restoredFrom: { type: "string", description: "The release it published again." }, mode: { enum: ["live"] },
  },
};
const accessFlags: JsonSchema = {
  type: "object", required: ["canEdit", "canPublish", "canView", "canShare", "canManage"],
  properties: { canEdit: { type: "boolean" }, canPublish: { type: "boolean" }, canView: { type: "boolean" }, canShare: { type: "boolean" }, canManage: { type: "boolean" } },
};
const bannerSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["enabled", "message"],
  properties: {
    enabled: { type: "boolean" },
    message: { type: "string", maxLength: 300 },
    linkLabel: { type: "string", maxLength: 80 },
    linkUrl: { type: "string", maxLength: 500 },
    color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
    homeOnly: { type: "boolean" },
  },
};
const cellProposals: JsonSchema = { type: "object", properties: { pending: { type: "integer" }, skipped: { type: "integer" } },
  description: "Approval requests for newly authored cell declarations. Skipped cells still need a proposal by an authorized editor. A pending proposal grants no access." };
const projectSchema: JsonSchema = {
  type: "object", required: ["id", "name", "address", "version", "files", "theme", "navigation", "logo", "editorsPublish", "published", "updatedAt", "updatedBy", "access"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, address: { type: ["string", "null"], description: "The name of its published address, /s/<address>." },
    cellProposals, pendingBindings: { type: "integer", description: "Open binding proposals, for the draft's editors." }, version: { type: "integer", description: "The draft's version, which a change names as its baseVersion." }, files: { type: "array", items: fileSchema },
    theme: themeSchema, navigation: navigationSchema, logo: { type: ["string", "null"] }, editorsPublish: { type: "boolean" },
    linkedSheets: { type: "integer", description: "Distinct workbooks bound to this draft, for its editors." },
    publicAccess: { type: "boolean", description: "Whether the published release is viewable anonymously without signing in." },
    customDomain: { type: ["string", "null"], description: "Optional custom hostname mapped to this published site." },
    searchIndexing: { type: "boolean", description: "Whether public search engines may index this public site." },
    analyticsId: { type: ["string", "null"], description: "Optional external analytics measurement identifier." },
    announcementBanner: { anyOf: [bannerSchema, { type: "null" }], description: "Optional announcement banner shown above the published site." },
    unpublishedAt: { type: ["number", "null"], description: "Timestamp when the site was last unpublished, if offline." },
    publicUrl: { type: ["string", "null"], description: "Shareable anonymous public URL when publicly published." },
    published: { anyOf: [releaseSchema, { type: "null" }] }, updatedAt: { type: "number" }, updatedBy: person, access: accessFlags, driveId: { type: "string" },
    preview: { type: "string", description: "The address of the draft's preview, for its editors and publishers." },
    publishedUrl: { type: ["string", "null"], description: "The published address, once the Site is published." },
    languages: languagesSchema,
  },
};
const versionSchema: JsonSchema = {
  type: "object", required: ["version", "createdAt", "createdBy", "files", "size"],
  properties: { version: { type: "integer" }, createdAt: { type: "number" }, createdBy: person, via: { type: "string" }, files: { type: "integer" }, size: { type: "integer" } },
};
const reviewHash = { type: "string", pattern: "^[a-f0-9]{64}$" };
const publicationSchema: JsonSchema = {
  type: "object", required: ["token", "media", "audience", "inherited"], properties: {
    token: reviewHash, inherited: { type: "boolean" },
    media: { type: "array", items: { type: "object", required: ["path", "hash"], properties: { path: { type: "string" }, hash: reviewHash } } },
    audience: { type: "array", items: { type: "object", required: ["kind"], properties: { kind: { type: "string" }, id: { type: "string" } } } },
  },
};
const draftResult: JsonSchema = { type: "object", required: ["site", "version", "files", "preview"], properties: { cellProposals, site: { type: "string" }, version: { type: "integer" }, files: { type: "integer" }, preview: { type: "string", description: "The preview's address, for the Site's editors and publishers, after signing in." } } };
const offset = { type: "integer", minimum: 0, description: "Start offset returned by sites.part.read for this exact page version." };
const partPage = { site, path: { type: "string" }, version: { type: "integer", minimum: 1 }, start: offset };
const partSchema: JsonSchema = { type: "object", required: ["start", "end", "tag"], properties: {
  start: offset, end: { type: "integer" }, tag: { type: "string" }, binding: { type: "string" }, html: { type: "string" },
} };
const proposalSchema: JsonSchema = {
  type: "object", required: ["id", "site", "kind", "content", "proposedBy", "state", "createdAt"],
  properties: {
    id: { type: "string" }, site: { type: "string" }, kind: { enum: [...proposalKinds] }, content: { type: "object" }, note: { type: "string" },
    proposedBy: person, via: { type: "string" }, state: { enum: ["open", "accepted", "rejected"] }, createdAt: { type: "number" },
    decidedAt: { type: "number" }, decidedBy: person, version: { type: "integer", description: "The draft version accepting it made." },
  },
};
const subjectSchema: JsonSchema = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: { kind: { enum: ["user", "group", "members"] }, id: { type: "string", description: "The user's or the group's id; none for members." } },
};
const repairList: JsonSchema = { type: "array", items: bindingStateSchema, description: "The bindings to sheets that need repair in what was published: visitors see those parts as unavailable. Absent when there are none." };
const accessListSchema: JsonSchema = {
  type: "object", required: ["owner", "grants"],
  properties: {
    owner: { type: "string" },
    grants: { type: "array", items: { type: "object", properties: { subject: subjectSchema, role: { enum: [...roles] } } } },
  },
};

import type { SiteAssets } from "./assets.ts";

export interface CapabilityOptions {
  assets: SiteAssets;
  repository: SitesRepository;
  drafts: Drafts;
  /** The Site's bindings to sheets: what a preview and a publish say of them, and how a proposed one is made. */
  bindings: Bindings;
  registry?: CapabilityRegistry;
  access: SiteAccessService;
  documents: Documents;
  authorization: Authorization;
  events?: Events;
  /** The workspace's own address, `WORKSPACE_URL`, for links: without it a link is a path of the page. */
  workspaceUrl?: string;
  limits(context: ExecutionContext): Promise<Limits>;
  origin?: string;
  signPublication(material: string): string;
  publishing(context: ExecutionContext, site: string): Promise<void>;
  /** Whether the organization allows anonymous public publishing (`sites.publicPublishing`). */
  publicPublishingAllowed?(workspace: string): Promise<boolean>;
  /** Told when a release was published or restored, for what is recorded beside it. */
  released?(context: ExecutionContext, site: string, action: "publish" | "restore"): Promise<void>;
  now?(): number;
}

/** Whether a call comes from a program: an app acting for the person, or a way in that only programs use. */
export const fromProgram = (context: ExecutionContext) => context.actor.kind === "agent" || Boolean(context.delegation) || context.channel === "mcp" || context.channel === "automation" || context.channel === "cli";

export function siteCapabilities(options: CapabilityOptions): Capability[] {
  const { repository, drafts, bindings, access, documents, authorization, events, publishing } = options;
  /** The bindings of a version that cannot be resolved, as the caller may know them. */
  const toRepair = async (context: ExecutionContext, id: string, number: number): Promise<BindingState[]> =>
    (await bindings.validate(context, id, number)).bindings.filter((binding) => binding.state === "repair");
  const now = options.now ?? Date.now;
  const link = (path: string) => `${options.workspaceUrl?.replace(/\/+$/, "") ?? ""}${path.startsWith("#") ? `/${path}` : path}`;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown,
    confirmation?: Capability["confirmation"]): Capability => ({ definition, run: run as Capability["run"], ...(confirmation && { confirmation }) });
  async function publicationReview(context: ExecutionContext, id: string, version: number, files: SiteFile[]): Promise<SitePublicationReview> {
    if (!authorization.publicationAudience) throw new WorkspaceError("not_configured", "Reviewing the Site audience is unavailable.");
    const readAudience = () => authorization.publicationAudience!(context, [siteRef(context.workspace, id), { workspace: context.workspace, type: "drive.file", id }]);
    const audience = authorization.withTransactionReads ? await authorization.withTransactionReads(readAudience) : await readAudience();
    const media = files.map(({ path, hash }) => ({ path, hash })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const token = options.signPublication(JSON.stringify([context.workspace, context.actor.kind, context.actor.id, id, version, audience.revision, media]));
    return { token, media, audience: audience.subjects, inherited: audience.inherited };
  }
  function publicationAct(review: SitePublicationReview, version: number, address: string): ConfirmedAct {
    return { shown: { targetVersion: String(version), site: { address: sitesAddresses.published(address), audience: review.audience, inherited: review.inherited },
      attachments: review.media.map(({ path, hash }) => ({ id: path, version: hash })) }, bound: { publication: review.token } };
  }
  async function reviewVersion(context: ExecutionContext, selected: StoredVersion) {
    const media = (await drafts.prepareMedia(context, selected)).map(item => item.file);
    return repository.atomically(async () => {
      await options.assets.share(context, selected.site, media);
      return publicationReview(context, selected.site, selected.version, media);
    });
  }
  async function confirmPublication(input: Record<string, unknown>, context: ExecutionContext) {
    const id = String(input.site);
    await publishing(context, id);
    const project = await drafts.project(context, id);
    const version = typeof input.version === "number" ? input.version : project.version;
    const selected = version > 0 && await drafts.version(context.workspace, id, version);
    if (!selected) throw new WorkspaceError("not_found", `The draft has no version ${version}.`);
    const preview = await reviewVersion(context, selected);
    if (input.review && preview.token !== input.review) throw new WorkspaceError("conflict", "The media or audience changed. Review this release again.");
    const entry = (await access.entryOf(context.workspace, id))!;
    const address = typeof input.address === "string" ? input.address : project.address ?? await drafts.availableAddress(context.workspace, entry.name);
    return publicationAct(preview, version, address);
  }
  const announce = async (context: ExecutionContext, type: string, data: Record<string, unknown>, id: string) => {
    if (events) await events.publish(context, type, data, { subject: id });
  };

  /** A Site as the caller sees it, or a refusal that says nothing of a Site they cannot see. */
  async function view(context: ExecutionContext, id: string): Promise<SiteProject & { preview?: string; publishedUrl: string | null }> {
    const entry = await access.entryOf(context.workspace, id);
    const rights = entry && await access.of(context, id);
    if (!entry || !rights) throw new WorkspaceError("not_found", "There is no such Site, or it has not been shared with you.");
    let project = await drafts.project(context, id);
    // A Site made from Drive's New menu or the Sites home is an entry alone: its first editor starts it from its template.
    if (project.version === 0 && rights.canEdit) {
      const template = (templateIds as readonly string[]).includes(entry.templateId ?? "") ? entry.templateId as TemplateId : "blank";
      const start = templateFiles(template, entry.name);
      await drafts.change(context, id, 0, { files: start.files, ...(start.navigation.length ? { settings: { navigation: start.navigation } } : {}) }, await options.limits(context))
        .catch((error: unknown) => { if (!(error instanceof WorkspaceError && error.code === "conflict")) throw error; });
      project = await drafts.project(context, id);
    }
    const release = project.release ? await repository.release(context.workspace, project.release) : undefined;
    const canPreview = rights.canEdit || rights.canPublish;
    const number = canPreview ? project.version : release?.version;
    const shown = number === undefined ? undefined : await drafts.version(context.workspace, id, number);
    if (!shown) throw new WorkspaceError("not_found", "There is no published version of this Site.");
    const releaseMedia = new Map((canPreview ? [] : release?.media ?? []).map((file) => [file.path, file]));
    const visibleFiles = shown.files.map((file) => releaseMedia.get(file.path) ?? file);
    const publicAllowed = Boolean(project.publicAccess) && (await options.publicPublishingAllowed?.(context.workspace) ?? false);
    const pendingBindings = rights.canEdit
      ? await repository.proposals(context.workspace, id).then(rows => rows.filter(p => p.kind === "binding" && p.state === "open").length).catch(() => undefined)
      : undefined;
    return {
      id, name: entry.name, address: project.address, version: shown.version, files: rights.canEdit ? visibleFiles : visibleFiles.map(({ driveFile: _source, ...file }) => file),
      ...(rights.canEdit && { linkedSheets: new Set(shown.settings.bindings?.map(binding => binding.source.id)).size }),
      ...(pendingBindings !== undefined && { pendingBindings }),
      theme: shown.settings.theme ?? defaultTheme, navigation: rights.canEdit ? shown.settings.navigation : await access.navigation(context, shown.settings.navigation), logo: shown.settings.logo, editorsPublish: project.editorsPublish,
      publicAccess: Boolean(project.publicAccess),
      customDomain: project.customDomain ?? null,
      searchIndexing: Boolean(project.searchIndexing),
      analyticsId: project.analyticsId ?? null,
      announcementBanner: project.announcementBanner ?? null,
      unpublishedAt: project.unpublishedAt ?? null,
      publicUrl: release && project.address && publicAllowed ? link(sitesAddresses.publicPath(project.address)) : null,
      published: release ? releaseOf(release) : null, updatedAt: canPreview ? project.updatedAt : release!.publishedAt,
      updatedBy: canPreview ? project.updatedBy : release!.publishedBy, access: rights,
      ...(entry.driveId ? { driveId: entry.driveId } : {}), ...(shown.settings.languages ? { languages: shown.settings.languages } : {}),
      ...(rights.canEdit || rights.canPublish ? { preview: link(sitesAddresses.preview(id, project.version)) } : {}),
      publishedUrl: release && project.address ? link(sitesAddresses.published(project.address)) : null,
    };
  }

  async function proposeCells(context: ExecutionContext, site: string, version: number, prepared: Awaited<ReturnType<Drafts["prepare"]>>, bindings: DataBinding[] = []) {
    const cells = new Map<string, ReturnType<typeof declaredCells>[number]>();
    for (const { file, bytes } of prepared) {
      if (!bytes || !isPage(file.path)) continue;
      for (const cell of declaredCells(bytes.toString("utf8"))) {
        const key = JSON.stringify([cell.source, cell.sheet, cell.cell]);
        if (!cells.has(key) || cell.direction === "readwrite") cells.set(key, cell);
      }
    }
    if (!cells.size) return {};
    for (const binding of bindings) {
      if ("cell" in binding.target) cells.delete(JSON.stringify([binding.source.id, binding.sheet.id, binding.target.cell]));
    }
    if (!cells.size) return { cellProposals: { pending: 0, skipped: 0 } };
    const existing = await repository.proposals(context.workspace, site).catch(() => undefined);
    if (!existing) return { cellProposals: { pending: 0, skipped: cells.size } };
    const { idempotencyKey: _outer, ...caller } = context;
    let remaining = Math.max(0, 50 - bindings.length - existing.filter(p => p.kind === "binding" && p.state === "open").length);
    let pending = 0, skipped = 0;
    for (const [key, cell] of cells) {
      const prior = existing.find(p => p.kind === "binding" && p.content.source === cell.source && p.content.sheet === cell.sheet
        && (p.content.target as { cell?: string } | undefined)?.cell === cell.cell && (p.content.direction ?? "read") === cell.direction);
      if (prior) { if (prior.state === "open") pending++; continue; }
      if (!remaining || !options.registry) { skipped++; continue; }
      const suffix = createHash("sha256").update(key).digest("hex").slice(0, 12);
      const content = { name: `cell-${cell.cell.toLowerCase()}-${suffix}`, source: cell.source, sheet: cell.sheet, target: { cell: cell.cell }, direction: cell.direction };
      try {
        // A declaration requests a normal proposal under the author's own tool grants. It confers no workbook access.
        const result = await options.registry.execute("sites.proposal.create", { site, kind: "binding", content },
          { ...caller, idempotencyKey: `cells:${site}:${version}:${suffix}:${cell.direction}` }) as { state?: string };
        if (result?.state === "open") { pending++; remaining--; } else skipped++;
      } catch {
        // The draft is already committed. Surface each failed proposal without asking the caller to repeat the save.
        skipped++;
      }
    }
    return { cellProposals: { pending, skipped } };
  }

  async function write(context: ExecutionContext, id: string, baseVersion: number, change: DraftChange, upload?: string) {
    await access.edit(context, id);
    const limits = await options.limits(context);
    if (upload && (change.files || change.put || change.remove)) throw new WorkspaceError("invalid_input", "Send an uploaded draft or inline files.");
    const incoming = upload ? { ...change, files: await options.assets.bundle(context, upload, limits.uploadBytes ?? limits.bytes) } : change;
    const prepared = await drafts.prepare(context, incoming);
    const made = await drafts.change(context, id, baseVersion, incoming, limits, { upload, prepared });
    return { site: id, version: made.version, files: made.files.length, preview: link(sitesAddresses.preview(id, made.version)), ...await proposeCells(context, id, made.version, prepared, made.settings.bindings) };
  }

  async function pageHtml(context: ExecutionContext, site: string, path: string, number: number) {
    const version = await drafts.version(context.workspace, site, number);
    const file = version?.files.find(file => file.path === path && isPage(path) && !file.driveFile);
    const found = file && version && await drafts.read(context.workspace, version.files, path);
    if (!found) throw new WorkspaceError("not_found", "This draft version has no such HTML page.");
    return found.bytes.toString("utf8");
  }

  const proposalOf = (stored: StoredProposal): SiteProposal => ({
    id: stored.id, site: stored.site, kind: stored.kind as ProposalKind, content: stored.content, ...(stored.note ? { note: stored.note } : {}),
    proposedBy: stored.proposedBy, ...(stored.via ? { via: stored.via } : {}), state: stored.state, createdAt: stored.createdAt,
    ...(stored.decidedAt !== null ? { decidedAt: stored.decidedAt } : {}), ...(stored.decidedBy ? { decidedBy: stored.decidedBy } : {}),
  });

  function validateProposal(kind: ProposalKind, content: Record<string, unknown>) {
    if (kind === "navigation") {
      checkedNavigation(content.items);
      return;
    }
    if (kind === "branding") {
      const unknown = Object.keys(content).filter((key) => key !== "theme" && key !== "logo");
      if (unknown.length || !Object.keys(content).length) throw new WorkspaceError("invalid_input", "A branding proposal names a theme, a logo or both.");
      return;
    }
    // What it points at is checked when a person accepts it, with that person's access to the spreadsheet (SITE-13).
    if (typeof content.name !== "string" || typeof content.source !== "string" || typeof content.target !== "object" || content.target === null || "data" in content || "records" in content) {
      throw new WorkspaceError("invalid_input", "A proposed binding gives what sites.binding.create takes: a name, the spreadsheet's id in source and a target, with its fields and operations. It carries no data.");
    }
    checkedBindingTarget(content.target);
  }

  async function decideProposal(store: SitesRepository, context: ExecutionContext, proposal: StoredProposal, state: "accepted" | "rejected") {
    const latest = await store.proposal(context.workspace, proposal.id);
    if (!latest || latest.state !== "open") throw new WorkspaceError("conflict", "That proposal has already been decided.");
    const decision = { ...latest, state, decidedAt: now(), decidedBy: personOf(context) };
    await store.putProposal(decision);
    await announce(context, "sites.proposal.decided", { site: latest.site, proposal: latest.id, state }, latest.site);
    return decision;
  }

  const subjectOf = (value: { kind: string; id?: string }): Subject => {
    if (value.kind === "members") return { kind: "members" };
    if (!value.id) throw new WorkspaceError("invalid_input", "A user or a group is named by its id.");
    return { kind: value.kind as "user" | "group", id: value.id };
  };
  const accessList = async (context: ExecutionContext, id: string, load: () => Promise<{ owner: string; grants: { subject: Subject; role: Role }[] }>) => {
    await access.view(context, id);
    const { owner, grants } = await load();
    return { owner, grants: grants.map(({ subject, role }) => ({ subject, role })) };
  };
  const shareLeftOut = {
    mcp: "Not offered to agents: an assistant led astray by what a page says must not share a Site. Agents read who sees it with sites.access.get.",
    automation: "Not a step of flows: a flow set off by what a page says must not share a Site. Who sees and publishes a Site is changed by people.",
  };

  return [
    capability<{ name: string; template?: TemplateId; folder?: string; files?: SiteFileInput[] }>({
      ...command, id: "sites.project.create", idempotent: false,
      acts: [{ act: "create", resource: "sites.site", undo: "drive.file.trash" }],
      description: "Create a Site draft from a template or authored files. For a calculator or an editable value backed by an existing spreadsheet cell, first get the worksheet id with office.range.list. Supply index.html in files with data-univer-cell-model on the input and data-univer-cell-text on each computed output (unitId:sheetId:B2). Saving these declarations creates missing binding proposals for human review under your current grants. Check the returned pending and skipped counts. Lists display records. Forms append new rows. Creating the draft does not publish it.",
      input: {
        type: "object", required: ["name"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 200, description: "The Site's name." },
          template: { enum: [...templateIds], description: "What it starts from when no files are given. Left out, blank." },
          folder: { type: "string", description: "The Drive folder to make it in. Left out, the top of the caller's files." },
          files: { type: "array", items: fileInput, description: "The first draft's authored files. To fulfill a page request, provide index.html with its requested heading and content here, or write it with sites.draft.update. For existing-cell inputs, use <input type=\"number\" data-univer-cell-model=\"unitId:sheetId:B2\">, plus <output data-univer-cell-text=\"unitId:sheetId:C2\"></output> for the calculated result. For a live spreadsheet list, include <div data-workspace-list=\"inventory\"></div> and propose a binding with that name." },
        },
      },
      output: projectSchema,
    }, async ({ name, template, folder, files }, context) => {
      const title = name.trim();
      if (!title) throw new WorkspaceError("invalid_input", "A Site needs a name.");
      const id = randomUUID();
      const start = files ? { files, navigation: undefined } : templateFiles(template ?? "blank", title);
      const limits = await options.limits(context);
      const first = { files: start.files, ...(start.navigation?.length ? { settings: { navigation: start.navigation } } : {}) };
      const prepared = await drafts.prepare(context, first);
      await documents.create(callerOf(context), { id, kind: SITE_KIND, name: title, parentId: folder ?? null }, undefined, async () => {
        await drafts.project(context, id);
        await announce(context, "sites.project.created", { site: id, template: files ? "files" : template ?? "blank" }, id);
        await drafts.change(context, id, 0, first, limits, { prepared, deferDisclosure: true });
      });
      // Drive creates the Site in its own transaction. Record attribution after its resource is committed.
      await drafts.recordAiDisclosure(context, id, prepared.map(item => item.file), prepared);
      const proposals = await proposeCells(context, id, 1, prepared);
      return { ...await view(context, id), ...proposals };
    }),
    capability<Record<string, never>>({
      ...query, id: "sites.project.list",
      acts: [{ act: "read", resource: "sites.site" }],
      description: "Lists the Sites the caller can open: those whose draft they edit and those whose published site they see, each with its name, published address, draft version, latest release and what the caller may do with it.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "array", items: { type: "object", required: ["id", "name", "address", "version", "access"], properties: { id: { type: "string" }, name: { type: "string" }, address: { type: ["string", "null"] }, version: { type: "integer" }, updatedAt: { type: "number" }, published: { anyOf: [releaseSchema, { type: "null" }] }, access: accessFlags } } },
    }, async (_input, context) => {
      const listed = [];
      for (const project of await repository.projects(context.workspace)) {
        const entry = await access.entryOf(context.workspace, project.id);
        const rights = entry && await access.of(context, project.id);
        if (!entry || !rights) continue;
        const release = project.release ? await repository.release(context.workspace, project.release) : undefined;
        const canPreview = rights.canEdit || rights.canPublish;
        if (!canPreview && !release) continue;
        listed.push({ id: project.id, name: entry.name, address: project.address, version: canPreview ? project.version : release!.version, updatedAt: canPreview ? project.updatedAt : release!.publishedAt, published: release ? releaseOf(release) : null, access: rights });
      }
      return listed;
    }),
    capability<{ site: string }>({
      ...query, id: "sites.project.get",
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      description: "Reads a Site: its name, published address, the draft's version and files (path, size, type, hash), its theme, navigation and logo, its latest release, and what the caller may do. Someone who only sees the published site gets what was published. The version is what sites.draft.update takes as baseVersion.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site } },
      output: projectSchema,
    }, ({ site: id }, context) => view(context, id)),
    capability<{ site: string; path: string; version?: number }>({
      ...query, id: "sites.file.read",
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      description: "Reads one file of a Site's draft, as it is now or at a version: its text, its non-media bytes in base64, or an authorized Drive media reference. For the Site's editors and publishers. sites.project.get lists the paths.",
      input: {
        type: "object", required: ["site", "path"], additionalProperties: false,
        properties: { site, path: { type: "string" }, version: { type: "integer", minimum: 1, description: "A version of the draft. Left out, the latest." } },
      },
      output: { type: "object", required: ["path", "type", "size", "version", "content", "encoding"], properties: { path: { type: "string" }, type: { type: "string" }, size: { type: "integer" }, version: { type: "integer" }, content: { type: "string" }, encoding: { enum: ["utf8", "base64", "drive"] } } },
    }, async ({ site: id, path, version: asked }, context) => {
      await access.preview(context, id);
      const project = await drafts.project(context, id);
      const number = asked ?? project.version;
      const version = await drafts.version(context.workspace, id, number);
      if (!version) throw new WorkspaceError("not_found", `The draft has no version ${number}.`);
      const media = version.files.find((file) => file.path === path && file.driveFile);
      if (media?.driveFile) {
        const source = await documents.bytes?.(callerOf(context), media.driveFile);
        if (!source) throw new WorkspaceError("not_found", "This Drive file is unavailable.");
        return { path, type: media.type, size: media.size, version: number, content: media.driveFile, encoding: "drive" };
      }
      const found = await drafts.read(context.workspace, version.files, path);
      if (!found) throw new WorkspaceError("not_found", `Version ${number} of the draft has no file ${path}.`);
      const text = /^(text\/|application\/(json|xml)|image\/svg)/.test(found.file.type);
      return { path, type: found.file.type, size: found.file.size, version: number, content: found.bytes.toString(text ? "utf8" : "base64"), encoding: text ? "utf8" : "base64" };
    }),
    capability<{ site: string; path: string; version: number; start?: number }>({
      ...query, id: "sites.part.read",
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      description: "List selectable HTML elements in one draft page, or read the authored HTML of one element by its start offset. Bound spreadsheet values are not part of this source.",
      input: { type: "object", required: ["site", "path", "version"], additionalProperties: false, properties: partPage },
      output: { type: "object", required: ["parts"], properties: { parts: { type: "array", items: partSchema } } },
    }, async ({ site, path, version, start }, context) => {
      await access.preview(context, site);
      const html = await pageHtml(context, site, path, version);
      if (start === undefined) return { parts: pageParts(html) };
      const part = selectedPart(html, start);
      return { parts: [{ ...part, html: html.slice(part.start, part.end) }] };
    }),
    capability<{ site: string; path: string; baseVersion: number; start: number; html: string }>({
      ...command, id: "sites.part.replace", idempotent: false,
      acts: [{ act: "write_draft", resource: "sites.site", target: "site" }],
      description: "Replace just the selected authored element in a Site draft. Supply its complete replacement HTML and the same start and version you read. A newer draft returns a conflict.",
      input: { type: "object", required: ["site", "path", "baseVersion", "start", "html"], additionalProperties: false,
        properties: { site, path: partPage.path, baseVersion: partPage.version, start: offset, html: { type: "string" } } },
      output: draftResult,
    }, async ({ site, path, baseVersion, start, html }, context) => {
      await access.edit(context, site);
      const source = await pageHtml(context, site, path, baseVersion);
      const part = selectedPart(source, start);
      return write(context, site, baseVersion, { put: [{ path, content: source.slice(0, start) + html + source.slice(part.end) }] });
    }),
    capability<{ site: string; baseVersion: number; upload?: string; files?: SiteFileInput[]; put?: SiteFileInput[]; remove?: string[]; settings?: DraftChange["settings"] }>({
      ...command, id: "sites.draft.update", idempotent: false,
      acts: [{ act: "write_draft", resource: "sites.site", target: "site" }],
      description: "Changes a Site's draft, based on the version the change was made from (sites.project.get gives it): either files, the whole new set, or put and remove, the files that change; and settings, its theme, navigation, logo and languages. Answers with the new draft version and the address of its preview. A draft that changed since baseVersion is refused as a conflict that names its current version. Nothing is published.",
      input: {
        type: "object", required: ["site", "baseVersion"], additionalProperties: false,
        properties: {
          site, baseVersion: { type: "integer", minimum: 0, description: "The draft version the change was made from." },
          upload: { type: "string", minLength: 1, description: "Drive ID of an uploaded UTF-8 newline-delimited JSON file containing one file descriptor per line. Replaces the draft files." },
          files: { type: "array", items: fileInput, description: "Every file of the new draft: what is not here is removed." },
          put: { type: "array", items: fileInput, description: "Files to add or replace." },
          remove: { type: "array", items: { type: "string" }, description: "Paths of files to remove." },
          settings: settingsInput,
        },
      },
      output: draftResult,
    }, ({ site: id, baseVersion, files, put, remove, settings, upload }, context) => write(context, id, baseVersion, { files, put, remove, settings }, upload)),
    capability<{ site: string; limit?: number }>({
      ...query, id: "sites.draft.versions",
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      description: "Lists the versions of a Site's draft, newest first: each with who made it, through which app, when, and how many files and bytes it holds. For the Site's editors and publishers, to preview or publish one of them.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site, limit: { type: "integer", minimum: 1, maximum: 200, description: "At most this many. Left out, 50." } } },
      output: { type: "array", items: versionSchema },
    }, async ({ site: id, limit }, context) => {
      await access.preview(context, id);
      return (await repository.versions(context.workspace, id, limit ?? 50)).map(versionSummary);
    }),
    capability<{
      site: string;
      address?: string;
      editorsPublish?: boolean;
      publicAccess?: boolean;
      customDomain?: string | null;
      searchIndexing?: boolean;
      analyticsId?: string | null;
      announcementBanner?: SiteAnnouncementBanner | null;
    }>({
      ...command, id: "sites.project.update", idempotent: true,
      acts: [{ act: "manage_access", resource: "sites.site", target: "site", reaches: ["people"] }],
      description: "Changes a Site's own settings: published address (publishers), editorsPublish, anonymous publicAccess (when organization sites.publicPublishing is enabled), customDomain, searchIndexing, analyticsId and announcementBanner (owners/managers). Answers with the Site.",
      input: {
        type: "object", required: ["site"], additionalProperties: false,
        properties: {
          site,
          address: { type: "string", description: "The name of the published address, /s/<address>: lower-case letters, digits and hyphens." },
          editorsPublish: { type: "boolean", description: "Whether the draft's editors may publish and restore." },
          publicAccess: { type: "boolean", description: "Whether anyone with the link can view the published release without signing in. Requires organization setting sites.publicPublishing." },
          customDomain: { type: ["string", "null"], description: "Optional custom hostname mapped to this Site, such as docs.example.com, or null to clear." },
          searchIndexing: { type: "boolean", description: "Whether public search engines are allowed to index this public Site (false emits noindex)." },
          analyticsId: { type: ["string", "null"], description: "Optional external analytics measurement id, or null to clear." },
          announcementBanner: { anyOf: [bannerSchema, { type: "null" }], description: "Optional announcement banner shown above the published Site, or null to clear." },
        },
      },
      output: projectSchema,
    }, async ({ site: id, address, editorsPublish, publicAccess, customDomain, searchIndexing, analyticsId, announcementBanner }, context) => {
      const managerField = editorsPublish !== undefined || publicAccess !== undefined || customDomain !== undefined
        || searchIndexing !== undefined || analyticsId !== undefined || announcementBanner !== undefined;
      if (managerField) await access.manage(context, id);
      if (address !== undefined) await access.publish(context, id);
      if (!managerField && address === undefined) {
        throw new WorkspaceError("invalid_input", "Name what to change: address, editorsPublish, publicAccess, customDomain, searchIndexing, analyticsId or announcementBanner.");
      }
      if (publicAccess === true) {
        const allowed = await options.publicPublishingAllowed?.(context.workspace) ?? false;
        if (!allowed) {
          throw new WorkspaceError("forbidden", "Your organization does not allow public anonymous Sites. Ask an administrator to enable sites.publicPublishing in Admin › Apps › Sites.");
        }
      }
      await drafts.settle(context, id, {
        ...(address !== undefined ? { address } : {}),
        ...(editorsPublish !== undefined ? { editorsPublish } : {}),
        ...(publicAccess !== undefined ? { publicAccess } : {}),
        ...(customDomain !== undefined ? { customDomain } : {}),
        ...(searchIndexing !== undefined ? { searchIndexing } : {}),
        ...(analyticsId !== undefined ? { analyticsId } : {}),
        ...(announcementBanner !== undefined ? { announcementBanner } : {}),
      });
      return view(context, id);
    }),
    capability<{ site: string; version?: number; publication?: boolean }>({
      ...query, id: "sites.preview.create",
      acts: [{ act: "preview", resource: "sites.site", target: "site" }],
      description: "Gives the address of a preview of a Site's draft, at its latest version or the one named. The preview opens only for people who edit the draft or publish the Site, after they sign in; someone who only sees the published site is refused.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site, version: { type: "integer", minimum: 1, description: "A version of the draft. Left out, the latest." }, publication: { type: "boolean", description: "Also show the current media revisions and audience to a Site publisher, and issue a token to publish exactly that review." } } },
      output: {
        type: "object", required: ["site", "version", "url"],
        properties: { site: { type: "string" }, version: { type: "integer" }, url: { type: "string" }, publication: publicationSchema, repair: { type: "array", items: bindingStateSchema, description: "The bindings to sheets that cannot be resolved and need repair before visitors can use them. Absent when there are none." } },
      },
    }, async ({ site: id, version: asked, publication }, context) => {
      await access.preview(context, id);
      const project = await drafts.project(context, id);
      const number = asked ?? project.version;
      const selected = number >= 1 && await drafts.version(context.workspace, id, number);
      if (!selected) throw new WorkspaceError("not_found", `The draft has no version ${number}.`);
      const repair = await toRepair(context, id, number);
      let review: SitePublicationReview | undefined;
      if (publication) {
        await access.publish(context, id);
        review = await reviewVersion(context, selected);
      }
      return { site: id, version: number, url: link(sitesAddresses.preview(id, number)), ...(repair.length ? { repair } : {}), ...(review ? { publication: review } : {}) };
    }),
    capability<{ site: string; version?: number; address?: string; confirmRepair?: boolean; review?: string }>({
      ...command, id: "sites.release.publish", idempotent: false,
      acts: [{ act: "publish", resource: "sites.site", target: "site", reaches: ["people"] }],
      description: "Publishes a version of a Site's draft, the latest unless one is named, as its next release, served at its published address to the people who may see the published site. Needs the Site's publishing permission; from a program, also the organization's permission for programs to publish. A version with a binding to a sheet that needs repair is refused with the bindings named, until confirmRepair is true; visitors then see those parts as unavailable. Answers with the release and the address.",
      input: {
        type: "object", required: ["site"], additionalProperties: false,
        properties: {
          site, version: { type: "integer", minimum: 1, description: "The draft version to publish. Left out, the latest." },
          address: { type: "string", description: "The name of the published address. Left out, the one it has, or one made from its name." },
          confirmRepair: { type: "boolean", description: "Publish although a binding needs repair: visitors see that part of the page as unavailable until it is bound again." },
          review: { ...reviewHash, description: "The token from sites.preview.create with publication enabled. Refuses if the selected version, current media or audience changed." },
        },
      },
      output: { type: "object", required: ["release", "address", "url"], properties: { release: releaseSchema, address: { type: "string" }, url: { type: "string" }, repair: repairList } },
    }, async ({ site: id, version: asked, address, confirmRepair, review }, context) => {
      await publishing(context, id);
      const entry = (await access.entryOf(context.workspace, id))!;
      const project = await drafts.project(context, id);
      const number = asked ?? project.version;
      // A release with a binding that cannot be resolved says so before it goes ahead (SITE-14).
      const repair = number >= 1 && number <= project.version ? await toRepair(context, id, number) : [];
      if (repair.length && !confirmRepair) {
        throw new WorkspaceError("precondition_failed", `${repair.length === 1 ? "A binding needs" : `${repair.length} bindings need`} repair: ${repair.map((binding) => `${binding.name} (${binding.message})`).join("; ")} Visitors would see ${repair.length === 1 ? "that part" : "those parts"} of the page as unavailable.`, {
          detail: { repair: repair.map(({ binding, name, problem }) => ({ binding, name, problem: problem ?? null })) }, retryable: false,
          hint: "Repair the bindings with `sites.binding.update`, or publish as it is by sending confirmRepair: true.", hintCapabilities: ["sites.binding.update"],
        });
      }
      const confirmed = confirmedActOf(context);
      const newerDraft = new WorkspaceError("conflict", "A newer draft is available. Review it before publishing.", { retryable: true });
      const check = review || confirmed ? async (media: SiteFile[], chosen: string, latest: number) => {
        const current = await publicationReview(context, id, number, media);
        if (review && current.token !== review) throw new WorkspaceError("conflict", "The media or audience changed. Review this release again.");
        if (confirmed) {
          if (asked === undefined && number !== latest) throw newerDraft;
          holdToConfirmed(context, publicationAct(current, number, chosen));
        }
      } : undefined;
      const { release, address: name } = await drafts.publish(context, id, entry.name, { version: number }, address, check).catch(async (error: unknown) => {
        // Rebuild the newer draft's review after rolling back; its Drive files can need fresh bytes.
        if (error === newerDraft) holdToConfirmed(context, await confirmPublication({ site: id, address, review }, context));
        throw error;
      });
      await options.released?.(context, id, "publish");
      return { release: releaseOf(release), address: name, url: link(sitesAddresses.published(name)), ...(repair.length ? { repair } : {}) };
    }, confirmPublication),
    capability<{ site: string; release: string }>({
      ...command, id: "sites.release.restore", idempotent: false,
      acts: [{ act: "publish", resource: "sites.site", target: "site", reaches: ["people"] }],
      description: "Publishes an earlier release of a Site again, as its next release, at the same address, with the pages and the bindings it had. Its bound data is not rolled back and access taken away is not given back. Needs the Site's publishing permission, and from a program the organization's permission for programs to publish. Answers with the release, and with the bindings that need repair now, if any. sites.release.list gives the releases.",
      input: { type: "object", required: ["site", "release"], additionalProperties: false, properties: { site, release: { type: "string", description: "The id of the release to publish again." } } },
      output: { type: "object", required: ["release", "address", "url"], properties: { release: releaseSchema, address: { type: "string" }, url: { type: "string" }, repair: repairList } },
    }, async ({ site: id, release: earlier }, context) => {
      await publishing(context, id);
      const entry = (await access.entryOf(context.workspace, id))!;
      const { release, address: name } = await drafts.publish(context, id, entry.name, { restore: earlier });
      await options.released?.(context, id, "restore");
      // Restoring is the way back from a release that went wrong, so it is not held up; it says what needs repair.
      const repair = await toRepair(context, id, release.version).catch(() => []);
      return { release: releaseOf(release), address: name, url: link(sitesAddresses.published(name)), ...(repair.length ? { repair } : {}) };
    }),
    capability<{ site: string }>({
      ...command, id: "sites.release.unpublish", idempotent: false,
      acts: [{ act: "unpublish", resource: "sites.site", target: "site", reaches: ["people"] }],
      description: "Takes a published Site offline immediately without deleting its draft versions or release history. Visitors and anonymous links stop serving pages until published again. Needs publishing permission.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site } },
      output: {
        type: "object", required: ["site", "previousRelease", "unpublishedAt"],
        properties: { site: { type: "string" }, previousRelease: { type: "string" }, unpublishedAt: { type: "number" } },
      },
    }, async ({ site: id }, context) => {
      await publishing(context, id);
      return drafts.unpublish(context, id);
    }),
    capability<{ site: string; days?: number }>({
      ...query, id: "sites.analytics.get",
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      description: "Returns built-in privacy-safe page view analytics for a Site over the requested number of days (default 30, up to 365): total views, daily view totals, top pages and any configured analytics measurement id. For the Site's editors and publishers.",
      input: {
        type: "object", required: ["site"], additionalProperties: false,
        properties: {
          site,
          days: { type: "integer", minimum: 1, maximum: 365, description: "Lookback window in UTC days. Defaults to 30." },
        },
      },
      output: {
        type: "object", required: ["site", "daysWindow", "totalViews", "analyticsId", "days", "topPages"],
        properties: {
          site: { type: "string" },
          daysWindow: { type: "integer" },
          totalViews: { type: "integer" },
          analyticsId: { type: ["string", "null"] },
          days: { type: "array", items: { type: "object", required: ["day", "views"], properties: { day: { type: "string" }, views: { type: "integer" } } } },
          topPages: { type: "array", items: { type: "object", required: ["path", "views"], properties: { path: { type: "string" }, views: { type: "integer" } } } },
        },
      },
    }, async ({ site: id, days }, context): Promise<SiteAnalyticsReport> => {
      await access.preview(context, id);
      const project = await drafts.project(context, id);
      const daysWindow = Math.min(365, Math.max(1, days ?? 30));
      const since = new Date(now() - (daysWindow - 1) * 86_400_000).toISOString().slice(0, 10);
      const rows = await repository.pageViews(context.workspace, id, since);
      const byDay = new Map<string, number>();
      const byPath = new Map<string, number>();
      let totalViews = 0;
      for (const row of rows) {
        totalViews += row.views;
        byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.views);
        byPath.set(row.path, (byPath.get(row.path) ?? 0) + row.views);
      }
      return {
        site: id,
        daysWindow,
        totalViews,
        analyticsId: project.analyticsId ?? null,
        days: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, views]) => ({ day, views })),
        topPages: [...byPath.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([path, views]) => ({ path, views })),
      };
    }),
    capability<{ site: string }>({
      ...query, id: "sites.release.list",
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      description: "Lists a Site's releases, newest first: which draft version each publishes, who published it, when, through which app, and which earlier release a restore published again. For the Site's editors and publishers.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site } },
      output: { type: "array", items: releaseSchema },
    }, async ({ site: id }, context) => {
      await access.preview(context, id);
      return (await repository.releases(context.workspace, id)).map(releaseOf);
    }),
    capability<{ site: string; kind: ProposalKind; content: Record<string, unknown>; note?: string }>({
      ...command, id: "sites.proposal.create", idempotent: false,
      acts: [{ act: "create", resource: "sites.proposal", reaches: ["people"] }],
      description: "Suggests a change of a Site for someone to accept: branding (theme, logo), navigation (items) or a binding to a spreadsheet. For a live list, first save the requested page HTML with a data-workspace-list element named for the binding. For individual cells, put data-univer-cell-text (display) or data-univer-cell-model (input) on the page with encoded unitId:sheetId:A1, then propose one binding per cell with source, sheet (stable worksheet id), target: {cell: 'B2'} and direction read or readwrite. The proposal does not edit HTML. Omit fields to show the range's existing columns. It is kept with the draft and changes nothing until a person who may make the change accepts it; a binding carries no data. For the draft's editors.",
      input: {
        type: "object", required: ["site", "kind", "content"], additionalProperties: false,
        properties: {
          site, kind: { enum: [...proposalKinds] },
          content: {
            type: "object", description: 'Supply the object directly. Updating an existing input cell: {"name":"quantity","source":"<file ID>","sheet":"<worksheet ID>","target":{"cell":"B2"},"direction":"readwrite"}. Propose each formula output separately with direction "read". For a named list showing rows: {"name":"inventory","source":"<spreadsheet file ID>","target":{"range":"A1:B3"}}.',
            anyOf: [
              { title: "binding", ...newBindingInput },
              { title: "navigation", type: "object", required: ["items"], additionalProperties: false, properties: { items: navigationSchema } },
              { title: "branding", type: "object", minProperties: 1, additionalProperties: false, properties: brandingProperties },
            ],
          },
          note: { type: "string", maxLength: 2000, description: "Why, for the person who decides." },
        },
      },
      output: proposalSchema,
    }, async ({ site: id, kind, content, note }, context) => {
      await access.edit(context, id);
      validateProposal(kind, content);
      const stored: StoredProposal = {
        workspace: context.workspace, id: randomUUID(), site: id, kind, content, note: note?.trim() || null, proposedBy: personOf(context), via: viaOf(context),
        state: "open", createdAt: now(), decidedAt: null, decidedBy: null,
      };
      const proposal = await repository.atomically(async (store) => {
        const address = (content.target as { cell?: string } | undefined)?.cell;
        if (kind === "binding" && address) {
          const previous = (await store.proposals(context.workspace, id)).find(p => p.kind === kind && p.state === "open"
            && p.content.source === content.source && p.content.sheet === content.sheet && (p.content.direction ?? "read") === (content.direction ?? "read")
            && (p.content.target as { cell?: string } | undefined)?.cell === address);
          if (previous) return previous;
        }
        await store.putProposal(stored);
        await announce(context, "sites.proposal.created", { site: id, proposal: stored.id, kind }, id);
        return stored;
      });
      return proposalOf(proposal);
    }),
    capability<{ site: string; state?: "open" | "accepted" | "rejected" }>({
      ...query, id: "sites.proposal.list",
      acts: [{ act: "read", resource: "sites.proposal" }],
      description: "Lists what has been proposed for a Site, newest first, with who proposed it, through which app, and whether it is open, accepted or rejected. For the draft's editors and the Site's publishers.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site, state: { enum: ["open", "accepted", "rejected"] } } },
      output: { type: "array", items: proposalSchema },
    }, async ({ site: id, state }, context) => {
      await access.preview(context, id);
      return (await repository.proposals(context.workspace, id)).filter((entry) => !state || entry.state === state).map(proposalOf);
    }),
    capability<{ proposal: string }>({
      ...command, id: "sites.proposal.accept", idempotent: false,
      acts: [{ act: "approve", resource: "sites.proposal", target: "proposal" }],
      description: "Accepts a proposal: its change is made as the person accepting, checked as if they made it. Branding and navigation become the draft's next version; a binding is made only when the person may read its sheet, and edit it for a binding that writes. Answers with the proposal and the draft version it made.",
      input: { type: "object", required: ["proposal"], additionalProperties: false, properties: { proposal: { type: "string", description: "The proposal's id, as sites.proposal.list gives it." } } },
      output: proposalSchema,
    }, async ({ proposal: id }, context) => {
      const found = await repository.proposal(context.workspace, id);
      if (!found) throw new WorkspaceError("not_found", "There is no such proposal.");
      await access.edit(context, found.site);
      if (found.state !== "open") throw new WorkspaceError("conflict", `That proposal was ${found.state} already.`);
      if (fromProgram(context)) throw new WorkspaceError("forbidden", "A person decides a proposal in the workspace.");
      const project = await drafts.project(context, found.site);
      if (found.kind === "binding") {
        // The binding is made as the person accepting it, with their access to the spreadsheet and not the proposer's.
        let decided: StoredProposal;
        const made = await bindings.create(context, found.site, project.version, found.content as BindingInput, async (store) => {
          decided = await decideProposal(store, context, found, "accepted");
        });
        return { ...proposalOf(decided!), version: made.version };
      }
      const settings = found.kind === "navigation" ? { navigation: found.content.items as never }
        : { ...("theme" in found.content ? { theme: found.content.theme as never } : {}), ...("logo" in found.content ? { logo: found.content.logo as never } : {}) };
      let decided: StoredProposal;
      const version = await drafts.change(context, found.site, project.version, { settings }, await options.limits(context), { decide: async (store) => {
        decided = await decideProposal(store, context, found, "accepted");
      } });
      return { ...proposalOf(decided!), version: version.version };
    }),
    capability<{ proposal: string }>({
      ...command, id: "sites.proposal.reject", idempotent: true,
      acts: [{ act: "decline", resource: "sites.proposal", target: "proposal" }],
      description: "Rejects a proposal: it stays in the list as rejected and changes nothing. For the draft's editors. sites.proposal.list gives the proposals.",
      input: { type: "object", required: ["proposal"], additionalProperties: false, properties: { proposal: { type: "string", description: "The proposal's id." } } },
      output: proposalSchema,
    }, async ({ proposal: id }, context) => {
      const found = await repository.proposal(context.workspace, id);
      if (!found) throw new WorkspaceError("not_found", "There is no such proposal.");
      await access.edit(context, found.site);
      if (found.state === "rejected") return proposalOf(found);
      if (found.state !== "open") throw new WorkspaceError("conflict", `That proposal was ${found.state} already.`);
      if (fromProgram(context)) throw new WorkspaceError("forbidden", "A person decides a proposal in the workspace.");
      const decided = await repository.atomically((store) => decideProposal(store, context, found, "rejected"));
      return proposalOf(decided);
    }),
    capability<{ site: string }>({
      ...query, id: "sites.access.get", channels: ["http", "mcp", "cli"],
      acts: [{ act: "read", resource: "sites.site", target: "site" }],
      leftOut: { automation: "Not a step of flows: who sees a Site is read to decide what to share, and flows do not share (sites.access.grant says why)." },
      description: "Who sees a Site's published site and who publishes it: each grant on it with its role (viewer sees, editor publishes and restores, manager decides both). The draft's editors are the Site's Drive file's, which drive.access.get lists.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site } },
      output: accessListSchema,
    }, ({ site: id }, context) => accessList(context, id, () => authorization.access(context, siteRef(context.workspace, id)))),
    capability<{ site: string; subject: { kind: string; id?: string }; role: Role }>({
      ...command, id: "sites.access.grant", idempotent: true, channels: ["http", "cli"], leftOut: shareLeftOut,
      acts: [{ act: "share", resource: "sites.site", target: "site", reaches: ["people"] }],
      description: "Lets a person, a group or everyone in the organization see a Site's published site (viewer) or also publish it (editor), or changes what they have. Needs the Site's sharing permission; nobody gives more than they have. The draft's editors are shared in Drive.",
      input: { type: "object", required: ["site", "subject", "role"], additionalProperties: false, properties: { site, subject: subjectSchema, role: { enum: ["viewer", "editor", "manager"] } } },
      output: accessListSchema,
    }, ({ site: id, subject, role }, context) => accessList(context, id, () => authorization.grant(context, siteRef(context.workspace, id), subjectOf(subject), role))),
    capability<{ site: string; subject: { kind: string; id?: string } }>({
      ...command, id: "sites.access.revoke", idempotent: true, channels: ["http", "cli"], leftOut: shareLeftOut,
      acts: [{ act: "revoke", resource: "sites.site", target: "site" }],
      description: "Takes away what a person, a group or everyone in the organization was given on a Site's published site. Their open pages stop at the next request. Needs the Site's managing permission, except for one's own.",
      input: { type: "object", required: ["site", "subject"], additionalProperties: false, properties: { site, subject: subjectSchema } },
      output: accessListSchema,
    }, async ({ site: id, subject }, context) => {
      const list = await authorization.revoke(context, siteRef(context.workspace, id), subjectOf(subject));
      return list.owner ? accessList(context, id, () => Promise.resolve(list)) : { owner: "", grants: [] };
    }),
  ];
}

export const siteEvents = [
  { type: "sites.project.created", description: "A Site was made, from a template or from files.", template: { type: "string", description: "The template, or files." } },
  { type: "sites.project.updated", description: "A Site's draft changed, or its settings: `fields` names what, `version` is the draft's version.", version: { type: "integer" }, fields: { type: "array", items: { type: "string" } } },
  { type: "sites.release.published", description: "A version of a Site's draft was published as its next release.", release: { type: "string" }, number: { type: "integer" }, version: { type: "integer" } },
  { type: "sites.release.restored", description: "An earlier release of a Site was published again as its next release.", release: { type: "string" }, number: { type: "integer" }, version: { type: "integer" }, restoredFrom: { type: "string" } },
  { type: "sites.release.unpublished", description: "A publisher took a published Site offline without deleting its draft or release history.", release: { type: "string" } },
  { type: "sites.proposal.created", description: "Someone proposed a change of a Site: branding, navigation or a binding.", proposal: { type: "string" }, kind: { type: "string" } },
  { type: "sites.proposal.decided", description: "A proposal for a Site was accepted or rejected.", proposal: { type: "string" }, state: { type: "string" } },
].map(({ type, description, ...properties }) => ({
  type, version: 1, description, resource: "sites.site",
  data: { type: "object" as const, required: ["site", ...Object.keys(properties).filter((key) => key !== "fields")], properties: { site: { type: "string" }, ...properties } },
}));
