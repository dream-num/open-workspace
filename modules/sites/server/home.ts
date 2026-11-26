import { createHash } from "node:crypto";
import type { Role, Subject } from "@open-workspace/core/access";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  COMPANY_HOME, defaultTheme, homeLogoTypes, type CompanyHome, type CompanyHomeEntry, type CompanyHomeSettings, type HomeSubject, type HomeTheme, type SiteNavigationItem,
} from "@open-workspace/sites-contracts";
import type { AccessList, Authorization } from "@open-workspace/server-core/authorization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { siteRef, type SiteAccessService } from "./access.ts";
import { checkedNavigation, personOf, releaseOf } from "./drafts.ts";
import type { SitesRepository, StoredHome } from "./repository.ts";

/*
 * The company home (docs/design/sites.md, section 3; SITE-12, SAT-13): the one Site an organization's administrators
 * designate as its official home. Designating makes the organization its owner by moving it into a team Drive, through
 * Drive's own capabilities as the administrator, so that Drive's rules and its audit hold. Its name, logo, colors and
 * navigation are kept here and drawn by the workspace around the published release; its audience and its publishers
 * are grants on the Site's published site, given from Admin without a role on it; whether people land on it after
 * signing in is the organization's setting `sites.home.landing`. Every change is a command of its own, so that the
 * audit log says who designated it and who changed its audience, its publishers, its navigation or its look.
 */

const base = { version: 1, module: "sites", execution: "inline", openWorld: false } as const;
const administration = { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true } as const;
const change = { ...administration, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;

const color = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
const themeSchema: JsonSchema = {
  type: "object", required: ["primary"], additionalProperties: false,
  description: "The colors of the company home's header, as #rrggbb: primary for what is chosen, surface for its background. Without surface, the workspace's own.",
  properties: { primary: color, surface: color },
};
const navigationSchema: JsonSchema = {
  type: "array", maxItems: 50,
  items: {
    type: "object", required: ["label", "target"],
    properties: {
      label: { type: "string" },
      target: { type: "object", description: "{ page: <path of the Site> }, { url: <https address> } or { resource: { type, id } } of the workspace, such as a Drive file." },
    },
  },
};
const subjectSchema: JsonSchema = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: { kind: { enum: ["user", "group", "members"] }, id: { type: "string", description: "The user's or the group's id; none for members, which is every member of the organization and no guest." } },
};
const subjectsSchema: JsonSchema = { type: "array", maxItems: 500, items: subjectSchema };
const person: JsonSchema = { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const homeSchema: JsonSchema = {
  type: "object", required: ["site", "name", "logo", "theme", "navigation", "release", "landing", "url"],
  properties: {
    site: { type: "string", description: "The Site whose published release is shown." }, name: { type: "string" },
    logo: { type: ["string", "null"], description: "The logo as a data: address of an image." }, theme: themeSchema, navigation: navigationSchema,
    release: { type: ["integer", "null"], description: "The number of the release shown; null while nothing is published." },
    landing: { type: "boolean", description: "Whether people in the audience start here after signing in." }, url: { type: "string" },
  },
};
const settingsSchema: JsonSchema = {
  type: "object",
  required: ["site", "siteName", "available", "drive", "name", "logo", "theme", "navigation", "audience", "publishers", "landing", "logoBytes", "release", "version", "designatedAt", "designatedBy", "updatedAt", "updatedBy", "url"],
  properties: {
    site: { type: "string" }, siteName: { type: "string" }, available: { type: "boolean", description: "false when the Site is in Trash or gone: designate another." },
    drive: { anyOf: [{ type: "null" }, { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } }], description: "The shared drive that holds the Site for the organization." },
    name: { type: "string" }, logo: { type: ["string", "null"] }, theme: themeSchema, navigation: navigationSchema,
    audience: { ...subjectsSchema, description: "Who sees the published company home." }, publishers: { ...subjectsSchema, description: "Who publishes and restores its releases." },
    landing: { type: "boolean" }, logoBytes: { type: "integer", description: "The largest logo the organization takes, in bytes." },
    release: { anyOf: [{ type: "null" }, { type: "object" }], description: "The release its address serves." },
    version: { type: "integer", description: "What sites.home.update and sites.home.navigation.set take as expectedVersion." },
    designatedAt: { type: "number" }, designatedBy: person, updatedAt: { type: "number" }, updatedBy: person, url: { type: "string" },
  },
};
const expectedVersion = { type: "integer", minimum: 1, description: "The version the change was made from, as sites.home.settings.get gives it. Left out, the change is made whatever the version." };

