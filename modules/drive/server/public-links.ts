import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { PASSWORD_MAX, PASSWORD_MIN } from "@open-workspace/core/accounts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, fileRef, isTrashed } from "@open-workspace/core/files";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { callerOf } from "@open-workspace/server-core/documents";
import type { PassageSources } from "@open-workspace/server-core/knowledge";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { BoundedRateLimiter } from "@open-workspace/server-core/transport";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, PublicFileLink } from "./repository.ts";

const day = 86_400_000;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const unavailable = () => new WorkspaceError("not_found", "This public link is unavailable.");
const limited = () => new WorkspaceError("rate_limited", "Try again later.");
const blocked = () => new WorkspaceError("forbidden", "This file cannot be shared publicly.");
const supported = new Set(["doc", "smartdoc", "sheet", "slide", "board", "pdf", "base"]);

// Use the same scrypt cost and concurrency bound as a workspace password. No unbounded queue for anonymous requests.
let deriving = 0;
async function derive(password: string, salt: string) {
  if (deriving >= 2) throw limited();
  deriving++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password.normalize("NFKC"), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 ** 2 },
        (error, key) => error ? reject(error) : resolve(key));
    });
  } finally {
    deriving--;
  }
}

interface Dependencies {
  repository: FilesRepository;
  configuration: ConfigurationService;
  authorization?: Authorization;
  memberships?: Memberships;
  sources?: PassageSources;
  access: FilesAccess;
  announce: Announce;
  now?: () => number;
}

