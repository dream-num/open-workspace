import type { PendingMention } from "@open-workspace/core/mention";

/*
 * What the notice after a mention says, without a framework, so that it can be tested without a browser (MN1,
 * decision 0094). The delay itself is the server's: the page only shows what the server holds, counts down to the
 * server's own time, and asks the server to undo. Nothing here tells anyone or keeps a timer that does.
 */

/** Which held mentions an app's notice is about: those of its app, and of one resource where it shows one. */
export interface NoticeScope {
  /** The app the mentions were made in, as the notifications module names it: `chat`, `todos`. */
  app?: string;
  /** The resource the page shows, when the notice is about that one alone. */
  resource?: { type: string; id?: string };
}

export const inScope = (mention: PendingMention, scope: NoticeScope) =>
  (!scope.app || mention.app === scope.app)
  && (!scope.resource || (mention.resource?.type === scope.resource.type && (scope.resource.id === undefined || mention.resource.id === scope.resource.id)));

/** The notice at `now`, by the server's clock: who is still to be told, the soonest first, and in how many seconds. */
export interface Notice {
  mentions: PendingMention[];
  /** Whole seconds until the first of them is told, never less than one while any waits. */
  seconds: number;
}

export function noticeAt(held: readonly PendingMention[], now: number, scope: NoticeScope = {}): Notice | undefined {
  const mentions = held.filter((mention) => inScope(mention, scope) && mention.dueAt > now).sort((left, right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id));
  if (!mentions.length) return undefined;
  return { mentions, seconds: Math.max(1, Math.ceil((mentions[0].dueAt - now) / 1000)) };
}

/** The message and its arguments for a notice: one person by name, several by their number. */
export function noticeText(notice: Notice): { id: "workspace.mention.willNotifyOne" | "workspace.mention.willNotifyMany"; params: Record<string, string | number> } {
  const people = new Map(notice.mentions.map((mention) => [mention.person.id, mention.person.name]));
  return people.size === 1
    ? { id: "workspace.mention.willNotifyOne", params: { name: [...people.values()][0], seconds: notice.seconds } }
    : { id: "workspace.mention.willNotifyMany", params: { count: people.size, seconds: notice.seconds } };
}

/* An app says that something with a mention was just sent or saved, so the notice asks the server what it holds. */
const listeners = new Set<() => void>();
export function mentionMade() { for (const listener of [...listeners]) listener(); }
export function onMentionMade(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