export interface HomeOptions {
  repository: SitesRepository;
  access: SiteAccessService;
  documents: Documents;
  authorization: Authorization;
  events?: Events;
  /** The catalog's pipeline, through which Drive makes the organization the Site's owner. Without it nothing is designated. */
  registry?: CapabilityRegistry;
  workspaceUrl?: string;
  /** Whether the organization lets people land on the company home (`sites.home.landing`). */
  landing(context: ExecutionContext): Promise<boolean>;
  /** The largest logo the organization takes, in bytes (`sites.home.logoKilobytes`). */
  logoBytes(context: ExecutionContext): Promise<number>;
  now?(): number;
}

const NOT_DESIGNATED = "This organization has not designated a company home. Its administrators designate a Site in Admin › Sites.";

/** The logo's stored bytes as the `data:` address the workspace and the Site's pages draw it from. */
async function logoAddress(repository: SitesRepository, home: StoredHome): Promise<string | null> {
  if (!home.logo) return null;
  const body = (await repository.blobs(home.workspace, [home.logo.hash])).get(home.logo.hash);
  return body === undefined ? null : `data:${home.logo.type};base64,${body}`;
}

/** What a Site's pages learn of the company home they are, through the bridge, or nothing for any other Site. */
export async function homeInfo(repository: SitesRepository, workspace: string, site: string) {
  const home = await repository.home(workspace);
  return home?.site === site ? { home: { name: home.name, theme: home.theme, logo: await logoAddress(repository, home) } } : {};
}

/** The contrast of two colors, 1 to 21, as WCAG 2 works it out from their relative luminance. */
function contrast(left: string, right: string) {
  const luminance = (color: string) => {
    const [red, green, blue] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16) / 255).map((part) => part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [light, dark] = [luminance(left), luminance(right)].sort((one, other) => other - one);
  return (light + 0.05) / (dark + 0.05);
}
/** The color of the workspace's text in its header, which the company home's background has to carry. */
const HEADER_TEXT = "#1f1f1f";

function checkedTheme(theme: { primary?: unknown; surface?: unknown }): HomeTheme {
  const valid = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
  if (!valid(theme.primary) || (theme.surface !== undefined && !valid(theme.surface))) throw new WorkspaceError("invalid_input", "A color is written as #rrggbb.");
  // The header keeps the workspace's own controls, the launcher and the account, drawn in its text color (WCAG 2.2, 1.4.3).
  if (valid(theme.surface) && contrast(theme.surface, HEADER_TEXT) < 4.5) {
    throw new WorkspaceError("invalid_input", `The header's background ${theme.surface} is too dark for the workspace's text on it: choose a lighter one, with a contrast of at least 4.5 to 1 against ${HEADER_TEXT}.`);
  }
  return { primary: theme.primary.toLowerCase(), ...(valid(theme.surface) ? { surface: theme.surface.toLowerCase() } : {}) };
}

/** The kind of image the bytes are, by how they start: what a file says of itself is not taken on trust. */
function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}

const sameSubject = (left: Subject, right: Subject) => left.kind === right.kind && (left.kind === "members" || left.id === (right as { id?: string }).id);

