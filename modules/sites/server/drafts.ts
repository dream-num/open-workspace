import { isStarterPhoto } from "./starter-art.ts";
import { mediaType, type SiteAssets } from "./assets.ts";
import type { RetainedFile } from "./repository.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  addressProblem, analyticsIdProblem, customDomainProblem, defaultTheme, HOME_PAGE, languageRoutings, MOST_SITE_LANGUAGES, sitePathProblem, siteFileType, siteThemes,
  type DataBinding, type SiteAnnouncementBanner, type SiteLanguages, type SiteFile, type SiteFileInput, type SiteNavigationItem, type SitePerson, type SiteRelease, type SiteTheme, type SiteVersion,
} from "@open-workspace/sites-contracts";
import type { Events } from "@open-workspace/server-core/events";
import { agentCall } from "@open-workspace/server-core/agents";
import { inspectAiProvenance, type AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import { canonicalize } from "@open-workspace/intl/negotiate";
import type { SiteSettings, SitesRepository, StoredProject, StoredRelease, StoredVersion } from "./repository.ts";

/*
 * A Site's draft and its releases (docs/design/sites.md, sections 1 and 2). The draft changes through one way, whoever
 * asks: a change names the version it is based on and makes the next one, or is refused with the version the draft is
 * at (SAT-14). Each version is a list of files whose bytes are kept once by their hash, with the theme, navigation and
 * logo the workspace draws it with; a release publishes one version as it is, and a restore publishes an earlier
 * release's version again as a new release. Nothing here decides who may: the capabilities ask first (access.ts).
 */

export const personOf = (context: ExecutionContext): SitePerson => ({ id: context.actor.id, name: context.actor.name });
/** The app that does the work for the person, when one does: what a version and a release record as `via`. */
export const viaOf = (context: ExecutionContext) => context.delegation?.name ?? null;

export const emptySettings: SiteSettings = { theme: null, navigation: [], logo: null };

/** A change of the draft. `files` replaces every file; `put` and `remove` change some; `settings` changes how it is drawn. */
export interface DraftChange {
  files?: SiteFileInput[];
  put?: SiteFileInput[];
  remove?: string[];
  settings?: SettingsChange;
  /**
   * The draft's bindings to sheets, all of them. Only the binding capabilities give this, after checking the person's
   * access to each workbook (bindings.ts): `settings` never carries bindings, whoever sends it.
   */
  bindings?: DataBinding[];
}

/** How a change names a Site's settings: `languages: null` takes the declaration away. */
export type SettingsChange = Partial<Omit<SiteSettings, "bindings" | "languages">> & { languages?: SiteLanguages | null };

export interface Limits { bytes: number; files: number; uploadBytes?: number }

function decoded(input: Extract<SiteFileInput, { content: string }>) {
  const problem = sitePathProblem(input.path);
  if (problem) throw new WorkspaceError("invalid_input", problem);
  if (input.encoding === "base64") {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.content.replace(/\s/g, ""))) throw new WorkspaceError("invalid_input", `${input.path} says base64 and is not.`);
    return Buffer.from(input.content, "base64");
  }
  return Buffer.from(input.content, "utf8");
}

const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function checkedTheme(theme: unknown): SiteTheme | null {
  if (theme === null) return null;
  const given = theme as Partial<SiteTheme>;
  const named = siteThemes.find((entry) => entry.name === given.name) ?? defaultTheme;
  const color = (value: unknown, fallback: string) => typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : fallback;
  return {
    name: named.name, primary: color(given.primary, named.primary), surface: color(given.surface, named.surface), text: color(given.text, named.text),
    font: typeof given.font === "string" && given.font.trim() && given.font.length <= 200 && !/[;{}<>]/.test(given.font) ? given.font.trim() : named.font,
  };
}