export function publicLinks({ repository, configuration, authorization, memberships, sources, access, announce, now = Date.now }: Dependencies) {
  const attempts = new BoundedRateLimiter();
  async function policy(workspace: string) {
    const scope = placesOf(workspace);
    const [enabled, required, maximum] = await Promise.all([
      configuration.value<boolean>("files.publicLinks", scope),
      configuration.value<boolean>("files.publicLinkPassword", scope),
      configuration.value<number>("files.publicLinkDays", scope),
    ]);
    return { enabled: enabled === true, required: required !== false, days: maximum ?? 7 };
  }

  async function manage(context: ExecutionContext, id: string) {
    if (!authorization || context.role === "guest" || context.actor.kind !== "person" || context.delegation) throw blocked();
    await authorization.check(context, fileRef(context.workspace, id), "manage_access");
  }

  async function inspect(context: ExecutionContext, id: string) {
    const { workspace } = context;
    await manage(context, id);
    const caller = callerOf(context);
    await access.check(caller, id, "share");
    await access.check(caller, id, "export");
    await access.guard(caller, id, "export");
    const catalog = await repository.catalog(workspace, [id]);
    const file = catalog.find(item => item.id === id);
    if (!file || isTrashed(catalog, file) || file.source || !supported.has(file.kind) || await access.isProtected(workspace, id)) throw blocked();
    const driveId = driveIdOf(catalog, id);
    if (driveId) {
      const drive = (await repository.teamDrives(workspace, caller.user)).find(item => item.id === driveId);
      if (!drive?.settings.allowGuests || !drive.settings.allowNonMembers || !drive.settings.allowViewerCopies) throw blocked();
    }
    if ((await authorization?.partsOf?.(context, "office.part", id))?.length) throw blocked();
    const labels = await repository.fileLabelRules(workspace, catalog.map(item => item.id));
    if (labels.some(label => label.rules?.noExternalSharing || label.rules?.noDownload)) throw blocked();
    // A public text view cannot enforce clipboard or print restrictions.
    const list = await authorization!.access(context, fileRef(workspace, id));
    if (list.settings.some(s => ["copy", "print", "take_out", "download", "export"].includes(s.key) && s.value !== "viewer")) throw blocked();
    const saved = await repository.content(workspace, id);
    if (saved?.kind !== "snapshot" || !saved.body || !sources) throw blocked();
    const snapshot = JSON.parse(saved.body);
    const rows = sources.project(file.kind, snapshot)
      .filter(({ field, anchor }) => {
        if (field && field !== "body" && field !== "record") return false;
        if (anchor.kind === "slide") return !!anchor.elementId;
        if (anchor.kind === "cell") {
          const sheet = snapshot.sheets?.[anchor.sheetId];
          return sheet && !sheet.hidden && !sheet.rowData?.[anchor.row]?.hd && !sheet.columnData?.[anchor.column]?.hd;
        }
        return true;
      })
      .map(p => p.text).filter(Boolean);
    // Never send editor JSON, hidden cells, formulas, comment threads or identifiers to the public page.
    if (!rows.length) throw new WorkspaceError("unsupported", "No visible text to publish.");
    return { owner: file.owner, revision: contentRevision(file), digest: digest(JSON.stringify([file.name, file.kind, saved.body])), title: file.name, rows };
  }

  function active(link: PublicFileLink, rule: Awaited<ReturnType<typeof policy>>) {
    return rule.enabled && (!rule.required || !!link.passwordHash) && link.expiresAt > now()
      && link.expiresAt <= link.createdAt + rule.days * day;
  }

  async function status(context: ExecutionContext, id: string) {
    await manage(context, id);
    const rule = await policy(context.workspace);
    const link = await repository.publicLink(context.workspace, id);
    if (!link) return rule;
    // A change to the creator's role or to protection rules need not change the file revision.
    const available = active(link, rule) && await currentView(link).then(() => true, () => false);
    return { ...rule, expiresAt: link.expiresAt, password: !!link.passwordHash, active: available };
  }

  async function open(ip: string, token: string, password?: string) {
    const hash = digest(token);
    const link = /^[a-f0-9]{64}$/.test(token) ? await repository.publicLinkByHash(hash) : undefined;
    // People behind the same gateway may open many different files. Unknown credentials share one IP budget.
    if (!attempts.check(link ? "view:" + ip + ":" + hash : "invalid:" + ip, 60, now()).allowed) throw limited();
    if (!link || !active(link, await policy(link.workspace))) throw unavailable();
    if (link.passwordHash) {
      if (!password) return { locked: true };
      if (!attempts.checkMany([
        { key: "unlock:" + ip + ":" + hash, limit: 10 }, { key: "password:" + hash, limit: 60 },
      ], now()).allowed) throw limited();
      const [salt, stored] = link.passwordHash.split(":");
      if (!timingSafeEqual(await derive(password, salt), Buffer.from(stored, "hex"))) return { locked: true, incorrect: true };
    }
    return currentView(link);
  }

  async function currentView(link: PublicFileLink) {
    const member = (await memberships?.of(link.creator))?.find(item => item.id === link.workspace);
    if (!member) throw unavailable();
    const context: ExecutionContext = {
      workspace: link.workspace, actor: { id: link.creator, name: link.creator, kind: "person" }, role: member.role,
      scopes: ["read", "write"], requestId: randomUUID(), channel: "page",
    };
    const view = await inspect(context, link.file).catch(() => { throw unavailable(); });
    if (view.owner !== link.owner || view.revision !== link.revision || view.digest !== link.digest
      || !active(link, await policy(link.workspace)) || !(await repository.publicLinkByHash(link.hash))) throw unavailable();
    return { title: view.title, rows: view.rows, expiresAt: link.expiresAt };
  }

  const base = {
    version: 1, module: "drive", execution: "inline", openWorld: false, channels: ["http", "cli"],
    acts: [{ act: "manage_access", resource: "drive.file", target: "id", reaches: ["people", "outside"] as ("people" | "outside")[] }],
    leftOut: { mcp: "Only people manage anonymous access to a file.", automation: "A flow cannot publish a file to the public." },
  } as const;
  const id = { type: "string", minLength: 1 };
  const input = { type: "object" as const, required: ["id"], additionalProperties: false, properties: { id } };
  const output = { type: "object", required: ["enabled", "required", "days"], properties: {
    enabled: { type: "boolean" }, required: { type: "boolean" }, days: { type: "integer" },
    expiresAt: { type: "integer" }, password: { type: "boolean" }, active: { type: "boolean" },
  } };
  const write = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
  const capabilities: Capability[] = [{
    definition: {
      ...base, id: "drive.publiclink.get", kind: "query", effect: "none", requires: { scopes: ["read"] }, idempotent: true,
      description: "Read the organization policy and public viewing status of a file you manage without disclosing its link.", input, output,
    },
    run: (raw, context) => status(context, (raw as { id: string }).id),
  }, {
    definition: {
      ...write, id: "drive.publiclink.create", idempotent: false,
      description: "Publish this revision as a read-only text view. Supply the SHA-256 hash of a new random 32-byte hex token. Replaces the previous link.",
      input: { ...input, required: ["id", "hash", "expiresAt"], properties: {
        id, hash: { type: "string", pattern: "^[a-f0-9]{64}$" }, expiresAt: { type: "integer" },
        password: { type: "string", minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX },
      } }, output,
    },
    async run(raw, context) {
      const { id, hash, expiresAt, password } = raw as { id: string; hash: string; expiresAt: number; password?: string };
      const rule = await policy(context.workspace);
      await manage(context, id);
      if (!rule.enabled) throw blocked();
      const createdAt = now();
      if (!/^[a-f0-9]{64}$/.test(hash) || (rule.required && !password)
        || (password !== undefined && (password.trim().length < PASSWORD_MIN || password.length > PASSWORD_MAX))
        || !Number.isSafeInteger(expiresAt) || expiresAt <= createdAt || expiresAt > createdAt + day * rule.days)
        throw new WorkspaceError("invalid_input", "Check the link password and expiry.");
      const salt = randomBytes(16).toString("hex");
      const passwordHash = password ? salt + ":" + (await derive(password, salt)).toString("hex") : undefined;
      const { owner, digest, revision } = await inspect(context, id);
      await repository.atomically(async store => {
        await store.savePublicLink({ workspace: context.workspace, file: id, creator: context.actor.id, owner, hash, passwordHash, createdAt, expiresAt, revision, digest });
        await announce(callerOf(context), "files.publiclink.changed", { id, enabled: true }, id);
      });
      return status(context, id);
    },
  }, {
    definition: {
      ...write, id: "drive.publiclink.revoke", idempotent: true,
      description: "Stop public viewing of this file immediately, even if organization policy is off.", input, output,
    },
    async run(raw, context) {
      const { id } = raw as { id: string };
      await manage(context, id);
      await repository.atomically(async store => {
        await store.removePublicLink(context.workspace, id);
        await announce(callerOf(context), "files.publiclink.changed", { id, enabled: false }, id);
      });
      return status(context, id);
    },
  }];
  return { capabilities, open };
}
