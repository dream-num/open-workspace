import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { decodeCursor, encodeCursor } from "@open-workspace/intl/paging";
import {
  buildMailPartAnchor,
  extractMailMessageParagraphs,
  type Mailbox,
  type MailMessage,
  type MailPage,
} from "@open-workspace/mail-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { NativeKnowledgeHit, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import {
  peopleAtAddresses,
  productMatcher,
  productPassages,
  productRead,
  searchCursor,
  type ProductPassageField,
} from "@open-workspace/server-core/knowledge-query";
import type { AccountAddresses, Memberships } from "@open-workspace/server-core/memberships";
import { mailMessageRevision } from "./anchors.ts";
import type { MailRepository } from "./repository.ts";

const type = "mail.message";
export function mailKnowledge(registry: CapabilityRegistry, repository: MailRepository, verified?: AccountAddresses, members?: Memberships): NativeKnowledgeSource {
  async function current(context: ExecutionContext, mailbox: string, message: string) {
    const thread = await productRead<{ messages: MailMessage[] }>(registry, context, "mail.thread.get", { mailbox, message });
    const row = thread?.messages.find(item => item.id === message);
    if (!row || row.folders.some(folder => ["trash", "spam", "junk"].includes(folder))) return [];
    const bcc = row.folders.includes("sent") ? row.bcc : [];
    const addresses = [...new Set([row.from, ...row.to, ...row.cc, ...bcc].map(input => (/<([^<>]+)>/.exec(input)?.[1] ?? input).trim().toLowerCase()))];
    const people = await peopleAtAddresses(context.workspace, addresses, verified, members);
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
      for (const mailbox of boxes.filter(address => address >= box)) {
        let at = mailbox === box ? position : 0, skip = mailbox === box ? fragment : 0;
        for (;;) {
          if (allowed && !await allowed("mail", { workspace: context.workspace, type: "mail.mailbox", id: mailbox })) break;
          const page = await productRead<MailPage>(registry, context, "mail.message.search", { mailbox, folder: "all", text: input.query.slice(0, 1000),
            ...(input.from !== undefined && { after: input.from }), ...(input.to !== undefined && { before: input.to }), limit: 20, position: at });
          if (!page?.messages.length) break;
          for (const message of page.messages) {
            const parts = (await current(context, mailbox, message.id)).filter(matches);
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
    async get(context, resource, key, allowed) {
      if (resource.workspace !== context.workspace || resource.type !== type) return;
      let ref: unknown;
      try { ref = JSON.parse(resource.id); } catch { return; }
      if (!Array.isArray(ref) || ref.length !== 2 || !ref.every(v => typeof v === "string")) return;
      if (allowed && !await allowed("mail", { workspace: context.workspace, type: "mail.mailbox", id: ref[0] })) return;
      return (await current(context, ref[0], ref[1])).find(hit => hit.key === key);
    },
  };
}
