import type { ChatRepository, ConversationDetails, UnreadCounts } from "@open-workspace/chat-server/repository";
import { hasVisibleThreads, lastPreview, messageRow, providerEventRow, readRow, unreadColumns, unreadTables } from "../schema/chat.ts";
import { primaryBatch } from "./credential-reads.ts";
import type { Queryable } from "./database.ts";

type Activity = { details: Map<string, ConversationDetails>; unread: UnreadCounts[] };
type Request = { user: string; ids: readonly string[]; at: number };

/** The batch lives on one primary only until SQL starts. Joining the members
 * again here keeps the floor, marker and counts on one committed snapshot. */
export function activityReader(primary: Queryable) {
  const collect = primaryBatch(primary, async (on, workspace, requests: Request[]) => {
    const results = new Map<Request, Activity>();
    const people: string[] = [], rooms: string[] = [], times: number[] = [], ordinals: number[] = [];
    for (const [index, request] of requests.entries()) {
      results.set(request, { details: new Map(), unread: [] });
      for (const room of new Set(request.ids)) {
        people.push(request.user);
        rooms.push(room);
        times.push(request.at);
        ordinals.push(index);
      }
    }
    if (!rooms.length) return results;
    const { rows } = await on.query(`SELECT asked.ordinal, cm.conversation_id, to_json(main_read) AS marker,
        to_json(preview) AS preview, ${hasVisibleThreads("asked.at")} AS has_threads, ${unreadColumns("asked.at")}
      ${unreadTables}
      JOIN unnest($2::text[], $3::text[], $4::bigint[], $5::integer[]) AS asked(person, room, at, ordinal)
        ON cm.user_id = asked.person AND cm.conversation_id = asked.room
      LEFT JOIN chat_messages preview ON preview.workspace_id = cm.workspace_id AND preview.id = (${lastPreview("asked.at")})
      WHERE cm.workspace_id = $1 AND cm.state = 'active'`, [workspace, people, rooms, times, ordinals]);
    for (const row of rows) {
      const result = results.get(requests[row.ordinal])!;
      const conversation = String(row.conversation_id);
      const detail: ConversationDetails = { members: [] };
      if (row.has_threads) detail.hasThreads = true;
      if (row.marker) detail.read = readRow(row.marker);
      if (row.preview) detail.last = messageRow(row.preview);
      result.details.set(conversation, detail);
      result.unread.push({ conversation, unread: Number(row.unread), mentions: Number(row.mentions), threadUnread: Number(row.thread_unread) });
    }
    return results;
  });
  return async (on: Queryable, workspace: string, user: string, ids: readonly string[], at: number) => {
    const request = { user, ids, at };
    return (await collect(on, workspace, request)).get(request)!;
  };
}

/** Previews and timeline pages overlap even when the two lists differ.
 * Deduplicate by immutable event id within a workspace, then check the
 * expected room for every caller before decoding a private copy. */
export function providerReader(primary: Queryable) {
  const collect = primaryBatch(primary, async (on, workspace, groups: string[][]) => {
    const ids = [...new Set(groups.flat())];
    const { rows } = await on.query(`SELECT * FROM chat_provider_events
      WHERE workspace_id = $1 AND redacted_at IS NULL AND event_id = ANY($2::text[])`, [workspace, ids]);
    return new Map(rows.map(row => [String(row.event_id), row]));
  });
  async function read(on: Queryable, workspace: string, ids: string[], accepts: (event: string, room: string) => boolean) {
    const found = [];
    for (let start = 0; start < ids.length; start += 500) {
      const batch = ids.slice(start, start + 500);
      const rows = await collect(on, workspace, batch);
      for (const id of batch) {
        const row = rows.get(id);
        if (row && accepts(id, row.room_id)) found.push(providerEventRow(row));
      }
    }
    return found;
  }
  return {
    providerEventsByIds(on: Queryable, workspace: string, room: string | string[], ids: string[]) {
      const rooms = new Set(typeof room === "string" ? [room] : room);
      return read(on, workspace, [...new Set(ids)], (_, id) => rooms.has(id));
    },
    providerPreviews(on: Queryable, workspace: string, events: ReadonlyMap<string, string>) {
      return read(on, workspace, [...events.keys()], (id, room) => events.get(id) === room);
    },
  };
}

/** A main timeline often has many readers at the same cursor. Seek once
 * from the strictest common lower bound and never cross a reader's expiry.
 * If expiry shortened a full page, repeat that reader's own exact seek. */
export function timelineReader(primary: Queryable, seek: (on: Queryable, ...input: Parameters<ChatRepository["timeline"]>) => ReturnType<ChatRepository["timeline"]>) {
  type Page = Parameters<ChatRepository["timeline"]>[2];
  const collect = primaryBatch(primary, async (on, partition, times: number[]) => {
    const [workspace, room, from, limit] = JSON.parse(partition) as [string, string, number, number];
    return seek(on, workspace, room, { thread: "", from, limit, order: "asc", now: Math.min(...times) });
  });
  return async (on: Queryable, workspace: string, conversation: string, query: Page) => {
    const { thread, order, after, before, now, author, limit } = query;
    if (on !== primary || thread || order !== "asc" || after === undefined || before !== undefined ||
        author !== undefined || now === undefined || !Number.isSafeInteger(after + 1)) return seek(on, workspace, conversation, query);
    const from = Math.max(query.from, after + 1);
    const rows = await collect(on, JSON.stringify([workspace, conversation, from, limit]), now);
    const visible = rows.filter(row => row.expiresAt === undefined || row.expiresAt > now);
    if (visible.length < rows.length && rows.length === limit) return seek(on, workspace, conversation, query);
    return structuredClone(visible);
  };
}
