import type { DriveProvider, SourceEntry, SourceIdentity, SourceRef } from "@open-workspace/drive-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import type { Accounts } from "./accounts.ts";
import { davUrl, nodesOf, PROPFIND, segmentsOf, type DavNode } from "./dav.ts";
import { actionsOf, sharesOf, type OcsShare } from "./permissions.ts";
import { bytesOf, send, textOf, type Incoming, type Transport } from "./transport.ts";

/*
 * Nextcloud as a `DriveProvider` (W11; NC-01, NC-04): one file opened read-only. WebDAV gives the file, its
 * properties and its bytes; the OCS Share API gives the shares through which it reaches the person; the OCS user
 * endpoint says who an app password belongs to. All of it is asked as the person, with their own sign-in, at the
 * address their sign-in was verified at.
 *
 * Who the person is comes from one place: the binding kept for the call's verified actor in the call's organization
 * (accounts.ts). The account in the address of every request is the one Nextcloud named when the sign-in was
 * verified. No function here takes a user of Nextcloud as an argument.
 *
 * Written from Nextcloud's published API documentation, against a stand-in (tests/support/nextcloud-server.mjs).
 * It has not been run against a Nextcloud server; DESIGN.md lists what that leaves open.
 */

export interface NextcloudOptions {
  /** The organization's Nextcloud address, without a slash at its end, or `undefined` when none is set. */
  address(workspace: string): Promise<string | undefined>;
  /** Where requests may go, as for every address someone chose. */
  rules(): Promise<AddressRules>;
  accounts: Accounts;
  /** Whether the organization has the connector on. */
  isOn(workspace: string): Promise<boolean>;
  transport?: Transport;
}

interface Session { address: string; account: string; name?: string; authorization: string; rules: AddressRules }

/** The header of a sign-in. A login with a colon or a control character could not be told from its password. */
export function basic(login: string, password: string) {
  if (!login || /[:\u0000-\u001f\u007f]/.test(login) || !password || /[\u0000-\u001f\u007f]/.test(password)) {
    throw new WorkspaceError("invalid_input", "The login name or the app password holds a character neither can have.");
  }
  return `Basic ${Buffer.from(`${login}:${password}`, "utf8").toString("base64")}`;
}

const connectHint = { hint: "Connect your Nextcloud account with nextcloud.account.connect, using an app password made in Nextcloud's security settings.", hintCapabilities: ["nextcloud.account.connect"] };

/** What an answer that is not a success means for the person. `what` names what was asked for. */
function refusal(status: number, what: string): WorkspaceError {
  if (status >= 300 && status < 400) return new WorkspaceError("not_configured", "Nextcloud answered with a redirect, which is not followed.", { hint: "An administrator checks the Nextcloud address in Admin: it is the address the server itself answers at." });
  if (status === 401) return new WorkspaceError("not_configured", "Nextcloud no longer accepts your app password.", connectHint);
  if (status === 403) return new WorkspaceError("forbidden", `Nextcloud does not let you read ${what}.`);
  if (status === 404) return new WorkspaceError("not_found", `Nextcloud has no ${what}, or it is not shared with you there.`);
  return new WorkspaceError("unavailable", `Nextcloud failed to answer about ${what} (${status}).`, { retryable: status >= 500 });
}