export function checkedNavigation(items: unknown): SiteNavigationItem[] {
  if (!Array.isArray(items) || items.length > 50) throw new WorkspaceError("invalid_input", "Navigation is a list of at most 50 items.");
  return items.map((item: { label?: unknown; target?: Record<string, unknown> }) => {
    const label = typeof item?.label === "string" ? item.label.trim() : "";
    if (!label || label.length > 80) throw new WorkspaceError("invalid_input", "Each navigation item has a label of 1 to 80 characters.");
    const target = item.target ?? {};
    if (typeof target.page === "string") {
      const problem = sitePathProblem(target.page);
      if (problem) throw new WorkspaceError("invalid_input", problem);
      return { label, target: { page: target.page } };
    }
    if (typeof target.url === "string") {
      if (!/^https?:\/\/[^\s]+$/i.test(target.url)) throw new WorkspaceError("invalid_input", `${target.url} is not an http or https address.`);
      return { label, target: { url: target.url } };
    }
    const resource = target.resource as { workspace?: unknown; type?: unknown; id?: unknown } | undefined;
    if (resource && typeof resource.type === "string" && typeof resource.id === "string") {
      return { label, target: { resource: { workspace: String(resource.workspace ?? ""), type: resource.type, id: resource.id } } };
    }
    throw new WorkspaceError("invalid_input", `"${label}" leads nowhere: give it a page, a resource or a url.`);
  });
}

/**
 * A Site's languages as given, checked (G8, GLB-053): well-formed tags, written the canonical way, the default among
 * them. A tag is also the folder its pages are under with `prefix`, which a canonical tag can always be.
 */
export function checkedLanguages(given: unknown): SiteLanguages {
  const value = given as Partial<SiteLanguages> | null;
  const wrong = (message: string) => new WorkspaceError("invalid_input", message, { detail: { fields: ["settings.languages"] } });
  if (!value || typeof value !== "object" || !Array.isArray(value.supported)) throw wrong("A Site's languages are a list of supported languages, a default among them and a routing.");
  if (!value.supported.length || value.supported.length > MOST_SITE_LANGUAGES) throw wrong(`A Site declares 1 to ${MOST_SITE_LANGUAGES} languages.`);
  const supported: string[] = [];
  for (const tag of value.supported) {
    const canonical = typeof tag === "string" ? canonicalize(tag) : undefined;
    if (!canonical) throw wrong(`"${String(tag)}" is not a language tag, such as en-US or zh-CN.`);
    if (supported.includes(canonical)) throw wrong(`${canonical} is listed twice.`);
    supported.push(canonical);
  }
  const fallback = typeof value.default === "string" ? canonicalize(value.default) : undefined;
  if (!fallback || !supported.includes(fallback)) throw wrong("The default language is one of the supported languages.");
  const routing = value.routing ?? "prefix";
  if (!languageRoutings.includes(routing)) throw wrong(`Routing is one of ${languageRoutings.join(", ")}.`);
  return { supported, default: fallback, routing };
}

function checkedSettings(base: SiteSettings, change: SettingsChange): SiteSettings {
  const next = { ...base };
  if ("languages" in change) {
    if (change.languages === null || change.languages === undefined) delete next.languages;
    else next.languages = checkedLanguages(change.languages);
  }
  if ("theme" in change) next.theme = checkedTheme(change.theme ?? null);
  if ("navigation" in change) next.navigation = checkedNavigation(change.navigation ?? []);
  if ("logo" in change) {
    const logo = change.logo ?? null;
    if (logo !== null && (typeof logo !== "string" || (sitePathProblem(logo) && !/^https:\/\/[^\s]+$/i.test(logo)))) {
      throw new WorkspaceError("invalid_input", "A logo is the path of one of the Site's files, or an https address.");
    }
    next.logo = logo;
  }
  return next;
}

export const versionSummary = (version: StoredVersion): SiteVersion => ({
  version: version.version, createdAt: version.createdAt, createdBy: version.createdBy, ...(version.via ? { via: version.via } : {}),
  files: version.files.length, size: version.files.reduce((sum, file) => sum + file.size, 0),
});

export const releaseOf = (release: StoredRelease): SiteRelease => ({
  id: release.id, site: release.site, number: release.number, version: release.version, publishedAt: release.publishedAt, publishedBy: release.publishedBy,
  ...(release.via ? { via: release.via } : {}), ...(release.restoredFrom ? { restoredFrom: release.restoredFrom } : {}), mode: "live",
});

