import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { decodeCursor, encodeCursor } from "@open-workspace/intl/paging";
import {
  buildMailPartAnchor,
  extractMailMessageParagraphs,
  type Mailbox,
  type MailMessage,
  type MailPage,
} from "@open-workspace/mail-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { LinkedSourceAllowed, NativeKnowledgeHit, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import {
  needsProductGrant,
  peopleAtAddresses,
  productMatcher,
  productPassages,
  productRead,
  searchCursor,
  type ProductPassageField,
} from "@open-workspace/server-core/knowledge-query";
import type { AccountAddresses, Memberships } from "@open-workspace/server-core/memberships";
import { mailMessageRevision } from "./anchors.ts";
import type { SearchMessage } from "./providers/backend.ts";
import type { MailRepository } from "./repository.ts";

const type = "mail.message";
type Details = (context: ExecutionContext, mailbox: string, ids: string[]) => Promise<SearchMessage[] | undefined>;

function reference(workspace: string, resource: ResourceRef): [string, string] | undefined {
  if (resource.workspace !== workspace || resource.type !== type || resource.source) return;
  let ref: unknown;
  try { ref = JSON.parse(resource.id); } catch { return; }
  if (Array.isArray(ref) && ref.length === 2 && ref.every(v => typeof v === "string")) return [ref[0], ref[1]];
}

