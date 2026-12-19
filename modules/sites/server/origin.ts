import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { defaultTheme, directionOfTag, FRAME_WATCH, HOME_PAGE, isPage, originPaths, RESERVED_FOLDER, sitesAddresses, type BindingWatch, type SiteFile, type SiteInfo, type SiteLanguages } from "@open-workspace/sites-contracts";
import { containsAiLabel, embedHtmlAiDisclosure, inspectHtmlAiDisclosure, withoutHtmlAiBanner, type FileAiDisclosureSummary } from "@open-workspace/core/ai-disclosure";
import { acceptedLanguages } from "@open-workspace/intl/negotiate";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServerContext } from "@open-workspace/server-core/module";
import { BoundedRateLimiter, clientIpAddress, expectedOrigin, parseTrustedProxies } from "@open-workspace/server-core/transport";
import type { SiteAccessService } from "./access.ts";
import type { SiteAssets } from "./assets.ts";
import type { Bindings } from "./bindings.ts";
import { markPageParts } from "./page-parts.ts";
import { bridgeScript } from "./bridge.ts";
import { starterPreview } from "./starter-preview.ts";
import type { Drafts } from "./drafts.ts";
import { homeInfo } from "./home.ts";
import { visitorLanguage, withLanguage } from "./languages.ts";
import type { SitesRepository, StoredProject, StoredVersion } from "./repository.ts";
import type { Ticket, Tickets } from "./tickets.ts";

/*
 * Where a Site's pages are served (docs/design/sites.md, section 4; SITE-10). They come from an origin of their own,
 * which the deployment sets (`sites.origin`) and points at this server: requests whose host is that origin's are a
 * Site's and nothing else of the workspace answers them, and the workspace's own host serves no Site's file. The
 * workspace's cookies are never sent there, and a page there holds no token of the workspace.
 *
 * The workspace's page asks for a frame (`POST /workspace-api/sites/frame`) as the signed-in person; the answer is an
 * address on the Site's origin with a ticket in its path (tickets.ts). Each file asked for with it is served only
 * while the visitor may still see what the ticket names, asked again of authorization at every request, so access
 * taken away ends at the next request (SAT-11, SAT-17). Only the workspace's origin may frame the pages, nothing of
 * them is cached, and a page opened outside the frame is sent to the workspace's address for it.
 */

const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412,
  unsupported: 501, not_enabled: 403, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};

const PUBLIC_FRAME_IP_LIMIT_PER_MINUTE = 120;

/** The origin of an address, or `undefined` when it is not an http or https address. */
export function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
      ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

const escaped = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The bridge's script, put first in a page's head, with the Site and the workspace's origin it may talk to. */
export function withBridge(html: string, site: string, host: string, pickPage?: string) {
  const tag = `<script src="${originPaths.bridge}" data-site="${escaped(site)}" data-host="${escaped(host)}"${pickPage ? ` data-pick-page="${escaped(pickPage)}"` : ""}></script>`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? html.slice(0, doctype[0].length) + tag + html.slice(doctype[0].length) : tag + html;
}

/** The file a path of the Site asks for: the page itself, `page.html` for `page`, or a folder's `index.html`. */
export function fileAt(files: SiteFile[], path: string): SiteFile | undefined {
  const asked = path.replace(/^\/+/, "");
  const candidates = !asked || asked.endsWith("/") ? [`${asked}${HOME_PAGE}`] : [asked, `${asked}.html`, `${asked}/${HOME_PAGE}`];
  for (const candidate of candidates) {
    const found = files.find((file) => file.path === candidate);
    if (found) return found;
  }
  return undefined;
}

/**
 * The file a path asks for in a language: with `prefix` routing, the language's own page under its folder first, then
 * the default's. A path that names a language's folder itself is served as it is, under the same checks as every file.
 */
export function fileIn(files: SiteFile[], path: string, languages: SiteLanguages | undefined, language: string | undefined): SiteFile | undefined {
  if (languages?.routing === "prefix" && language && language !== languages.default) {
    const own = fileAt(files, `${language}/${path.replace(/^\/+/, "")}`);
    if (own) return own;
  }
  return fileAt(files, path);
}