export function nextcloudDrive(options: NextcloudOptions) {
  const transport = options.transport ?? send;

  /** The caller's own sign-in at the organization's Nextcloud, or the reason there is none. */
  async function session(as: ExecutionContext): Promise<Session> {
    if (!await options.isOn(as.workspace)) throw new WorkspaceError("not_enabled", "Your organization has turned Nextcloud off.");
    if (as.actor.kind === "system") throw new WorkspaceError("forbidden", "Nextcloud is read as a person, with their own account there.");
    const address = await options.address(as.workspace);
    if (!address) throw new WorkspaceError("not_configured", "Your organization has not said where its Nextcloud is.", { hint: "An administrator sets the Nextcloud address in Admin." });
    const binding = await options.accounts.read(as.workspace, as.actor.id);
    if (!binding) throw new WorkspaceError("not_configured", "Your Nextcloud account is not connected.", connectHint);
    // A sign-in goes only to the address it was verified at. A changed address asks everyone to connect again.
    if (binding.address !== address) throw new WorkspaceError("not_configured", "Your organization's Nextcloud address changed since you connected your account.", connectHint);
    return { address, account: binding.account, ...(binding.name ? { name: binding.name } : {}), authorization: basic(binding.login, binding.password), rules: await options.rules() };
  }

  const ask = (with_: Session, method: "GET" | "PROPFIND", url: string, more: { headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) =>
    transport({ method, url, rules: with_.rules, headers: { authorization: with_.authorization, ...more.headers }, ...(more.body !== undefined ? { body: more.body } : {}), ...(more.signal ? { signal: more.signal } : {}) });

  /** The nodes a PROPFIND answers with. */
  async function propfind(with_: Session, segments: string[], depth: 0 | 1): Promise<DavNode[]> {
    const what = segments.at(-1) ?? "such folder";
    const answer = await ask(with_, "PROPFIND", davUrl(with_.address, with_.account, segments), { headers: { depth: String(depth), "content-type": "application/xml; charset=utf-8", accept: "application/xml" }, body: PROPFIND });
    if (answer.status !== 207) { answer.drop(); throw refusal(answer.status, what); }
    return nodesOf(await textOf(answer), with_.address, with_.account);
  }

  /** The shares through which a node reaches the person, as the OCS Share API lists them. */
  async function sharesWithMe(with_: Session, node: DavNode): Promise<OcsShare[]> {
    const url = `${with_.address}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json&shared_with_me=true&path=${encodeURIComponent(`/${node.path}`)}`;
    const answer = await ask(with_, "GET", url, { headers: { "ocs-apirequest": "true", accept: "application/json" } });
    // No share is listed under this path: the node lies inside a shared folder, whose limits its own properties carry.
    if (answer.status === 404) { answer.drop(); return []; }
    if (answer.status !== 200) { answer.drop(); throw refusal(answer.status, node.name); }
    let data: unknown;
    try { data = (JSON.parse(await textOf(answer)) as { ocs?: { data?: unknown } }).ocs?.data; } catch { data = undefined; }
    // The limits of a share cannot be kept when they cannot be read.
    if (!Array.isArray(data)) throw new WorkspaceError("unavailable", `Nextcloud's answer about the shares of ${node.name} could not be read.`);
    return (data as OcsShare[]).filter((share) => share && typeof share === "object" && String(share.file_source) === node.fileId);
  }

  function entryOf(node: DavNode, shares?: OcsShare[]): SourceEntry {
    if (!node.fileId) throw new WorkspaceError("unavailable", `Nextcloud did not say which file ${node.name} is.`);
    const described = shares ? sharesOf(shares) : [];
    return {
      ref: { id: node.fileId, path: node.path }, name: node.name, container: node.container,
      ...(node.mediaType ? { mediaType: node.mediaType } : {}), ...(node.size !== undefined ? { size: node.size } : {}), ...(node.modifiedAt !== undefined ? { modifiedAt: node.modifiedAt } : {}),
      version: (node.etag ?? "").replace(/^W\//, "").replace(/^"(.*)"$/, "$1"),
      allowed: actionsOf({ ...node, ...(shares ? { shares } : {}) }),
      ...(described.length ? { shares: described } : {}),
    };
  }

  async function stat(with_: Session, file: SourceRef): Promise<SourceEntry> {
    const segments = segmentsOf(file.path);
    if (!segments.length) throw new WorkspaceError("invalid_input", "A file's path names the file.");
    const path = segments.join("/");
    const node = (await propfind(with_, segments, 0)).find((entry) => entry.path === path);
    if (!node) throw new WorkspaceError("unavailable", `Nextcloud's answer does not describe ${segments.at(-1)}.`);
    // The path is where the file was. When another file is there now, it is not the one that was mounted.
    if (file.id !== undefined && node.fileId !== file.id) {
      throw new WorkspaceError("conflict", `${node.name} is no longer the file that was mounted: it was moved or replaced in Nextcloud.`, { hint: "Mount the file again from where it is now." });
    }
    const shared = typeof node.permissions === "string" && node.permissions.includes("S");
    return entryOf(node, shared ? await sharesWithMe(with_, node) : undefined);
  }

  const provider: DriveProvider = {
    id: "nextcloud",
    name: "Nextcloud",
    // What this step builds, and nothing it does not (CON-01): Drive switches the rest off.
    supports: { read: true, write: false, conditionalWrite: false, locks: false, versions: false, shares: false, events: false, atomicMove: false },
    async identity(as): Promise<SourceIdentity | undefined> {
      if (as.actor.kind === "system" || !await options.isOn(as.workspace)) return undefined;
      const [address, binding] = await Promise.all([options.address(as.workspace), options.accounts.read(as.workspace, as.actor.id)]);
      return binding && address && binding.address === address ? { account: binding.account, ...(binding.name ? { name: binding.name } : {}) } : undefined;
    },
    async list(folder, as) {
      const with_ = await session(as);
      const segments = segmentsOf(folder.path);
      const path = segments.join("/");
      const nodes = await propfind(with_, segments, 1);
      const self = nodes.find((node) => node.path === path);
      if (!self?.container) throw new WorkspaceError("invalid_input", `${segments.at(-1) ?? "That"} is not a folder in Nextcloud.`);
      const prefix = path ? `${path}/` : "";
      // Only the folder's own children: what else an answer holds is not listed.
      return nodes.filter((node) => node !== self && node.fileId && node.path.startsWith(prefix) && !node.path.slice(prefix.length).includes("/")).map((node) => entryOf(node));
    },
    async stat(file, as) { return stat(await session(as), file); },
    async open(file, as, { limit, signal }) {
      const with_ = await session(as);
      const entry = await stat(with_, file);
      if (entry.container) throw new WorkspaceError("invalid_input", `${entry.name} is a folder.`);
      if (!entry.allowed.read) {
        throw new WorkspaceError("forbidden", `Nextcloud does not let you read ${entry.name} here.`, { hint: "It is shared with you without permission to read or download it. Open it in Nextcloud, or ask whoever shared it." });
      }
      const tooLarge = () => new WorkspaceError("invalid_input", `${entry.name} is larger than ${Math.floor(limit / 1024 / 1024)} MB, the largest file this workspace opens.`);
      if (entry.size !== undefined && entry.size > limit) throw tooLarge();
      const answer: Incoming = await ask(with_, "GET", davUrl(with_.address, with_.account, segmentsOf(entry.ref.path)), { ...(signal ? { signal } : {}) });
      if (answer.status !== 200) { answer.drop(); throw refusal(answer.status, entry.name); }
      const announced = Number(answer.headers["content-length"]);
      if (Number.isFinite(announced) && announced > limit) { answer.drop(); throw tooLarge(); }
      return { entry, bytes: bytesOf(answer, limit, entry.name) };
    },
  };

  return {
    provider,
    /**
     * Asks a Nextcloud server whose sign-in this is. The answer is the account that names the person's files there:
     * it comes from the server that checked the app password, never from what was typed.
     */
    async verify(address: string, login: string, password: string): Promise<SourceIdentity> {
      const answer = await transport({ method: "GET", url: `${address}/ocs/v2.php/cloud/user?format=json`, rules: await options.rules(), headers: { authorization: basic(login, password), "ocs-apirequest": "true", accept: "application/json" } });
      if (answer.status === 401 || answer.status === 403) { answer.drop(); throw new WorkspaceError("invalid_input", "Nextcloud did not accept that login name and app password."); }
      if (answer.status !== 200) { answer.drop(); throw refusal(answer.status, "your account"); }
      let data: { id?: unknown; displayname?: unknown; "display-name"?: unknown } | undefined;
      try { data = (JSON.parse(await textOf(answer, 64 * 1024)) as { ocs?: { data?: typeof data } }).ocs?.data; } catch { data = undefined; }
      if (!data || typeof data.id !== "string" || !data.id || /[/\\\u0000-\u001f\u007f]/.test(data.id) || data.id === "." || data.id === "..") {
        throw new WorkspaceError("unavailable", "Nextcloud did not say whose sign-in that is.");
      }
      const name = typeof data.displayname === "string" ? data.displayname : typeof data["display-name"] === "string" ? data["display-name"] : undefined;
      return { account: data.id, ...(name ? { name } : {}) };
    },
  };
}
