import { createHmac, timingSafeEqual } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import type { ChatConversations } from "@open-workspace/core/chat-platform-targets";
import type { StoredInstallation } from "./chat-platform-repository.ts";
import { knownInstallation } from "./chat-platform-repository.ts";
import type { ChatTargetServices } from "./chat-targets.ts";

type Selection = { conversation: string; connection: StoredInstallation; connector: ChatConversations };
type Page = { members: string[]; next?: string };

/** Native cursors are private to one actor, target and installation. A caller cannot transplant another channel's cursor. */
function signature(key: Buffer, scope: string[], cursor: string) {
  return createHmac("sha256", key).update(JSON.stringify(["chat-forwardrule-members", ...scope, cursor])).digest("base64url");
}

export async function readTargetMembers(chat: ChatTargetServices, context: ExecutionContext, target: string, route: string, after: string | undefined,
  select: () => Promise<Selection | undefined>, authorizeSource: () => Promise<void>): Promise<Page | undefined> {
  const current = await select();
  if (!current?.connector.members) return;
  const { connection, conversation, connector } = current;
  const version = (row: StoredInstallation) => JSON.stringify([row.id, row.platform, row.installation, row.tenant, row.updatedAt, row.credentials]);
  const original = version(connection);
  const scope = [context.workspace, context.actor.id, target, route, original];
  let cursor: string | undefined;
  if (after) {
    const separator = after.indexOf(".");
    const supplied = Buffer.from(after.slice(0, separator));
    cursor = after.slice(separator + 1);
    const expected = Buffer.from(signature(chat.rosterKey(), scope, cursor));
    if (separator < 0 || !cursor || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new WorkspaceError("invalid_input", "Read the current destination members from the first page.");
    }
  }
  async function authorize() {
    await authorizeSource();
    const live = await select();
    if (!live || version(live.connection) !== original || live.conversation !== conversation || live.connector !== connector) {
      throw new WorkspaceError("forbidden", "The destination is no longer available here.");
    }
  }
  async function sameChannel() {
    const result = await chat.sender.ask(connection, connector.describe(conversation), connector.described, authorize);
    return !("kind" in result || "failed" in result) && result.internalRoster === true && !result.sharedOutside &&
      (result.workspace === undefined || result.workspace === knownInstallation(connection));
  }
  try {
    if (!await sameChannel()) return;
    const page = await chat.sender.ask(connection, current.connector.members.list(conversation, cursor), current.connector.members.read, authorize);
    if ("kind" in page || "failed" in page || !await sameChannel()) return;
    await authorize();
    if (!page.next) return { members: page.members };
    if (page.next === cursor || page.next.length > 2000) return;
    return { members: page.members, next: signature(chat.rosterKey(), scope, page.next) + "." + page.next };
  } catch (error) {
    if (isWorkspaceError(error)) return;
    throw error;
  }
}
