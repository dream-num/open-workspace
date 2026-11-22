import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { SiteNavigationItem } from "@open-workspace/sites-contracts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { SiteAccessService } from "./access.ts";
import { checkedNavigation, personOf, type Drafts } from "./drafts.ts";
import type { SitesRepository, StoredHome } from "./repository.ts";

/*
 * The company home (S4; SITE-12, SAT-13; docs/design/sites.md, section 3). An organization's administrators designate
 * one Site as its official home in Admin › Sites. Designating moves the Site into a team Drive of the organization, so
 * that it belongs to the organization and not to the person who made it, who keeps the editor's access an
 * administrator's hand-over leaves them. Its name, logo, theme and navigation are the workspace's to draw, at /company,
 * around a frame of the published release; who sees it and who publishes it are grants on the Site. Everything an
 * administrator changes is an administrative command, recorded in the audit log with who did it.
 */

const LOGO_BYTES = 512 * 1024;
const LOGO_TYPES = ["image/png", "image/jpeg", "image/svg+xml", "image/webp", "image/gif"];

/** The team Drive a company home is kept in, as Admin and Drive show it. */
export const HOME_DRIVE = "Company home";

export interface HomeView {
  designated: boolean;
  /** Whether the caller is in its audience: the one thing someone outside it learns. */
  canView: boolean;
  site?: string;
  name?: string;
  logo?: string | null;
  theme?: { primary: string; surface?: string } | null;
  navigation?: SiteNavigationItem[];
  address?: string | null;
  published?: boolean;
  canPublish?: boolean;
  landing?: boolean;
  drive?: string | null;
  version?: number;
}

export interface HomeOptions {
  repository: SitesRepository;
  documents: Documents;
  authorization: Authorization;
  access: SiteAccessService;
  drafts: Drafts;
  events?: Events;
  /** The catalog of capabilities, to move a Site into a team Drive through Drive's own capabilities. */
  capabilities: () => CapabilityRegistry | undefined;
  landing(context: ExecutionContext): Promise<boolean>;
  now?(): number;
}

const administering = (context: ExecutionContext) => {
  if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators designate and change its company home.");
};