const page = (title: string, text: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${escaped(title)}</title>
<style>body{font:16px/24px Roboto,Arial,sans-serif;color:#1f1f1f;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:480px;text-align:center}h1{font:400 22px/28px "Google Sans",Roboto,Arial,sans-serif}</style>
</head><body><main><h1>${escaped(title)}</h1><p>${escaped(text)}</p></main></body></html>`;

export interface OriginOptions {
  context: ServerContext;
  repository: SitesRepository;
  drafts: Drafts;
  assets: SiteAssets;
  access: SiteAccessService;
  tickets: () => Promise<Tickets>;
  memberships?: Memberships;
  /** The Site's origin the deployment set, or `undefined` while it set none. */
  origin(): Promise<string | undefined>;
  /** The Site's bindings to sheets, and the catalog's pipeline their capabilities run through. */
  bindings?: Bindings;
  registry?: CapabilityRegistry;
  /** Whether the workspace enables anonymous public Sites (`sites.publicPublishing`). */
  publicPublishingAllowed?(workspace: string): Promise<boolean>;
  /** BP65 (W.2/W.4): records provenance in HTML and serves the published notice to the viewer. */
  aiDisclosure?: () => AiDisclosurePort | undefined;
}

/** What a page's bridge may ask of a binding, and the capability that answers it: the same one a program calls. */
const dataActions: Record<string, string> = {
  "binding.list": "sites.binding.describe", "binding.query": "sites.binding.query", "binding.append": "sites.binding.mutate", "binding.export": "sites.binding.export",
  "binding.try": "sites.binding.try", "binding.cell.read": "sites.binding.cell.read", "binding.cell.write": "sites.binding.cell.write",
};

export function serveOrigin({ context: server, repository, drafts, access, assets: media, tickets, memberships, origin, bindings, registry, publicPublishingAllowed, aiDisclosure }: OriginOptions) {
  const { app, allow, config } = server;
  const isTrustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
  const publicFrameRateLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxBuckets: 10_000 });
  const checkPublicRateLimit = (request: FastifyRequest, reply: FastifyReply, bucket: "public-frame" | "public-frame-info" | "public-redirect"): boolean => {
    const ip = clientIpAddress(request.raw, isTrustedProxy);
    const result = publicFrameRateLimiter.check(`${bucket}:ip:${ip}`, PUBLIC_FRAME_IP_LIMIT_PER_MINUTE, Date.now());
    if (!result.allowed) {
      reply.header("Cache-Control", "no-store").header("Retry-After", String(result.retryAfterSeconds))
        .code(429).send({ code: "rate_limited", message: "Too many public Site requests from your network address. Please wait a minute and try again.", retryAfter: result.retryAfterSeconds });
      return false;
    }
    return true;
  };
  const todayDay = () => new Date().toISOString().slice(0, 10);
  const withNoIndex = (html: string) => {
    const meta = '<meta name="robots" content="noindex, nofollow">';
    if (/<meta\s+[^>]*name=["']robots["']/i.test(html)) return html;
    const head = /<head(\s[^>]*)?>/i.exec(html);
    if (head) return html.slice(0, head.index + head[0].length) + meta + html.slice(head.index + head[0].length);
    return meta + html;
  };
  async function recordedProvenance(disclosure: AiDisclosurePort, workspace: string, siteId: string, versionFiles: SiteFile[]) {
    const driveIds = versionFiles.map((f) => f.driveFile).filter((d): d is string => typeof d === "string");
    const [siteSummaries, driveSummaries] = await Promise.all([
      disclosure.summariesFor(workspace, "sites.site", [siteId]).catch(() => new Map<string, FileAiDisclosureSummary>()),
      driveIds.length
        ? disclosure.summariesFor(workspace, "drive.file", driveIds).catch(() => new Map<string, FileAiDisclosureSummary>())
        : Promise.resolve(new Map<string, FileAiDisclosureSummary>()),
    ]);
    const siteSummary = siteSummaries.get(siteId);
    const driveSummary = [...driveSummaries.values()].find((s) => s.containsAiGenerated);
    return siteSummary?.containsAiGenerated ? siteSummary : driveSummary;
  }

  // Releases are immutable. Older imports can have provenance in a page without a Site audit record.
  const markedVersions = new Map<string, boolean>();
  async function hasMarkedPage(version: StoredVersion) {
    const key = JSON.stringify([version.workspace, version.site, version.version]);
    const cached = markedVersions.get(key);
    if (cached !== undefined) return cached;
    let marked = false;
    for (const file of version.files) {
      if (!isPage(file.path) || file.driveFile) continue;
      const found = await drafts.read(version.workspace, version.files, file.path);
      if (!found) continue;
      const html = found.bytes.toString("utf8");
      if (inspectHtmlAiDisclosure(html).containsAiGenerated || withoutHtmlAiBanner(html) !== html) {
        marked = true;
        break;
      }
    }
    if (markedVersions.size >= 128) markedVersions.delete(markedVersions.keys().next().value!);
    markedVersions.set(key, marked);
    return marked;
  }

  async function publishedNotice(version: StoredVersion, locale?: string) {
    const disclosure = aiDisclosure?.();
    const recorded = disclosure && await recordedProvenance(disclosure, version.workspace, version.site, version.files);
    if (!recorded && !await hasMarkedPage(version)) return undefined;
    const policy = await disclosure?.effectivePolicy(version.workspace).catch(() => undefined);
    if (policy && !policy.explicitEnabled && !policy.jurisdiction.publishedTextAndMediaExplicitMandatory) return undefined;
    return policy?.styles.published.label ?? containsAiLabel(locale);
  }

  async function withSiteAiDisclosure(workspace: string, siteId: string, versionFiles: SiteFile[], html: string) {
    const disclosure = aiDisclosure?.();
    if (!disclosure) return withoutHtmlAiBanner(html);
    const recorded = await recordedProvenance(disclosure, workspace, siteId, versionFiles);
    const active = recorded ?? inspectHtmlAiDisclosure(html);
    if (!active.containsAiGenerated) return withoutHtmlAiBanner(html);
    const policy = await disclosure.effectivePolicy(workspace).catch(() => undefined);
    return embedHtmlAiDisclosure(html, {
      modelUse: active.modelUse ?? "sites.agent.write",
      generatedAt: active.generatedAt ?? new Date().toISOString(),
      contentKind: "published",
      humanEdited: active.humanEdited ?? false,
      ...(policy?.serviceProviderCode ? { serviceProviderCode: policy.serviceProviderCode } : {}),
      implicitMetadata: policy?.implicitEnabled ?? true,
    });
  }
  const publicNav = (items: SiteInfo["navigation"]) => items.filter((item) => !("resource" in item.target));

  /** Resolves a publicly accessible published Site by custom domain or published address, verifying org policy and Trash state. */
  async function resolvePublicSite(given: string, domain?: string) {
    const candidates: StoredProject[] = [];
    if (domain?.trim()) {
      const byDomain = await repository.projectByDomain(domain.trim().toLowerCase());
      if (byDomain) candidates.push(byDomain);
    } else if (given.trim()) {
      candidates.push(...await repository.publicProjectsByAddress(given.trim()));
    }
    const eligible: { project: StoredProject; entry: NonNullable<Awaited<ReturnType<SiteAccessService["entryOf"]>>>; release: NonNullable<Awaited<ReturnType<SitesRepository["release"]>>> }[] = [];
    for (const candidate of candidates) {
      if (!candidate.publicAccess || !candidate.release) continue;
      if (!await server.isOn(candidate.workspace)) continue;
      if (!await publicPublishingAllowed?.(candidate.workspace)) continue;
      const entry = await access.entryOf(candidate.workspace, candidate.id);
      if (!entry) continue;
      const release = await repository.release(candidate.workspace, candidate.release);
      if (!release || release.site !== candidate.id) continue;
      eligible.push({ project: candidate, entry, release });
    }
    return eligible.length === 1 ? eligible[0] : undefined;
  }

  /** Whether a request came to the Site's origin. */
  async function onSiteOrigin(request: FastifyRequest) {
    const at = await origin();
    return Boolean(at && request.headers.host && new URL(at).host === request.headers.host.toLowerCase());
  }

  const workspaceOrigin = (request: FastifyRequest) => expectedOrigin(config.url, request.raw, isTrustedProxy);

  /** The visitor a ticket names, as they are now in its organization, or `undefined` when they no longer belong. */
  async function visitor(ticket: Ticket): Promise<ExecutionContext | undefined> {
    const there = memberships ? (await memberships.of(ticket.u)).find((entry) => entry.id === ticket.w) : undefined;
    if (!await server.isOn(ticket.w) || (memberships && !there)) return undefined;
    return {
      workspace: ticket.w, ...(there ? { role: there.role } : {}), actor: { id: ticket.u, name: ticket.n, kind: "person" }, scopes: ["read"],
      channel: "page", requestId: randomUUID(),
    };
  }

  app.get(originPaths.bridge, { schema: { hide: true } }, async (request, reply) => {
    if (!await onSiteOrigin(request)) return reply.code(404).send({ message: "Not found." });
    return reply.type("text/javascript; charset=utf-8").header("Cache-Control", "no-cache").header("X-Content-Type-Options", "nosniff").send(bridgeScript);
  });

  // A ticket is longer than a route's parameter may be, so the path is read whole: /t/<ticket>/<path of the Site>.
  async function serve(request: FastifyRequest<{ Params: { "*": string } }>, reply: FastifyReply) {
    if (!await onSiteOrigin(request)) return reply.code(404).send({ message: "Not found." });
    const [given = "", ...rest] = (request.params["*"] ?? "").split("/");
    if (!rest.length) return reply.redirect(`/t/${given}/`, 301);
    reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "no-referrer");
    const ticket = (await tickets()).read(given);
    const refuse = (status: number, title: string, text: string) => {
      if (!reply.hasHeader("content-security-policy")) {
        reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      }
      return reply.code(status).type("text/html; charset=utf-8").send(page(title, text));
    };
    if (!ticket || ticket.p) return refuse(403, "This view has ended", "Open the Site again from the workspace.");
    const assets = await origin();
    reply.header("Content-Security-Policy", [
      "sandbox allow-scripts", "default-src 'none'", `script-src ${assets} 'unsafe-inline'`, `style-src ${assets} 'unsafe-inline'`,
      `img-src ${assets} data:`, `font-src ${assets}`, `media-src ${assets}`, "connect-src 'none'", "worker-src 'none'",
      "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", `frame-ancestors ${ticket.a}`,
    ].join("; "));
    const path = rest.join("/");
    // A page opened on its own, outside the workspace's frame, goes to the workspace's address for it.
    if (request.headers["sec-fetch-dest"] === "document") {
      const target = ticket.r ? sitesAddresses.view(ticket.s, path || undefined) : sitesAddresses.preview(ticket.s, ticket.v);
      return reply.redirect(`${ticket.a}/${target}`, 303);
    }
    const who = await visitor(ticket);
    if (!who) return refuse(403, "You no longer have access", "You are no longer a member of the organization this Site belongs to.");
    try {
      if (ticket.r) await access.view(who, ticket.s);
      else await access.preview(who, ticket.s);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return refuse(error.code === "not_found" ? 404 : 403, "You need access", "You no longer have access to this Site. Ask its owner to share it with you.");
    }
    if (ticket.r) {
      const project = await repository.project(ticket.w, ticket.s);
      if (!project || !project.release) {
        return refuse(404, "Release unavailable", "This Site is no longer published.");
      }
    }
    const version = await drafts.version(ticket.w, ticket.s, ticket.v);
    // A page in the visitor's language where the Site has one, else the default's: under the same checks as every file.
    const file = version && fileIn(version.files, path, version.settings.languages, ticket.l);
    if (file?.driveFile) {
      const release = ticket.r ? await repository.release(ticket.w, ticket.r) : undefined;
      if (ticket.r && (!release || release.site !== ticket.s || release.version !== ticket.v)) return refuse(404, "Release unavailable", "This release is unavailable.");
      const revision = release?.media?.find((entry) => entry.path === file.path) ?? file;
      try { return reply.type(revision.type).send(await media.open(who, ticket.s, revision, Boolean(ticket.r))); }
      catch (error) { if (!isWorkspaceError(error)) throw error; return refuse(statusOf[error.code], "Media unavailable", "This file is unavailable."); }
    }
    const found = file && await drafts.read(ticket.w, version.files, file.path);
    if (!found) return refuse(404, "Page not found", "This page is not part of the Site.");
    reply.type(found.file.type);
    if (isPage(found.file.path)) {
      const pick = !ticket.r && (request.query as { pick?: string }).pick === "1";
      const authored = found.bytes.toString("utf8");
      let html = withBridge(pick ? markPageParts(authored) : authored, ticket.s, ticket.a, pick ? found.file.path : undefined);
      if (ticket.l) html = withLanguage(html, ticket.l, directionOfTag(ticket.l));
      html = await withSiteAiDisclosure(ticket.w, ticket.s, version.files, html);
      return reply.send(html);
    }
    return reply.send(found.bytes);
  }
  app.get<{ Params: { "*": string } }>("/t/*", { schema: { hide: true } }, serve);

  // Anonymous public Site frames served from the separate Sites origin with strict sandbox CSP (BP38; ORG-BP-004).
  async function servePublic(request: FastifyRequest<{ Params: { "*": string } }>, reply: FastifyReply) {
    if (!await onSiteOrigin(request)) return reply.code(404).send({ message: "Not found." });
    const [given = "", ...rest] = (request.params["*"] ?? "").split("/");
    if (!rest.length) return reply.redirect(`/p/${given}/`, 301);
    reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "no-referrer");
    const ticket = (await tickets()).read(given);
    const refuse = (status: number, title: string, text: string) => {
      if (!reply.hasHeader("content-security-policy")) {
        reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      }
      return reply.code(status).type("text/html; charset=utf-8").send(page(title, text));
    };
    if (!ticket || !ticket.p || !ticket.r) return refuse(403, "This view has ended", "Open the public Site link again.");
    const assets = await origin();
    reply.header("Content-Security-Policy", [
      "sandbox allow-scripts", "default-src 'none'", `script-src ${assets} 'unsafe-inline'`, `style-src ${assets} 'unsafe-inline'`,
      `img-src ${assets} data:`, `font-src ${assets}`, `media-src ${assets}`, "connect-src 'none'", "worker-src 'none'",
      "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", `frame-ancestors ${ticket.a}`,
    ].join("; "));
    const path = rest.join("/");
    const project = await repository.project(ticket.w, ticket.s);
    if (!project || !project.publicAccess || project.release !== ticket.r || !await server.isOn(ticket.w) || !await publicPublishingAllowed?.(ticket.w)) {
      return refuse(404, "Site unavailable", "This public Site is no longer available.");
    }
    if (!project.searchIndexing) reply.header("X-Robots-Tag", "noindex, nofollow");
    const entry = await access.entryOf(ticket.w, ticket.s);
    if (!entry) return refuse(404, "Site unavailable", "This public Site is no longer available.");
    if (request.headers["sec-fetch-dest"] === "document" && project.address) {
      return reply.redirect(`${ticket.a}/${sitesAddresses.publicView(project.address, path || undefined)}`, 303);
    }
    const release = await repository.release(ticket.w, ticket.r);
    if (!release || release.site !== ticket.s || release.version !== ticket.v) {
      return refuse(404, "Release unavailable", "This release is unavailable.");
    }
    const version = await drafts.version(ticket.w, ticket.s, ticket.v);
    const file = version && fileIn(version.files, path, version.settings.languages, ticket.l);
    if (file?.driveFile) {
      const revision = release.media?.find((item) => item.path === file.path) ?? file;
      const anon: ExecutionContext = { workspace: ticket.w, actor: { id: "anonymous", name: "Visitor", kind: "person" }, scopes: ["read"], channel: "page", requestId: randomUUID() };
      try { return reply.type(revision.type).send(await media.open(anon, ticket.s, revision, true)); }
      catch (error) { if (!isWorkspaceError(error)) throw error; return refuse(statusOf[error.code], "Media unavailable", "This file is unavailable."); }
    }
    const found = file && await drafts.read(ticket.w, version.files, file.path);
    if (!found) return refuse(404, "Page not found", "This page is not part of the Site.");
    reply.type(found.file.type);
    if (isPage(found.file.path)) {
      let html = withBridge(found.bytes.toString("utf8"), ticket.s, ticket.a);
      if (ticket.l) html = withLanguage(html, ticket.l, directionOfTag(ticket.l));
      if (!project.searchIndexing) html = withNoIndex(html);
      html = await withSiteAiDisclosure(ticket.w, ticket.s, version.files, html);
      return reply.send(html);
    }
    return reply.send(found.bytes);
  }
  app.get<{ Params: { "*": string } }>("/p/*", { schema: { hide: true } }, servePublic);

  // Explicit anonymous public address leading directly to the unauthenticated public Site page.
  app.get<{ Params: { "*": string } }>("/public/s/*", {
    schema: { summary: "The anonymous public address of a Site", tags: ["sites"] },
  }, async (request, reply) => {
    const [name, ...rest] = (request.params["*"] ?? "").split("/");
    if (!name || name.includes(RESERVED_FOLDER)) return reply.code(404).send({ message: "There is no such Site." });
    return reply.redirect(`/${sitesAddresses.publicView(name, rest.join("/") || undefined)}`, 302);
  });

  // The published address people share is the workspace's: signed-in members open the authenticated view;
  // anonymous visitors without a session cookie land directly on the public view when the Site is publicly published.
  app.get<{ Params: { "*": string } }>("/s/*", {
    schema: { summary: "The published address of a Site", tags: ["sites"] },
  }, async (request, reply) => {
    if (!checkPublicRateLimit(request, reply, "public-redirect")) return;
    const [name, ...rest] = (request.params["*"] ?? "").split("/");
    if (!name || name.includes(RESERVED_FOLDER)) return reply.code(404).send({ message: "There is no such Site." });
    const hasCookie = Boolean(request.headers.cookie);
    if (!hasCookie) {
      const pub = await resolvePublicSite(name);
      if (pub) return reply.redirect(`/${sitesAddresses.publicView(pub.project.address ?? name, rest.join("/") || undefined)}`, 302);
    }
    return reply.redirect(`/${sitesAddresses.view(name, rest.join("/") || undefined)}`, 302);
  });

  /** The Site a page names: by its id, or by the name of its published address. */
  async function siteNamed(workspace: string, given: string): Promise<StoredProject | undefined> {
    return await repository.project(workspace, given) ?? await repository.projectAt(workspace, given);
  }

  app.post<{ Body: { site: string; version?: number; page?: string; language?: string; allowStarter?: boolean } }>(`${API}/sites/frame`, {
    preHandler: allow("read"),
    schema: {
      summary: "An address on the Site's origin that shows a Site to the caller", tags: ["sites"],
      description: "For the workspace's page, which shows it in a frame: the published site, or a version of the draft for its editors and publishers.",
      body: {
        type: "object", required: ["site"], additionalProperties: false,
        properties: {
          site: { type: "string", minLength: 1, maxLength: 80, description: "The Site's id, or the name of its published address." },
          version: { type: "integer", minimum: 1, description: "A version of the draft to preview. Left out, the published site." },
          allowStarter: { type: "boolean", description: "Accept the bundled example for an unchanged gallery draft when there is no Sites hostname." },
          page: { type: "string", maxLength: 200, description: "The page to open, such as about.html. Left out, the home page." },
          language: { type: "string", minLength: 2, maxLength: 64, description: "The language the visitor chose among the Site's. Left out, or one the Site does not have: their settings' language, else their browser's, else the Site's default." },
        },
      },
    },
  }, async (request, reply) => {
    const who = contextFor(request.principal!, "page", request.id);
    const at = await origin();
    const unavailable = () => reply.code(503).send({ code: "not_configured", message: "Sites are not served yet: the deployment sets the origin they are served from, WORKSPACE_SITES_ORIGIN, apart from the workspace's own." });
    if (!at && (!request.body.allowStarter || !request.body.version || (request.body.page && request.body.page !== HOME_PAGE))) return unavailable();
    try {
      const found = await siteNamed(who.workspace, request.body.site);
      const id = found?.id ?? request.body.site;
      const entry = await access.entryOf(who.workspace, id);
      if (!entry) return reply.code(404).send({ code: "not_found", message: "There is no such Site, or it has not been shared with you." });
      const { version: asked } = request.body;
      if (asked !== undefined) await access.preview(who, id);
      else await access.view(who, id);
      const project = await drafts.project(who, id);
      const release = asked === undefined && project.release ? await repository.release(who.workspace, project.release) : undefined;
      if (asked === undefined && !release) return reply.code(404).send({ code: "not_found", message: `${entry.name} is not published yet.` });
      const number = release?.version ?? asked!;
      const version = await drafts.version(who.workspace, id, number);
      if (!version) return reply.code(404).send({ code: "not_found", message: `The draft has no version ${number}.` });
      if (!at) {
        if (version.settings.bindings?.length) return unavailable();
        const starter = starterPreview(entry.templateId, entry.name, version.files);
        if (!starter) return unavailable();
        return reply.header("Cache-Control", "no-store").send({ starter });
      }
      const host = workspaceOrigin(request);
      if (!host || new URL(host).hostname === new URL(at).hostname) {
        return reply.code(503).send({ code: "not_configured", message: "Sites and the workspace require different hostnames." });
      }
      // The visitor's language, within the Site's: theirs, never the author's (GLB-053).
      const language = visitorLanguage(version.settings.languages, {
        ...(request.body.language ? { chosen: request.body.language } : {}), ...(who.localization ? { settings: who.localization.uiLocale } : {}),
        ...(typeof request.headers["accept-language"] === "string" ? { accept: request.headers["accept-language"] } : {}),
      });
      const { ticket, expiresAt } = (await tickets()).issue({
        w: who.workspace, s: id, u: who.actor.id, n: who.actor.name, r: release?.id ?? null, v: number, a: host,
        ...(language ? { l: language.tag, ls: language.source } : {}),
      });
      const info: SiteInfo = {
        site: id, name: entry.name, release: release?.number ?? null, version: number, theme: version.settings.theme ?? defaultTheme,
        navigation: await access.navigation(who, version.settings.navigation), logo: version.settings.logo,
        ...await homeInfo(repository, who.workspace, id), ...(language ? { language } : {}),
        ...(project.announcementBanner?.enabled ? { announcementBanner: project.announcementBanner } : {}),
      };
      const opened = request.body.page?.replace(/^\/+/, "") ?? "";
      const targetFile = release ? fileIn(version.files, opened, version.settings.languages, language?.tag) : undefined;
      if (release && targetFile && isPage(targetFile.path)) {
        await repository.recordPageView(who.workspace, id, todayDay(), targetFile.path).catch(() => undefined);
      }
      const aiNotice = release ? await publishedNotice(version, language?.tag ?? who.localization?.uiLocale ?? acceptedLanguages(request.headers["accept-language"])[0]) : undefined;
      return reply.header("Cache-Control", "no-store").send({ url: `${at}${originPaths.frame(ticket, opened)}`, origin: at, expiresAt, aiNotice, info, address: project.address });
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(statusOf[error.code]).send({ code: error.code, message: error.message });
    }
  });

  app.post<{ Body: { site: string; ticket: string } }>(`${API}/sites/frame-info`, {
    preHandler: allow("read"),
    schema: {
      tags: ["sites"], summary: "Read the current frame's display information",
      body: { type: "object", required: ["site", "ticket"], additionalProperties: false, properties: {
        site: { type: "string", minLength: 1, maxLength: 80 }, ticket: { type: "string", minLength: 1, maxLength: 4096 },
      } },
    },
  }, async (request, reply) => {
    const who = contextFor(request.principal!, "page", request.id);
    const ticket = (await tickets()).read(request.body.ticket);
    if (!ticket || ticket.p || ticket.a !== workspaceOrigin(request) || ticket.s !== request.body.site || ticket.w !== who.workspace || ticket.u !== who.actor.id) {
      return reply.code(403).send({ code: "forbidden", message: "This frame is unavailable." });
    }
    try {
      if (ticket.r) await access.view(who, ticket.s);
      else await access.preview(who, ticket.s);
      const entry = await access.entryOf(who.workspace, ticket.s);
      const project = await repository.project(who.workspace, ticket.s);
      const version = await drafts.version(who.workspace, ticket.s, ticket.v);
      const release = ticket.r && await repository.release(who.workspace, ticket.r);
      if (!entry || !version || (ticket.r && (!project || !project.release || !release || release.site !== ticket.s || release.version !== ticket.v))) {
        return reply.code(404).send({ code: "not_found", message: "This frame is unavailable." });
      }
      const info: SiteInfo = {
        site: ticket.s, name: entry.name, version: ticket.v, release: release ? release.number : null,
        theme: version.settings.theme ?? defaultTheme, navigation: await access.navigation(who, version.settings.navigation), logo: version.settings.logo,
        ...await homeInfo(repository, who.workspace, ticket.s), ...languageOf(version.settings.languages, ticket),
        ...(project?.announcementBanner?.enabled ? { announcementBanner: project.announcementBanner } : {}),
      };
      return reply.header("Cache-Control", "no-store").send(info);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(statusOf[error.code]).send({ code: error.code, message: error.message });
    }
  });

  // Unauthenticated public Site frame launch (BP38; ORG-BP-004): serves ONLY explicitly public published Sites
  // whose organization enables `sites.publicPublishing`. Never exposes private bindings or Drive files.
  app.post<{ Body: { site?: string; domain?: string; page?: string; language?: string } }>(`${API}/sites/public-frame`, {
    bodyLimit: 16 * 1024,
    schema: {
      summary: "Open an anonymous public Site frame without signing in", tags: ["sites"],
      body: {
        type: "object", additionalProperties: false,
        properties: {
          site: { type: "string", minLength: 1, maxLength: 80 },
          domain: { type: "string", minLength: 3, maxLength: 253 },
          page: { type: "string", maxLength: 200 },
          language: { type: "string", minLength: 2, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    if (!checkPublicRateLimit(request, reply, "public-frame")) return;
    const at = await origin();
    if (!at) {
      return reply.code(503).send({ code: "not_configured", message: "Sites are not served yet: set WORKSPACE_SITES_ORIGIN." });
    }
    const requestHost = request.headers.host?.split(":")[0]?.toLowerCase();
    const resolved = await resolvePublicSite(request.body.site ?? "", request.body.domain)
      ?? (requestHost && !request.body.site ? await resolvePublicSite("", requestHost) : undefined);
    if (!resolved) {
      return reply.code(404).send({ code: "not_found", message: "There is no such public Site." });
    }
    const { project, entry, release } = resolved;
    const version = await drafts.version(project.workspace, project.id, release.version);
    if (!version) return reply.code(404).send({ code: "not_found", message: "There is no such public Site." });
    const host = workspaceOrigin(request);
    if (!host || new URL(host).hostname === new URL(at).hostname) {
      return reply.code(503).send({ code: "not_configured", message: "Sites and the workspace require different hostnames." });
    }
    const language = visitorLanguage(version.settings.languages, {
      ...(request.body.language ? { chosen: request.body.language } : {}),
      ...(typeof request.headers["accept-language"] === "string" ? { accept: request.headers["accept-language"] } : {}),
    });
    const { ticket, expiresAt } = (await tickets()).issue({
      w: project.workspace, s: project.id, u: "anonymous", n: "Visitor", r: release.id, v: release.version, a: host, p: true,
      ...(language ? { l: language.tag, ls: language.source } : {}),
    });
    const info: SiteInfo = {
      site: project.id, name: entry.name, release: release.number, version: release.version,
      theme: version.settings.theme ?? defaultTheme,
      navigation: publicNav(version.settings.navigation),
      logo: version.settings.logo,
      ...(language ? { language } : {}),
      ...(project.announcementBanner?.enabled ? { announcementBanner: project.announcementBanner } : {}),
      publicAccess: true,
    };
    const opened = request.body.page?.replace(/^\/+/, "") ?? "";
    const targetFile = fileIn(version.files, opened, version.settings.languages, language?.tag);
    if (targetFile && isPage(targetFile.path)) {
      await repository.recordPageView(project.workspace, project.id, todayDay(), targetFile.path).catch(() => undefined);
    }
    return reply.header("Cache-Control", "no-store").send({
      url: `${at}${originPaths.publicFrame(ticket, opened)}`,
      aiNotice: await publishedNotice(version, language?.tag ?? acceptedLanguages(request.headers["accept-language"])[0]),
      origin: at,
      expiresAt,
      info,
      address: project.address,
      customDomain: project.customDomain ?? null,
      searchIndexing: Boolean(project.searchIndexing),
    });
  });

  app.post<{ Body: { site: string; ticket: string } }>(`${API}/sites/public-frame-info`, {
    bodyLimit: 16 * 1024,
    schema: {
      tags: ["sites"], summary: "Read a public Site frame's display information",
      body: { type: "object", required: ["site", "ticket"], additionalProperties: false, properties: {
        site: { type: "string", minLength: 1, maxLength: 80 }, ticket: { type: "string", minLength: 1, maxLength: 4096 },
      } },
    },
  }, async (request, reply) => {
    if (!checkPublicRateLimit(request, reply, "public-frame-info")) return;
    const ticket = (await tickets()).read(request.body.ticket);
    if (!ticket || !ticket.p || !ticket.r || ticket.a !== workspaceOrigin(request) || ticket.s !== request.body.site) {
      return reply.code(403).send({ code: "forbidden", message: "This frame is unavailable." });
    }
    const project = await repository.project(ticket.w, ticket.s);
    if (!project || !project.publicAccess || project.release !== ticket.r || !await server.isOn(ticket.w) || !await publicPublishingAllowed?.(ticket.w)) {
      return reply.code(404).send({ code: "not_found", message: "This frame is unavailable." });
    }
    const entry = await access.entryOf(ticket.w, ticket.s);
    const version = await drafts.version(ticket.w, ticket.s, ticket.v);
    const release = await repository.release(ticket.w, ticket.r);
    if (!entry || !version || !release || release.site !== ticket.s || release.version !== ticket.v) {
      return reply.code(404).send({ code: "not_found", message: "This frame is unavailable." });
    }
    const info: SiteInfo = {
      site: ticket.s, name: entry.name, version: ticket.v, release: release.number,
      theme: version.settings.theme ?? defaultTheme,
      navigation: publicNav(version.settings.navigation),
      logo: version.settings.logo,
      ...languageOf(version.settings.languages, ticket),
      ...(project.announcementBanner?.enabled ? { announcementBanner: project.announcementBanner } : {}),
      publicAccess: true,
    };
    return reply.header("Cache-Control", "no-store").send(info);
  });

  /*
   * A page's request about a binding (S2), brought by the workspace's page around its frame under the visitor's own
   * session. The session says who is asking; the ticket, which only that person's frame holds, says which Site and
   * which release or draft version. Neither is taken from what the page sends: the Site and the version of the input
   * are put there from the ticket, and the rest goes to the capability a program would call, whose schema takes a
   * binding and fields of it and nothing else. A frame of a release that is no longer the one served is told to reload,
   * so that a binding taken out of the Site stops with the release that took it out.
   *
   * One action is the workspace's page's own and never the page's (S3): `binding.watch`, every binding of the frame
   * with what the visitor may do now and the workbook of each they may read, which the page matches against the live
   * channel's events. The workspace's page does not carry it for a frame, since the frame's bridge lists no such action.
   */
  app.post<{ Body: { site: string; ticket: string; action: string; input?: Record<string, unknown> } }>(`${API}/sites/frame-data`, {
    preHandler: allow("read"),
    schema: {
      tags: ["sites"], summary: "Answer a Site's page about one of its bindings to a sheet, as the visitor",
      description: "For the workspace's page, which carries a request of the page in its frame: the bindings and what the visitor may do with each, a page of records, one more record, a record tried without saving, a download, or whether access still holds. binding.watch is the workspace's page's own: every binding with the visitor's access now and the workbook of each they may read.",
      body: {
        type: "object", required: ["site", "ticket", "action"], additionalProperties: false,
        properties: {
          site: { type: "string", minLength: 1, maxLength: 80 }, ticket: { type: "string", minLength: 1, maxLength: 4096 },
          action: { enum: [...Object.keys(dataActions), "binding.check", FRAME_WATCH] }, input: { type: "object", description: "What the page asks: a binding and fields of it." },
        },
      },
    },
  }, async (request, reply) => {
    const who = contextFor(request.principal!, "page", request.id);
    const ticket = (await tickets()).read(request.body.ticket);
    if (!ticket || ticket.p || ticket.a !== workspaceOrigin(request) || ticket.s !== request.body.site || ticket.w !== who.workspace || ticket.u !== who.actor.id) {
      return reply.code(403).send({ code: "forbidden", message: "This frame is unavailable." });
    }
    reply.header("Cache-Control", "no-store");
    if (!bindings || !registry) return reply.code(503).send({ code: "unavailable", message: "Bound data is not available on this server." });
    const { site: _site, version: _version, ...asked } = request.body.input ?? {};
    const { action } = request.body;
    try {
      if (ticket.r && (await repository.project(who.workspace, ticket.s))?.release !== ticket.r) {
        return reply.code(409).send({ code: "conflict", message: "This Site was published again since this page was opened. Reload the page." });
      }
      const shown = { site: ticket.s, ...(ticket.r ? {} : { version: ticket.v }) };
      if (action === "binding.check") {
        // Asked every few seconds while a page is open: an answer and never a refusal, so that it leaves nothing in the audit log.
        const gone = { read: false, append: false, download: false, reasons: { read: "You no longer have access to this." } };
        const binding = typeof asked.binding === "string" ? asked.binding : "";
        return reply.send(await bindings.check(who, ticket.s, binding, shown.version).catch((error: unknown) => {
          if (isWorkspaceError(error)) return gone;
          throw error;
        }));
      }
      if (action === FRAME_WATCH) {
        // Asked every few seconds too, and answered the same way: a Site the visitor no longer sees has nothing to watch.
        return reply.send(await bindings.watched(who, ticket.s, shown.version).catch((error: unknown): BindingWatch => {
          if (isWorkspaceError(error)) return { bindings: [] };
          throw error;
        }));
      }
      const input = action === "binding.append" ? { ...asked, ...shown, operation: "append" } : action === "binding.list" ? shown : { ...asked, ...shown };
      return reply.send(await registry.execute(dataActions[action], input, who));
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(statusOf[error.code]).send(error.toBody());
    }
  });

  async function publicSites(workspace: string) {
    if (!await origin() || !await publicPublishingAllowed?.(workspace)) return [];
    const sites = [];
    for (const project of await repository.projects(workspace)) {
      if (!project.release || !project.publicAccess) continue;
      const current = await resolvePublicSite(project.id);
      if (current?.project.workspace === workspace && current.project.id === project.id
        && await drafts.version(workspace, project.id, current.release.version)) {
        sites.push({ id: project.id, name: current.entry.name });
      }
    }
    return sites;
  }

  return { onSiteOrigin, visitor, publicSites };
}

/** The language a frame was opened in, as its ticket keeps it, for a Site that still declares languages. */
function languageOf(languages: SiteLanguages | undefined, ticket: Ticket): Pick<SiteInfo, "language"> {
  if (!languages || !ticket.l) return {};
  return { language: { tag: ticket.l, direction: directionOfTag(ticket.l), source: ticket.ls ?? "default", supported: languages.supported.map((tag) => ({ tag, direction: directionOfTag(tag) })) } };
}
