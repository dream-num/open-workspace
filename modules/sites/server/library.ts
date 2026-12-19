import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { callerOf, type Documents, type SiteTemplateProvider } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { HOME_PAGE, SITE_KIND, siteFileType, type SiteFileInput } from "@open-workspace/sites-contracts";
import type { SiteAccessService } from "./access.ts";
import type { Drafts, Limits, SettingsChange } from "./drafts.ts";
import type { SitesRepository } from "./repository.ts";
import { savedPhoto } from "./starter-art.ts";

type Content = { files: SiteFileInput[]; settings?: SettingsChange };

export function sharedSiteTemplates(options: {
  repository: SitesRepository;
  access: SiteAccessService;
  documents: Documents;
  drafts: Drafts;
  limits(context: ExecutionContext): Promise<Limits>;
  events?: Events;
  enabled(workspace: string): Promise<boolean>;
}): SiteTemplateProvider {
  const { repository, access, documents, drafts } = options;
  async function check(context: ExecutionContext, draft: Content) {
    if (!await options.enabled(context.workspace)) throw new WorkspaceError("not_configured", "Sites is not available.");
    const limits = await options.limits(context);
    if (!draft.files.some(file => file.path === HOME_PAGE && file.content?.trim())) {
      throw new WorkspaceError("invalid_input", "A template needs an index.html page.");
    }
    if (draft.files.length > limits.files || draft.files.some(file => file.driveFile !== undefined)) {
      throw new WorkspaceError("invalid_input", "Choose a self-contained Site within the draft file limit.");
    }
    const prepared = await drafts.prepare(context, draft);
    const size = prepared.reduce((sum, item) => sum + item.file.size, 0);
    if (size > Math.min(limits.uploadBytes ?? limits.bytes, limits.bytes)) {
      throw new WorkspaceError("invalid_input", "This Site exceeds the draft size limit.");
    }
    return { limits, prepared };
  }

  return {
    enabled: options.enabled,
    cover(snapshot) {
      const { files } = snapshot as Content;
      const assets: { path: string; type: string; content: string }[] = [];
      let total = 0;
      for (const file of files) {
        if (typeof file.content !== "string") continue;
        const type = siteFileType(file.path).split(";")[0];
        if (file.path !== HOME_PAGE && !/^(text\/css|image\/|font\/)/.test(type)) continue;
        const bytes = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
        if (assets.length >= 512 || total + bytes.length > 16 * 1024 * 1024) continue;
        total += bytes.length;
        assets.push({ path: file.path, type, content: bytes.toString("base64") });
      }
      return { files: assets };
    },
    async prepare(context, files) {
      const draft = { files: files.map(({ path, content }) => ({ path, content })) };
      await check(context, draft);
      return draft;
    },
    async capture(context, id) {
      await access.edit(context, id);
      const project = await repository.project(context.workspace, id);
      const saved = project && await repository.version(context.workspace, id, project.version);
      if (!saved) throw new WorkspaceError("not_found", "Save the Site before using it as a template.");
      const limits = await options.limits(context);
      if (saved.files.length > limits.files || saved.files.some(file => file.driveFile) ||
        saved.files.reduce((sum, file) => sum + file.size, 0) > limits.bytes) {
        throw new WorkspaceError("invalid_input", "Use a self-contained Site without linked Drive media, within the draft limits.");
      }
      const bytes = await repository.blobs(context.workspace, saved.files.map(file => file.hash));
      const files: SiteFileInput[] = saved.files.map(file => {
        const content = bytes.get(file.hash);
        if (content === undefined) throw new WorkspaceError("invalid_input", "A Site file is missing.");
        return savedPhoto(file.path, content) ?? { path: file.path, content, encoding: "base64" };
      });
      // Only local navigation and the visual theme travel. Bindings, access, tracking and releases stay behind.
      const navigation = saved.settings.navigation.filter(item => "page" in item.target);
      const draft = { files, settings: { theme: saved.settings.theme, navigation } };
      await check(context, draft);
      return draft;
    },
    async create(context, snapshot, name, folder) {
      const draft = snapshot as Content;
      draft.files = draft.files.map(file => file.encoding === "base64" ? savedPhoto(file.path, file.content) ?? file : file);
      const { limits, prepared } = await check(context, draft);
      const id = randomUUID();
      const entry = await documents.create(callerOf(context), { id, kind: SITE_KIND, name, parentId: folder }, undefined, async () => {
        await drafts.project(context, id);
        await options.events?.publish(context, "sites.project.created", { site: id, template: "files" }, { subject: id });
        await drafts.change(context, id, 0, draft, limits, { prepared, deferDisclosure: true });
      });
      await drafts.recordAiDisclosure(context, id, prepared.map(item => item.file), prepared);
      return entry;
    },
  };
}