/** A name for a published address made from a Site's name: `Equipment Borrowing` is `equipment-borrowing`. */
export function addressFrom(name: string) {
  const made = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/g, "");
  return made && !addressProblem(made) ? made : "site";
}

export interface DraftsOptions {
  repository: SitesRepository;
  events?: Events;
  assets?: SiteAssets;
  aiDisclosure?: () => AiDisclosurePort | undefined;
  beforeWrite?(context: ExecutionContext, site: string, action: "edit" | "publish", sources: string[]): Promise<void>;
  now?(): number;
}

export function drafts({ repository, events, assets, aiDisclosure, beforeWrite, now = Date.now }: DraftsOptions) {
  const announce = async (context: ExecutionContext, type: string, data: Record<string, unknown>, site: string) => {
    if (events) await events.publish(context, type, data, { subject: site });
  };

  /** The Site's row, made the first time a Site that Drive has is reached: a Site made from Drive's New menu has none yet. */
  async function project(context: ExecutionContext, id: string): Promise<StoredProject> {
    const found = await repository.project(context.workspace, id);
    if (found) return found;
    const at = now();
    const made: StoredProject = {
      workspace: context.workspace, id, version: 0, address: null, editorsPublish: false, release: null,
      createdAt: at, createdBy: personOf(context), updatedAt: at, updatedBy: personOf(context),
    };
    await repository.addProject(made);
    return (await repository.project(context.workspace, id))!;
  }

  /** A version of the draft; version 0 is the empty draft a Site starts as. */
  async function version(workspace: string, site: string, number: number, store: SitesRepository = repository): Promise<StoredVersion | undefined> {
    if (number === 0) return { workspace, site, version: 0, files: [], settings: emptySettings, createdAt: 0, createdBy: { id: "", name: "" }, via: null };
    return store.version(workspace, site, number);
  }

  /** The bytes of a version's file, or `undefined` when it has none at that path. */
  async function read(workspace: string, files: SiteFile[], path: string): Promise<{ file: SiteFile; bytes: Buffer } | undefined> {
    const file = files.find((entry) => entry.path === path);
    if (!file) return undefined;
    const body = (await repository.blobs(workspace, [file.hash])).get(file.hash);
    return body === undefined ? undefined : { file, bytes: Buffer.from(body, "base64") };
  }

  /**
   * Writes a change of the draft as its next version, when the draft is still at `base`. `limits` are the
   * organization's for one draft (`sites.draftMegabytes`, `sites.draftFiles`).
   */
  async function prepare(context: ExecutionContext, wanted: DraftChange) {
    if (wanted.files && (wanted.put || wanted.remove)) throw new WorkspaceError("invalid_input", "Send either files, the whole draft, or put and remove, the files that change: not both.");
    const sent = [...wanted.files ?? [], ...wanted.put ?? []];
    const paths = new Set<string>();
    for (const input of sent) {
      if (paths.has(input.path)) throw new WorkspaceError("invalid_input", `${input.path} is sent twice.`);
      paths.add(input.path);
    }
    const incoming: { file: SiteFile; bytes?: Buffer; pin?: RetainedFile }[] = [];
    for (const input of sent) {
      if ((typeof input.driveFile === "string") === (typeof input.content === "string")) throw new WorkspaceError("invalid_input", "A file needs either inline content or a Drive file ID.");
      if (typeof input.driveFile === "string") {
        if (!assets) throw new WorkspaceError("not_configured", "Drive media are unavailable.");
        const media = await assets.prepare(context, input.path, input.driveFile);
        if (input.sha256 && input.sha256 !== media.file.hash) throw new WorkspaceError("precondition_failed", `Drive media at ${input.path} changed. Submit the matching file again.`);
        incoming.push(media);
      } else {
        const type = siteFileType(input.path);
        if (mediaType(type) && !isStarterPhoto(input)) throw new WorkspaceError("invalid_input", "Upload media to Drive and send its file ID.");
        const bytes = decoded(input);
        incoming.push({ file: { path: input.path, size: bytes.length, type, hash: hashOf(bytes) }, bytes });
      }
    }
    return incoming;
  }

  async function change(context: ExecutionContext, id: string, base: number, wanted: DraftChange, limits: Limits,
    options: { decide?: (store: SitesRepository) => Promise<void>; prepared?: Awaited<ReturnType<typeof prepare>>; upload?: string; deferDisclosure?: boolean } = {}): Promise<StoredVersion> {
    const incoming = options.prepared ?? await prepare(context, wanted);
    for (const path of wanted.remove ?? []) {
      const problem = sitePathProblem(path);
      if (problem) throw new WorkspaceError("invalid_input", problem);
    }
    await project(context, id);
    return repository.atomically(async (store) => {
      const sources = incoming.flatMap(({ file }) => file.driveFile ? [file.driveFile] : []);
      if (options.upload) sources.push(options.upload);
      await beforeWrite?.(context, id, "edit", sources);
      const current = await store.project(context.workspace, id);
      if (!current) throw new WorkspaceError("not_found", "There is no such Site.");
      if (current.version !== base) {
        throw new WorkspaceError("conflict", `The draft changed since version ${base}: it is at version ${current.version} now. Read it again with sites.project.get and send the change based on version ${current.version}.`);
      }
      if (options.decide) await options.decide(store);
      const before = (await version(context.workspace, id, current.version, store))!;
      const files = new Map((wanted.files ? [] : before.files).map((file) => [file.path, file]));
      for (const path of wanted.remove ?? []) {
        if (!files.delete(path)) throw new WorkspaceError("invalid_input", `The draft has no file ${path} to remove.`);
      }
      for (const { file } of incoming) files.set(file.path, file);
      const list = [...files.values()].sort((left, right) => left.path.localeCompare(right.path));
      const size = list.reduce((sum, file) => sum + (file.driveFile && !file.rendered ? 0 : file.size), 0);
      if (!options.upload && (incoming.length > limits.files || incoming.reduce((sum, item) => sum + (item.bytes?.length ?? 0), 0) > limits.bytes)) {
        throw new WorkspaceError("invalid_input", `Inline drafts accept up to ${limits.files} files and ${limits.bytes} bytes. Send the larger manifest through an upload.`);
      }
      if (size > (limits.uploadBytes ?? limits.bytes)) throw new WorkspaceError("invalid_input", "The draft exceeds the organization's upload limit.");
      const drawn = wanted.settings ? checkedSettings(before.settings, wanted.settings) : before.settings;
      const { bindings: _before, ...unbound } = drawn;
      const bindings = wanted.bindings ?? before.settings.bindings ?? [];
      const settings: SiteSettings = bindings.length ? { ...unbound, bindings } : unbound;
      for (const { file, bytes, pin } of incoming) {
        if (pin) {
          if (!await store.retainFile(context.workspace, id, pin)) throw new WorkspaceError("conflict", "A referenced Drive file changed. Read it and submit again.");
        } else if (bytes) await store.putBlob(context.workspace, file.hash, bytes.toString("base64"), file.size);
      }
      const at = now();
      const next: StoredVersion = { workspace: context.workspace, site: id, version: current.version + 1, files: list, settings, createdAt: at, createdBy: personOf(context), via: viaOf(context) };
      await store.addVersion(next);
      if (!await store.putProject({ ...current, version: next.version, updatedAt: at, updatedBy: personOf(context) }, current.version)) {
        throw new WorkspaceError("conflict", "Someone else changed the draft at the same moment. Read it again and send the change once more.");
      }
      const fields = [...incoming.length || wanted.remove?.length || wanted.files ? ["files"] : [], ...Object.keys(wanted.settings ?? {}).filter((key) => key !== "bindings"), ...(wanted.bindings ? ["bindings"] : [])];
      await announce(context, "sites.project.updated", { site: id, version: next.version, fields }, id);
      return next;
    }).then(async (next) => {
      if (!options.deferDisclosure) await recordAiDisclosure(context, id, next.files, incoming);
      return next;
    });
  }

  async function recordAiDisclosure(context: ExecutionContext, id: string, files: SiteFile[], incoming: Awaited<ReturnType<typeof prepare>>) {
    // BP65 (W.2/W.4): record AI disclosure on Sites authored by an agent or referencing AI-marked files.
    const disclosure = aiDisclosure?.();
    if (disclosure) {
      const driveIds = files.map((f) => f.driveFile).filter((d): d is string => typeof d === "string");
      const driveSummaries = driveIds.length
        ? await disclosure.summariesFor(context.workspace, "drive.file", driveIds).catch(() => new Map())
        : new Map();
      const hasAiDriveAsset = [...driveSummaries.values()].some((s) => s.containsAiGenerated);
      const inlineInspected = incoming
        .filter((item) => item.bytes && item.bytes.byteLength <= 10 * 1024 * 1024)
        .map((item) => inspectAiProvenance(item.bytes!, item.file.type, item.file.path))
        .find((res) => res.containsAiGenerated);
      if (viaOf(context) || agentCall(context) || hasAiDriveAsset || inlineInspected) {
        const standards = new Set<"c2pa" | "gb45438" | "iptc_xmp">(["c2pa", "gb45438"]);
        for (const s of inlineInspected?.standards ?? []) standards.add(s);
        for (const sum of driveSummaries.values()) for (const s of sum.standards) standards.add(s);
        await disclosure.recordDisclosure({
          workspace: context.workspace,
          resourceType: "sites.site",
          resourceId: id,
          contentKind: "published",
          modelUse: inlineInspected?.modelUse ?? [...driveSummaries.values()][0]?.modelUse ?? "sites.agent.write",
          standards: [...standards],
          humanEdited: false,
          sourceOrigin: hasAiDriveAsset || inlineInspected ? "uploaded" : "generated",
        }).catch(() => undefined);
      }
    }
  }

  /** Changes a Site's own settings: address, editorsPublish, publicAccess, customDomain, searchIndexing, analyticsId and announcementBanner. */
  async function settle(
    context: ExecutionContext,
    id: string,
    wanted: {
      address?: string | null;
      editorsPublish?: boolean;
      publicAccess?: boolean;
      customDomain?: string | null;
      searchIndexing?: boolean;
      analyticsId?: string | null;
      announcementBanner?: SiteAnnouncementBanner | null;
    },
  ) {
    if (typeof wanted.address === "string") {
      const problem = addressProblem(wanted.address);
      if (problem) throw new WorkspaceError("invalid_input", problem);
    }
    let normalizedDomain: string | null | undefined;
    if ("customDomain" in wanted) {
      if (wanted.customDomain === null || wanted.customDomain === "") {
        normalizedDomain = null;
      } else if (typeof wanted.customDomain === "string") {
        const problem = customDomainProblem(wanted.customDomain);
        if (problem) throw new WorkspaceError("invalid_input", problem);
        normalizedDomain = wanted.customDomain.trim().toLowerCase();
      }
    }
    let normalizedAnalytics: string | null | undefined;
    if ("analyticsId" in wanted) {
      if (wanted.analyticsId === null || wanted.analyticsId === "") {
        normalizedAnalytics = null;
      } else if (typeof wanted.analyticsId === "string") {
        const problem = analyticsIdProblem(wanted.analyticsId);
        if (problem) throw new WorkspaceError("invalid_input", problem);
        normalizedAnalytics = wanted.analyticsId.trim();
      }
    }
    let normalizedBanner: SiteAnnouncementBanner | null | undefined;
    if ("announcementBanner" in wanted) {
      if (wanted.announcementBanner === null) {
        normalizedBanner = null;
      } else if (wanted.announcementBanner) {
        const message = wanted.announcementBanner.message.trim();
        if (wanted.announcementBanner.enabled && !message) {
          throw new WorkspaceError("invalid_input", "An enabled announcement banner requires a message.");
        }
        if (message.length > 300) throw new WorkspaceError("invalid_input", "Announcement banner message must be at most 300 characters.");
        const linkLabel = wanted.announcementBanner.linkLabel?.trim() || undefined;
        const linkUrl = wanted.announcementBanner.linkUrl?.trim() || undefined;
        if (linkUrl && !/^https:\/\/[^\s"'<>]+$/i.test(linkUrl) && !/^\/(?!\/)[^\s"'<>\\]*$/.test(linkUrl)) {
          throw new WorkspaceError("invalid_input", "Announcement banner link must be an https:// URL or a single-slash relative path.");
        }
        const color = wanted.announcementBanner.color?.trim() || undefined;
        if (color && !/^#[0-9a-f]{6}$/i.test(color)) {
          throw new WorkspaceError("invalid_input", "Announcement banner color must be a hex color such as #1a73e8.");
        }
        normalizedBanner = {
          enabled: Boolean(wanted.announcementBanner.enabled),
          message,
          ...(linkLabel ? { linkLabel: linkLabel.slice(0, 80) } : {}),
          ...(linkUrl ? { linkUrl } : {}),
          ...(color ? { color } : {}),
          ...(wanted.announcementBanner.homeOnly ? { homeOnly: true } : {}),
        };
      }
    }
    await project(context, id);
    return repository.atomically(async (store) => {
      const current = (await store.project(context.workspace, id))!;
      if (typeof wanted.address === "string" && wanted.address !== current.address) {
        const taken = await store.projectAt(context.workspace, wanted.address);
        if (taken) throw new WorkspaceError("conflict", `The web address ${wanted.address} is taken by another Site. Choose another.`);
      }
      if (normalizedDomain && normalizedDomain !== current.customDomain) {
        const takenDomain = await store.projectByDomain(normalizedDomain);
        if (takenDomain && (takenDomain.id !== id || takenDomain.workspace !== context.workspace)) {
          throw new WorkspaceError("conflict", `The custom domain ${normalizedDomain} is already assigned to another Site.`);
        }
      }
      const next: StoredProject = {
        ...current,
        ...("address" in wanted ? { address: wanted.address ?? null } : {}),
        ...("editorsPublish" in wanted ? { editorsPublish: Boolean(wanted.editorsPublish) } : {}),
        ...("publicAccess" in wanted ? { publicAccess: Boolean(wanted.publicAccess) } : {}),
        ...(normalizedDomain !== undefined ? { customDomain: normalizedDomain } : {}),
        ...("searchIndexing" in wanted ? { searchIndexing: Boolean(wanted.searchIndexing) } : {}),
        ...(normalizedAnalytics !== undefined ? { analyticsId: normalizedAnalytics } : {}),
        ...(normalizedBanner !== undefined ? { announcementBanner: normalizedBanner } : {}),
        updatedAt: now(),
        updatedBy: personOf(context),
      };
      if (!await store.putProject(next, current.version)) throw new WorkspaceError("conflict", "The Site changed at the same moment. Try again.");
      await announce(context, "sites.project.updated", { site: id, version: current.version, fields: Object.keys(wanted) }, id);
      return next;
    });
  }

  /** Takes a published Site offline without deleting its draft or release history (BP38). */
  async function unpublish(context: ExecutionContext, id: string) {
    await project(context, id);
    return repository.atomically(async (store) => {
      await beforeWrite?.(context, id, "publish", []);
      const current = await store.project(context.workspace, id);
      if (!current) throw new WorkspaceError("not_found", "There is no such Site.");
      if (!current.release) throw new WorkspaceError("conflict", "This Site is not currently published.");
      const at = now();
      const previousRelease = current.release;
      const next: StoredProject = { ...current, release: null, unpublishedAt: at, updatedAt: at, updatedBy: personOf(context) };
      if (!await store.putProject(next, current.version)) throw new WorkspaceError("conflict", "The Site changed at the same moment. Try again.");
      await announce(context, "sites.release.unpublished", { site: id, release: previousRelease }, id);
      return { site: id, previousRelease, unpublishedAt: at };
    });
  }

  /** An address of its own for a Site published for the first time, made from its name. */
  async function freeAddress(store: SitesRepository, workspace: string, name: string) {
    const stem = addressFrom(name);
    for (let attempt = 1; ; attempt++) {
      const candidate = attempt === 1 ? stem : `${stem}-${attempt}`;
      if (!await store.projectAt(workspace, candidate)) return candidate;
    }
  }

  async function prepareMedia(context: ExecutionContext, selected: StoredVersion) {
    const media: Awaited<ReturnType<SiteAssets["prepare"]>>[] = [];
    if (assets) for (const file of selected.files) {
      if (file.driveFile) media.push(await assets.prepare(context, file.path, file.driveFile));
    }
    return media;
  }

  /** Publishes a version, or an earlier release's version again, as the next release at the Site's address. */
  async function publish(context: ExecutionContext, id: string, name: string, what: { version: number } | { restore: string }, address?: string,
    checkReview?: (media: SiteFile[], address: string, latestVersion: number) => Promise<void>) {
    if (address !== undefined) {
      const problem = addressProblem(address);
      if (problem) throw new WorkspaceError("invalid_input", problem);
    }
    await project(context, id);
    // Read file metadata and hash older Drive content before starting the workspace transaction.
    // Pinning below compares the exact storage key inside that transaction.
    const selected = "version" in what ? await version(context.workspace, id, what.version) : undefined;
    const updatedMedia = selected ? await prepareMedia(context, selected) : [];
    return repository.atomically(async (store) => {
      await beforeWrite?.(context, id, "publish", []);
      const now_ = now();
      const latest = await store.project(context.workspace, id);
      if (!latest) throw new WorkspaceError("not_found", "There is no such Site.");
      const chosen = address ?? latest.address ?? await freeAddress(store, context.workspace, name);
      let versionNumber: number;
      let restoredFrom: StoredRelease | undefined;
      if ("restore" in what) {
        restoredFrom = await store.release(context.workspace, what.restore);
        if (!restoredFrom || restoredFrom.site !== id) throw new WorkspaceError("not_found", "That Site has no such release. sites.release.list gives its releases.");
        versionNumber = restoredFrom.version;
      } else {
        versionNumber = what.version;
        if (versionNumber < 1 || versionNumber > latest.version) throw new WorkspaceError("invalid_input", `The draft has versions 1 to ${latest.version}. Write something into it before publishing.`);
        if (!await store.version(context.workspace, id, versionNumber)) throw new WorkspaceError("not_found", `The draft has no version ${versionNumber}.`);
      }
      const published = await version(context.workspace, id, versionNumber, store);
      if (!published) throw new WorkspaceError("not_found", "The selected draft version is unavailable.");
      const media = restoredFrom ? restoredFrom.media ?? published.files.filter((file) => file.driveFile) : updatedMedia.map((item) => item.file);
      await checkReview?.(media, chosen, latest.version);
      await assets?.share(context, id, media);
      for (const { file, pin, bytes } of updatedMedia) {
        if (bytes) await store.putBlob(context.workspace, file.hash, bytes.toString("base64"), file.size);
        if (pin && !await store.retainFile(context.workspace, id, pin)) throw new WorkspaceError("conflict", "A referenced Drive file changed. Publish again.");
      }
      if (chosen !== latest.address) {
        const taken = await store.projectAt(context.workspace, chosen);
        if (taken && taken.id !== id) throw new WorkspaceError("conflict", `The web address ${chosen} is taken by another Site. Choose another.`);
      }
      const number = ((await store.releases(context.workspace, id))[0]?.number ?? 0) + 1;
      const release: StoredRelease = {
        workspace: context.workspace, id: randomUUID(), site: id, number, version: versionNumber, publishedAt: now_, publishedBy: personOf(context), via: viaOf(context),
        restoredFrom: restoredFrom?.id ?? null, ...(media.length ? { media } : {}),
      };
      await store.addRelease(release);
      if (!await store.putProject({ ...latest, address: chosen, release: release.id, unpublishedAt: null }, latest.version)) {
        throw new WorkspaceError("conflict", "The draft changed at the same moment. Publish again.");
      }
      if (restoredFrom) await announce(context, "sites.release.restored", { site: id, release: release.id, number, version: versionNumber, restoredFrom: restoredFrom.id }, id);
      else await announce(context, "sites.release.published", { site: id, release: release.id, number, version: versionNumber }, id);
      return { release, address: chosen };
    });
  }

  return { project, version, read, prepare, prepareMedia, change, recordAiDisclosure, settle, publish, unpublish, HOME_PAGE,
    availableAddress: (workspace: string, name: string) => freeAddress(repository, workspace, name) };
}
export type Drafts = ReturnType<typeof drafts>;