export function homeCapabilities(options: HomeOptions): Capability[] {
  const { repository, access, documents, authorization, events, registry } = options;
  const now = options.now ?? Date.now;
  const url = `${options.workspaceUrl?.replace(/\/+$/, "") ?? ""}/${COMPANY_HOME}`;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const announce = async (context: ExecutionContext, type: string, data: Record<string, unknown>, site: string) => {
    if (events) await events.publish(context, type, data, { subject: site });
  };
  const administering = (context: ExecutionContext) => {
    if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators set its company home.");
  };

  async function designated(context: ExecutionContext): Promise<StoredHome> {
    const home = await repository.home(context.workspace);
    if (!home) throw new WorkspaceError("not_found", NOT_DESIGNATED);
    return home;
  }

  /** The shared drive that holds a file, when one does: Drive names it as the file's owner, and its root is a project. */
  async function driveOf(workspace: string, id: string): Promise<string | undefined> {
    const owner = (await documents.entry(workspace, id))?.accessOwner;
    const root = owner ? await documents.entry(workspace, owner) : undefined;
    return root?.kind === "project" ? root.id : undefined;
  }

  const subjectOf = (value: { kind: string; id?: string }): Subject => {
    if (value.kind === "members") return { kind: "members" };
    if (!value.id) throw new WorkspaceError("invalid_input", "A user or a group is named by its id.");
    return { kind: value.kind as "user" | "group", id: value.id };
  };
  /** The grants given on the Site's published site itself, which is what its audience and its publishers are. */
  const direct = (list: AccessList) => list.grants.filter((grant) => !grant.inherited && (grant.subject.kind === "user" || grant.subject.kind === "group" || grant.subject.kind === "members"));
  const publishes = (role: Role) => role === "editor" || role === "manager";
  const shown = (subject: Subject): HomeSubject => subject.kind === "members" ? { kind: "members" } : { kind: subject.kind as "user" | "group", id: (subject as { id: string }).id };

  async function settings(context: ExecutionContext, home: StoredHome): Promise<CompanyHomeSettings> {
    const entry = await access.entryOf(context.workspace, home.site);
    const gone = entry ? undefined : await documents.entry(context.workspace, home.site);
    const project = await repository.project(context.workspace, home.site);
    const release = project?.release ? await repository.release(context.workspace, project.release) : undefined;
    const driveId = (entry && await driveOf(context.workspace, home.site)) ?? home.drive;
    const drive = driveId ? await documents.entry(context.workspace, driveId) : undefined;
    const grants = entry ? direct(await authorization.administer(context, siteRef(context.workspace, home.site))) : [];
    return {
      site: home.site, siteName: entry?.name ?? gone?.name ?? "", available: Boolean(entry), drive: drive ? { id: drive.id, name: drive.name } : null,
      name: home.name, logo: await logoAddress(repository, home), theme: home.theme, navigation: home.navigation,
      audience: grants.filter((grant) => !publishes(grant.role)).map((grant) => shown(grant.subject)),
      publishers: grants.filter((grant) => publishes(grant.role)).map((grant) => shown(grant.subject)),
      landing: await options.landing(context), logoBytes: await options.logoBytes(context), release: release ? releaseOf(release) : null, version: home.version,
      designatedAt: home.designatedAt, designatedBy: home.designatedBy, updatedAt: home.updatedAt, updatedBy: home.updatedBy, url,
    };
  }

  /** Stores a change of how the company home is drawn, from the version it was read at, and says what changed. */
  async function store(context: ExecutionContext, expected: number | undefined, fields: string[], next: (home: StoredHome) => Partial<StoredHome> | Promise<Partial<StoredHome>>) {
    return repository.atomically(async (inside) => {
      const current = await inside.home(context.workspace);
      if (!current) throw new WorkspaceError("not_found", NOT_DESIGNATED);
      if (expected !== undefined && expected !== current.version) {
        throw new WorkspaceError("conflict", `The company home changed since version ${expected}: it is at version ${current.version} now. Read it again with sites.home.settings.get.`);
      }
      const changed: StoredHome = { ...current, ...await next(current), version: current.version + 1, updatedAt: now(), updatedBy: personOf(context) };
      if (!await inside.putHome(changed, current.version)) throw new WorkspaceError("conflict", "Someone else changed the company home at the same moment. Read it again and send the change once more.");
      await announce(context, "sites.home.updated", { site: changed.site, fields }, changed.site);
      return changed;
    });
  }

  /** Makes the grants of one kind what is asked: viewers for the audience, editors for the publishers. */
  async function grantsBecome(context: ExecutionContext, home: StoredHome, role: "viewer" | "editor", wanted: Subject[]) {
    if (!await access.entryOf(context.workspace, home.site)) throw new WorkspaceError("not_found", "The company home's Site is in Trash or gone. Designate a Site in Admin › Sites.");
    const resource = siteRef(context.workspace, home.site);
    const current = direct(await authorization.administer(context, resource));
    const mine = current.filter((grant) => role === "editor" ? publishes(grant.role) : !publishes(grant.role));
    for (const subject of wanted) {
      const there = current.find((grant) => sameSubject(grant.subject, subject));
      // Someone who publishes sees the company home already: naming them in the audience takes nothing away.
      if (there && (there.role === role || (role === "viewer" && publishes(there.role)))) continue;
      await authorization.administerGrant(context, resource, subject, role);
    }
    for (const grant of mine) {
      if (!wanted.some((subject) => sameSubject(subject, grant.subject))) await authorization.administerRevoke(context, resource, grant.subject);
    }
  }

  /** The organization becomes the Site's owner: the Site goes into a team Drive, by Drive's own rules, as the administrator. */
  async function intoTeamDrive(context: ExecutionContext, site: string, owner: string, wanted: string | undefined, named: string): Promise<string> {
    if (!registry) throw new WorkspaceError("not_configured", "Designating a company home needs Drive's shared drives, which this server does not run.");
    // A key the caller gave is for the designation, not for the steps Drive takes in it.
    const { idempotencyKey: _key, ...inner } = context;
    const run = <T,>(id: string, input: object) => registry.execute(id, input, inner) as Promise<T>;
    // A shared drive's root is a project of the catalog: a folder is not one.
    const usable = wanted && await documents.entry(context.workspace, wanted).then((entry) => entry && entry.kind === "project" && !entry.trashedAt && !entry.inTrash);
    if (wanted && !usable && wanted !== (await repository.home(context.workspace))?.drive) throw new WorkspaceError("invalid_input", "That is not a shared drive of this organization. drive.drive.list gives the ones you are a member of.");
    const drive = usable ? wanted : (await run<{ id: string }>("drive.drive.create", { name: named })).id;
    if (owner !== context.actor.id) {
      await run("drive.admin.file.transfer", { id: site, to: context.actor.id });
      // Handing a file over leaves its previous owner editing it. The company home's maker keeps what an administrator
      // gives them (SITE-12): a place among its publishers, or a membership of the shared drive.
      await run("drive.admin.access.revoke", { id: site, subject: { kind: "user", id: owner } });
    }
    await run("drive.file.update", { id: site, folder: drive });
    if (await driveOf(context.workspace, site) !== drive) throw new WorkspaceError("conflict", "The Site did not arrive in the shared drive. Designate it again.");
    return drive;
  }

  return [
    capability<Record<string, never>>({
      ...base, kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, id: "sites.home.check",
      acts: [{ act: "read", resource: "sites.home" }],
      description: "Whether the organization has a company home the caller can open: open says the caller is in its audience, published that it has a release to show, landing that people in the audience start on it after signing in. It answers for everyone and refuses nobody, so the launcher and a program can ask before they offer it; sites.home.get reads it.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", required: ["open", "published", "landing"], properties: { open: { type: "boolean" }, published: { type: "boolean" }, landing: { type: "boolean" } } },
    }, async (_input, context): Promise<CompanyHomeEntry> => {
      const home = await repository.home(context.workspace);
      const open = Boolean(home && await access.entryOf(context.workspace, home.site) && await access.view(context, home.site).then(() => true, (error: unknown) => {
        if (error instanceof WorkspaceError) return false;
        throw error;
      }));
      const project = open ? await repository.project(context.workspace, home!.site) : undefined;
      return { open, published: Boolean(project?.release), landing: open && await options.landing(context) };
    }),
    capability<Record<string, never>>({
      ...base, kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, id: "sites.home.get",
      acts: [{ act: "read", resource: "sites.home" }],
      description: "The organization's company home as the caller sees it: the Site whose published release is its page, its name, logo and colors, the navigation items the caller can open, the release shown and whether people start there after signing in. For the people in its audience; someone outside it is refused, and an organization without one answers not_found. The page itself is at the workspace's address /company.",
      input: { type: "object", properties: {}, additionalProperties: false }, output: homeSchema,
    }, async (_input, context): Promise<CompanyHome> => {
      const home = await designated(context);
      const refused = () => new WorkspaceError("forbidden", "The company home is for its audience, which you are not part of. Your organization's administrators set who sees it in Admin › Sites.");
      if (!await access.entryOf(context.workspace, home.site)) throw new WorkspaceError("not_found", "The company home's Site is not available. Your organization's administrators designate one in Admin › Sites.");
      await access.view(context, home.site).catch((error: unknown) => {
        if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) throw refused();
        throw error;
      });
      const project = await repository.project(context.workspace, home.site);
      const release = project?.release ? await repository.release(context.workspace, project.release) : undefined;
      return {
        site: home.site, name: home.name, logo: await logoAddress(repository, home), theme: home.theme, navigation: await access.navigation(context, home.navigation),
        release: release?.number ?? null, landing: await options.landing(context), url,
      };
    }),
    capability<Record<string, never>>({
      ...administration, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "sites.home.settings.get",
      acts: [{ act: "read", resource: "sites.home" }],
      description: "The company home as its administrators set it: the Site and the shared drive that holds it for the organization, its name, logo, colors and whole navigation, its audience and its publishers, whether people land on it, its latest release, and the version a change names. For the organization's administrators; not_found while none is designated.",
      input: { type: "object", properties: {}, additionalProperties: false }, output: settingsSchema,
    }, async (_input, context) => {
      administering(context);
      return settings(context, await designated(context));
    }),
    capability<{ site: string; name?: string; drive?: string }>({
      ...change, id: "sites.home.designate",
      acts: [{ act: "transfer_ownership", resource: "sites.home", reaches: ["people"] }],
      description: "Designates a Site of the organization as its company home, whoever made it. The organization becomes its owner: the Site is moved into a shared drive, the one named, the one the company home already uses, or a new one managed by the caller, and the person who made it keeps only what an administrator gives them. An organization has one company home: designating another Site keeps its name, logo, colors, navigation, audience, publishers and address. For the organization's administrators.",
      input: {
        type: "object", required: ["site"], additionalProperties: false,
        properties: {
          site: { type: "string", description: "The Site's id, as drive.admin.file.search or sites.project.list give it." },
          name: { type: "string", minLength: 1, maxLength: 200, description: "The name the workspace shows in its header. Left out, the name it has, or the Site's." },
          drive: { type: "string", description: "The shared drive to keep the Site in, which the caller manages. Left out, the company home's own, made when there is none." },
        },
      },
      output: settingsSchema,
    }, async ({ site, name, drive: wanted }, context) => {
      administering(context);
      const entry = await access.entryOf(context.workspace, site);
      if (!entry) throw new WorkspaceError("not_found", "There is no such Site in this organization, or it is in Trash.");
      const title = name?.trim();
      if (name !== undefined && !title) throw new WorkspaceError("invalid_input", "The company home needs a name.");
      const current = await repository.home(context.workspace);
      const drive = await driveOf(context.workspace, site) ?? await intoTeamDrive(context, site, entry.accessOwner ?? "", wanted ?? current?.drive ?? undefined, title ?? current?.name ?? entry.name);
      // The audience and the publishers are the company home's, whichever Site it is.
      const before = current && current.site !== site && await access.entryOf(context.workspace, current.site)
        ? direct(await authorization.administer(context, siteRef(context.workspace, current.site))) : [];
      for (const grant of before) {
        if (grant.role !== "manager") await authorization.administerGrant(context, siteRef(context.workspace, site), grant.subject, grant.role);
      }
      const at = now();
      const home: StoredHome = {
        workspace: context.workspace, site, drive, name: title ?? current?.name ?? entry.name, logo: current?.logo ?? null,
        theme: current?.theme ?? { primary: defaultTheme.primary }, navigation: current?.navigation ?? [], version: (current?.version ?? 0) + 1,
        designatedAt: at, designatedBy: personOf(context), updatedAt: at, updatedBy: personOf(context),
      };
      await repository.atomically(async (inside) => {
        if (!await inside.putHome(home, current?.version ?? 0)) throw new WorkspaceError("conflict", "Someone else changed the company home at the same moment. Read it again with sites.home.settings.get.");
        await announce(context, "sites.home.designated", { site, ...(current && current.site !== site ? { previous: current.site } : {}) }, site);
      });
      return settings(context, home);
    }),
    capability<{ name?: string; logo?: { type?: string; content: string } | null; theme?: { primary?: string; surface?: string }; expectedVersion?: number }>({
      ...change, id: "sites.home.update",
      acts: [{ act: "edit", resource: "sites.home", reaches: ["people"] }],
      description: `Changes how the workspace draws the company home's header: its name, its logo (a PNG, JPEG, WebP or GIF image in base64, no larger than the organization's setting sites.home.logoKilobytes, or null for none) and its colors. Nothing of the Site's HTML changes, and its pages are handed the colors and the logo to match. Give only what should change. For the organization's administrators.`,
      input: {
        type: "object", additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 200 },
          logo: {
            anyOf: [{ type: "null" }, {
              type: "object", required: ["content"], additionalProperties: false,
              properties: { type: { enum: [...homeLogoTypes] }, content: { type: "string", description: "The image's bytes in base64." } },
            }],
          },
          theme: themeSchema, expectedVersion,
        },
      },
      output: settingsSchema,
    }, async ({ name, logo, theme, expectedVersion: expected }, context) => {
      administering(context);
      const fields = [...name !== undefined ? ["name"] : [], ...logo !== undefined ? ["logo"] : [], ...theme !== undefined ? ["theme"] : []];
      if (!fields.length) throw new WorkspaceError("invalid_input", "Name what to change: name, logo or theme.");
      const title = name?.trim();
      if (name !== undefined && !title) throw new WorkspaceError("invalid_input", "The company home needs a name.");
      let image: { hash: string; type: string; size: number; body: string } | undefined;
      if (logo) {
        if (!/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(logo.content)) throw new WorkspaceError("invalid_input", "The logo's content is its bytes in base64.");
        const bytes = Buffer.from(logo.content, "base64");
        const type = imageType(bytes);
        if (!type) throw new WorkspaceError("invalid_input", "A logo is a PNG, JPEG, WebP or GIF image.");
        const most = await options.logoBytes(context);
        if (bytes.length > most) throw new WorkspaceError("invalid_input", `A logo is at most ${Math.floor(most / 1024)} KB here, and this one is ${Math.ceil(bytes.length / 1024)} KB. Your organization's administrators set the limit in Admin › Apps › Sites.`);
        image = { hash: createHash("sha256").update(bytes).digest("hex"), type, size: bytes.length, body: bytes.toString("base64") };
      }
      const colors = theme && checkedTheme(theme);
      const changed = await store(context, expected, fields, async () => {
        if (image) await repository.putBlob(context.workspace, image.hash, image.body, image.size);
        return {
          ...(title ? { name: title } : {}), ...(colors ? { theme: colors } : {}),
          ...(logo === null ? { logo: null } : image ? { logo: { hash: image.hash, type: image.type, size: image.size } } : {}),
        };
      });
      return settings(context, changed);
    }),
    capability<{ items: SiteNavigationItem[]; expectedVersion?: number }>({
      ...change, id: "sites.home.navigation.set",
      acts: [{ act: "edit", resource: "sites.home", reaches: ["people"] }],
      description: "Sets the company home's navigation, the whole list in order: each item a label and where it leads, a page of the Site, a resource of the workspace such as a Drive file, or an outside address. It takes effect at once, without a release, and an item that leads to a resource is shown only to the people who can open it. For the organization's administrators.",
      input: { type: "object", required: ["items"], additionalProperties: false, properties: { items: navigationSchema, expectedVersion } },
      output: settingsSchema,
    }, async ({ items, expectedVersion: expected }, context) => {
      administering(context);
      const navigation = checkedNavigation(items).map((item) => "resource" in item.target ? { label: item.label, target: { resource: { ...item.target.resource, workspace: context.workspace } } } : item);
      return settings(context, await store(context, expected, ["navigation"], () => ({ navigation })));
    }),
    capability<{ subjects: { kind: string; id?: string }[] }>({
      ...change, id: "sites.home.audience.set",
      acts: [{ act: "share", resource: "sites.home", reaches: ["people"] }],
      description: "Sets who sees the published company home, the whole list: every member of the organization (members), groups and named people; a guest sees it only when named. Whoever is left out stops seeing it at their next request, unless they publish it. For the organization's administrators, who need no role on the Site.",
      input: { type: "object", required: ["subjects"], additionalProperties: false, properties: { subjects: subjectsSchema } },
      output: settingsSchema,
    }, async ({ subjects }, context) => {
      administering(context);
      const home = await designated(context);
      await grantsBecome(context, home, "viewer", subjects.map(subjectOf));
      await announce(context, "sites.home.updated", { site: home.site, fields: ["audience"] }, home.site);
      return settings(context, home);
    }),
    capability<{ subjects: { kind: string; id?: string }[] }>({
      ...change, id: "sites.home.publishers.set",
      acts: [{ act: "manage_access", resource: "sites.home", reaches: ["people"] }],
      description: "Sets who publishes the company home, the whole list of people and groups: they preview its draft, publish a version and restore a release, and see the published site. Someone left out stops publishing and sees it only as part of the audience. For the organization's administrators.",
      input: { type: "object", required: ["subjects"], additionalProperties: false, properties: { subjects: subjectsSchema } },
      output: settingsSchema,
    }, async ({ subjects }, context) => {
      administering(context);
      const home = await designated(context);
      const wanted = subjects.map(subjectOf);
      if (wanted.some((subject) => subject.kind === "members")) throw new WorkspaceError("invalid_input", "Publishers are named people and groups, not every member of the organization.");
      await grantsBecome(context, home, "editor", wanted);
      await announce(context, "sites.home.updated", { site: home.site, fields: ["publishers"] }, home.site);
      return settings(context, home);
    }),
  ];
}

export const homeEvents = [{
  type: "sites.home.designated", version: 1, resource: "sites.site",
  description: "An administrator designated a Site as the organization's company home: `previous` is the Site it was before, when there was one.",
  data: { type: "object" as const, required: ["site"], properties: { site: { type: "string" }, previous: { type: "string" } } },
}, {
  type: "sites.home.updated", version: 1, resource: "sites.site",
  description: "The company home changed, without a release: `fields` names what, among name, logo, theme, navigation, audience and publishers.",
  data: { type: "object" as const, required: ["site", "fields"], properties: { site: { type: "string" }, fields: { type: "array", items: { type: "string" } } } },
}];