export function mailKnowledge(registry: CapabilityRegistry, repository: MailRepository, verified?: AccountAddresses, members?: Memberships,
  details?: Details): NativeKnowledgeSource {
  async function originals(context: ExecutionContext, mailbox: string, ids: string[], allowed?: LinkedSourceAllowed) {
    // A program must still spend the exact grants for its individual reads.
    if (!details || context.actor.kind !== "person" || needsProductGrant(context)) return;
    const rows = new Map<string, () => Promise<NativeKnowledgeHit[]>>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 20) {
      const admitted: string[] = [];
      for (const message of unique.slice(i, i + 20)) {
        const result = await registry.check("mail.thread.get", { mailbox, message }, context);
        if (!result.refusal) admitted.push(message);
      }
      if (!admitted.length) continue;
      if (allowed && !await allowed("mail", { workspace: context.workspace, type: "mail.mailbox", id: mailbox })) {
        rows.clear();
        return rows;
      }
      try {
        const batch = await details(context, mailbox, admitted);
        if (!batch) return;
        // Keep verified identities local to these originals. The final check reads
        // membership again, even when all messages have the same participants.
        const participants = new Map<string, string[]>();
        for (const row of batch) {
          if (admitted.includes(row.id)) rows.set(row.id, () => passages(context, mailbox, row, participants));
        }
      } catch (error) {
        if (isWorkspaceError(error) && ["forbidden", "unauthenticated", "not_found", "not_enabled", "not_configured"].includes(error.code)) {
          rows.clear();
          return rows;
        }
        throw error;
      }
    }
    return rows;
  }

  async function current(context: ExecutionContext, mailbox: string, message: string) {
    const thread = await productRead<{ messages: MailMessage[] }>(registry, context, "mail.thread.get", { mailbox, message });
    return passages(context, mailbox, thread?.messages.find(item => item.id === message));
  }
  async function passages(context: ExecutionContext, mailbox: string, row?: SearchMessage, participants?: Map<string, string[]>) {
    if (!row || row.folders.some(folder => ["trash", "spam", "junk"].includes(folder))) return [];
    const message = row.id;
    const bcc = row.folders.includes("sent") ? row.bcc : [];
    const addresses = [...new Set([row.from, ...row.to, ...row.cc, ...bcc].map(input => (/<([^<>]+)>/.exec(input)?.[1] ?? input).trim().toLowerCase()))];
    const key = JSON.stringify(addresses);
    const people = participants?.get(key) ?? await peopleAtAddresses(context.workspace, addresses, verified, members);
    participants?.set(key, people);
    const revision = mailMessageRevision(row);
    const { parts, paragraphs } = extractMailMessageParagraphs(row);
    const fields: ProductPassageField[] = [
      ["subject", row.subject],
      ["sender", row.from],
      ["recipients", [...row.to, ...row.cc].join(", ")],
    ];
    for (const paragraph of paragraphs) {
      const partText = parts.get(paragraph.mimePart) ?? paragraph.text;
      fields.push([
        `part:${paragraph.mimePart}:${paragraph.index}`,
        paragraph.text,
        ({ start, text }) => (start === 0 && text === paragraph.text
          ? {
              kind: "mailPart",
              mailboxId: mailbox,
              messageId: message,
              mimePart: paragraph.mimePart,
              startOffset: paragraph.startOffset,
              quote: paragraph.quote,
            }
          : buildMailPartAnchor({
              mailboxId: mailbox,
              messageId: message,
              mimePart: paragraph.mimePart,
              partText,
              startOffset: paragraph.startOffset + start,
              text,
            })),
      ]);
    }
    return productPassages({ context, type, id: JSON.stringify([mailbox, message]), revision, at: row.receivedAt,
      places: [{ type: "mail.mailbox", id: mailbox }], href: `#/mail/${encodeURIComponent(mailbox)}/all/${encodeURIComponent(message)}`, people,
      fields });
  }
  return {
    module: "mail", placeTypes: ["mail.mailbox"],
    // A mailbox search has no indexed copy. Mixed queries still include the workspace replicas.
    route: input => input.module === "mail" || input.type === type || input.place?.type === "mail.mailbox" ? "native" : "both",
    indexingPlace: { type: "mail.mailbox", async ancestors(place) {
      if (place.source || place.id !== place.id.trim().toLowerCase()) return;
      if (await repository.sharedMailbox(place.workspace, place.id)) return [];
      const bindings = await repository.bindings(place.workspace);
      if (bindings.some(row => row.address === place.id && row.kind !== "organization-sender")) return [];
    } },
    async search(context, input, allowed) {
      if ((input.field && input.field !== "body") || (input.place && (input.place.workspace !== context.workspace || input.place.type !== "mail.mailbox"))) return { hits: [] };
      if (input.from !== undefined && input.to !== undefined && input.from >= input.to) return { hits: [] };
      const mail = await productRead<{ mailboxes: Mailbox[] }>(registry, context, "mail.mailbox.list", {});
      const boxes = (mail?.mailboxes ?? []).filter(box => box.rights.read && (!input.place || box.address === input.place.id)).map(box => box.address).sort();
      const order = searchCursor(context, type, input), limit = input.limit ?? 20;
      const matches = productMatcher(input);
      const [box, position, fragment] = input.cursor ? decodeCursor(order, input.cursor) : ["", 0, 0];
      if (typeof box !== "string" || typeof position !== "number" || typeof fragment !== "number" || !Number.isSafeInteger(position) || !Number.isSafeInteger(fragment) || position < 0 || fragment < 0)
        throw new WorkspaceError("invalid_input", "Use the next cursor returned by this mail search.");
      const hits: NativeKnowledgeHit[] = [];
      let probed = false;
      for (const mailbox of boxes.filter(address => address >= box)) {
        const native = details && context.actor.kind === "person" && !needsProductGrant(context) &&
          mail?.mailboxes.some(box => box.address === mailbox && box.provider === "native");
        let at = mailbox === box ? position : 0, skip = mailbox === box ? fragment : 0;
        for (;;) {
          if (allowed && !await allowed("mail", { workspace: context.workspace, type: "mail.mailbox", id: mailbox })) break;
          // A full page needs only one more match to prove the cursor. Resume normal
          // batches if that first candidate fails the live filters.
          const lookahead = native && hits.length === limit && !probed;
          if (lookahead) probed = true;
          const page = await productRead<MailPage>(registry, context, "mail.message.search", { mailbox, folder: "all", text: input.query.slice(0, 1000),
            ...(input.from !== undefined && { after: input.from }), ...(input.to !== undefined && { before: input.to }), limit: lookahead ? 1 : 20, position: at });
          if (!page?.messages.length) break;
          const batch = native ? await originals(context, mailbox, page.messages.map(message => message.id), allowed) : undefined;
          for (const message of page.messages) {
            const found = batch ? await batch.get(message.id)?.() ?? [] : await current(context, mailbox, message.id);
            const parts = found.filter(matches);
            for (let i = skip; i < parts.length; i++) {
              if (hits.length === limit) return { hits, nextCursor: encodeCursor(order, [mailbox, at, i]) };
              hits.push(parts[i]);
            }
            skip = 0; at++;
          }
          if (at >= page.total) break;
        }
      }
      return { hits };
    },
    async getMany(context, refs, allowed) {
      const inputs = refs.map(ref => reference(context.workspace, ref.resource));
      const mailbox = inputs[0]?.[0];
      if (!mailbox || !inputs.every(input => input?.[0] === mailbox)) return;
      const ids = inputs.map(input => input![1]);
      const batch = await originals(context, mailbox, ids, allowed);
      if (!batch) return;
      const hits = new Map<string, NativeKnowledgeHit>();
      const messages = new Map<string, NativeKnowledgeHit[]>();
      for (const [id, read] of batch) messages.set(id, await read());
      refs.forEach(({ id, key }, i) => {
        const hit = messages.get(ids[i])?.find(hit => hit.key === key);
        if (hit) hits.set(id, hit);
      });
      return hits;
    },
    async get(context, resource, key, allowed) {
      const ref = reference(context.workspace, resource);
      if (!ref) return;
      if (allowed && !await allowed("mail", { workspace: context.workspace, type: "mail.mailbox", id: ref[0] })) return;
      return (await current(context, ref[0], ref[1])).find(hit => hit.key === key);
    },
  };
}