export function companyHome(options: HomeOptions) {
  const { repository, documents, authorization, access, drafts, events } = options;
  const now = options.now ?? Date.now;
  const announce = async (context: ExecutionContext, site: string, fields: string[]) => {
    if (events) await events.publish(context, "sites.home.changed", { site, fields }, { subject: site });
  };
  const logoUrl = (logo: StoredHome["logo"]) => logo ? `data:${logo.type};base64,${logo.data}` : null;

  /** A navigation item is shown to a person who may open what it points at; a page or an address always is. */
  async function visibleTo(context: ExecutionContext, items: SiteNavigationItem[]) {
    const shown = [];
    for (const item of items) {
      if (!("resource" in item.target)) { shown.push(item); continue; }
      const { resource } = item.target;
      const opens = resource.type === "drive.file" ? await documents.allowed(callerOf(context), resource.id, "read")
        : await authorization.check(context, { ...resource, workspace: context.workspace }, "read").then(() => true, () => false);
      if (opens) shown.push(item);
    }
    return shown;
  }

  async function get(context: ExecutionContext): Promise<HomeView> {
    const home = await repository.home(context.workspace);
    if (!home || !await access.entryOf(context.workspace, home.site)) return { designated: false, canView: false };
    const rights = await access.of(context, home.site);
    const landing = await options.landing(context);
    if (!rights?.canView) return { designated: true, canView: false, name: home.name };
    const project = await drafts.project(context, home.site);
    return {
      designated: true, canView: true, site: home.site, name: home.name, logo: logoUrl(home.logo), theme: home.theme,
      navigation: await visibleTo(context, home.navigation), address: project.address, published: Boolean(project.release),
      canPublish: rights.canPublish, landing, drive: home.drive, version: home.version,
    };
  }

  /** Moves a person's Site into the organization's team Drive for its home, as the administrator, through Drive. */
  async function intoTheOrganization(context: ExecutionContext, site: string, current: StoredHome | undefined) {
    const entry = (await access.entryOf(context.workspace, site))!;
    if (entry.driveId) return entry.driveId;
    const registry = options.capabilities();
    if (!registry) throw new WorkspaceError("unavailable", "Team Drives are not available to move the Site into.");
    const run = <T>(id: string, input: object) => registry.execute(id, input, context) as Promise<T>;
    const drives = await run<{ id: string; name: string }[]>("drive.drive.list", {}).catch(() => []);
    const drive = current?.drive && drives.some((entry) => entry.id === current.drive) ? current.drive
      : drives.find((entry) => entry.name === HOME_DRIVE)?.id ?? (await run<{ id: string }>("drive.drive.create", { name: HOME_DRIVE })).id;
    // Handed to the administrator first, who may then move it; the person who made it keeps editing it.
    if (!await documents.allowed(callerOf(context), site, "move")) await run("drive.admin.file.transfer", { id: site, to: context.actor.id });
    await run("drive.file.update", { id: site, folder: drive });
    return drive;
  }

  const homeSchema: JsonSchema = {
    type: "object", required: ["designated", "canView"],
    properties: {
      designated: { type: "boolean" }, canView: { type: "boolean", description: "Whether the caller is in its audience." }, site: { type: "string" }, name: { type: "string" },
      logo: { type: ["string", "null"], description: "The logo as a data: address." }, theme: { type: ["object", "null"], properties: { primary: { type: "string" }, surface: { type: "string" } } },
      navigation: { type: "array", items: { type: "object", properties: { label: { type: "string" }, target: { type: "object" } } }, description: "The items the caller may open." },
      address: { type: ["string", "null"] }, published: { type: "boolean" }, canPublish: { type: "boolean" }, landing: { type: "boolean" },
      drive: { type: ["string", "null"], description: "The team Drive that holds it." }, version: { type: "integer" },
    },
  };
  const admin = { version: 1, module: "sites", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

  const capabilities: Capability[] = [
    capability<Record<string, never>>({
      version: 1, module: "sites", execution: "inline", openWorld: false, kind: "query", effect: "none", idempotent: true,
      channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
      leftOut: { automation: "Not a step of flows: it says what the workspace draws around the company home for the person who asks." },
      id: "sites.home.get",
      description: "The organization's company home as the caller sees it: whether there is one and whether they are in its audience; for those who are, its Site, name, logo, theme, the navigation items they may open, its published address and whether people land on it after signing in.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: homeSchema,
    }, (_input, context) => get(context)),
    capability<{ site: string | null }>({
      ...admin, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "sites.home.designate",
      description: "Designates a Site of the organization as its company home, or none with null. The Site moves into the organization's team Drive for it, so that it belongs to the organization; the person who made it keeps editing it. Its audience and publishers are then the Site's sharing. For the organization's administrators.",
      input: { type: "object", required: ["site"], additionalProperties: false, properties: { site: { type: ["string", "null"], description: "The Site's id, as sites.home.candidates lists them." } } },
      output: homeSchema,
    }, async ({ site }, context) => {
      administering(context);
      const current = await repository.home(context.workspace);
      if (site === null) {
        if (current) {
          await repository.removeHome(context.workspace);
          await announce(context, current.site, ["site"]);
        }
        return { designated: false, canView: false };
      }
      const entry = await access.entryOf(context.workspace, site);
      if (!entry) throw new WorkspaceError("not_found", "There is no such Site in this organization.");
      const drive = await intoTheOrganization(context, site, current);
      await drafts.project(context, site);
      const next: StoredHome = {
        workspace: context.workspace, site, drive, name: current?.name && current.site === site ? current.name : entry.name, logo: current?.logo ?? null,
        theme: current?.theme ?? null, navigation: current?.navigation ?? [], version: (current?.version ?? 0) + 1, changedAt: now(), changedBy: personOf(context),
      };
      if (!await repository.putHome(next, current?.version ?? 0)) throw new WorkspaceError("conflict", "The company home changed at the same moment. Look again and designate it once more.");
      await announce(context, site, ["site"]);
      return get(context);
    }),
    capability<{ name?: string; logo?: { type: string; data: string } | null; theme?: { primary: string; surface?: string } | null; navigation?: SiteNavigationItem[]; expectedVersion: number }>({
      ...admin, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "sites.home.update",
      description: "Changes what the workspace draws around the company home: its name, logo (a picture of at most 512 KB, in base64), theme colors and navigation, whose items lead to a page of the Site, a resource of the workspace or an outside address. The page's HTML is not changed. Against the version it was read at. For the organization's administrators.",
      input: {
        type: "object", required: ["expectedVersion"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 80 },
          logo: { type: ["object", "null"], required: ["type", "data"], properties: { type: { enum: LOGO_TYPES }, data: { type: "string", description: "The picture's bytes in base64." } } },
          theme: { type: ["object", "null"], required: ["primary"], properties: { primary: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, surface: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } } },
          navigation: { type: "array", maxItems: 50, items: { type: "object", required: ["label", "target"], properties: { label: { type: "string" }, target: { type: "object", description: "{ page }, { resource: { type, id } } or { url }." } } } },
          expectedVersion: { type: "integer", minimum: 1, description: "The version sites.home.get answered." },
        },
      },
      output: homeSchema,
    }, async ({ name, logo, theme, navigation, expectedVersion }, context) => {
      administering(context);
      const current = await repository.home(context.workspace);
      if (!current) throw new WorkspaceError("not_found", "The organization has no company home yet. Designate a Site first.");
      if (logo && Buffer.from(logo.data, "base64").length > LOGO_BYTES) throw new WorkspaceError("invalid_input", "A logo is at most 512 KB.");
      const items = navigation === undefined ? current.navigation : checkedNavigation(navigation).map((item) => "resource" in item.target
        ? { ...item, target: { resource: { ...item.target.resource, workspace: context.workspace } } } : item);
      const next: StoredHome = {
        ...current, ...(name !== undefined ? { name: name.trim() } : {}), ...(logo !== undefined ? { logo } : {}), ...(theme !== undefined ? { theme } : {}),
        navigation: items, version: current.version + 1, changedAt: now(), changedBy: personOf(context),
      };
      if (!await repository.putHome(next, expectedVersion)) throw new WorkspaceError("conflict", "Someone changed the company home after you opened it. Reload to see their change.");
      await announce(context, current.site, [...name !== undefined ? ["name"] : [], ...logo !== undefined ? ["logo"] : [], ...theme !== undefined ? ["theme"] : [], ...navigation !== undefined ? ["navigation"] : []]);
      return get(context);
    }),
    capability<Record<string, never>>({
      ...admin, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "sites.home.candidates",
      description: "Lists the organization's Sites an administrator may designate as its company home, whoever made them: each with its name, published address and whether it is published. Nothing of their content. For the organization's administrators.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" }, address: { type: ["string", "null"] }, published: { type: "boolean" } } } },
    }, async (_input, context) => {
      administering(context);
      const listed = [];
      for (const project of await repository.projects(context.workspace)) {
        const entry = await access.entryOf(context.workspace, project.id);
        if (entry) listed.push({ id: project.id, name: entry.name, address: project.address, published: Boolean(project.release) });
      }
      return listed;
    }),
  ];
  return { get, capabilities, logoUrl };
}

export const homeEvent = {
  type: "sites.home.changed", version: 1, resource: "sites.site",
  description: "The organization's company home changed: which Site it is, or its name, logo, theme or navigation. `fields` says which.",
  data: { type: "object" as const, required: ["site", "fields"], properties: { site: { type: "string" }, fields: { type: "array", items: { type: "string" } } } },
};
