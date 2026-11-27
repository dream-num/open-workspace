import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import { platformGrantStatements, type PlatformGrantStore } from "../chat-platform-grants.ts";
import { speakerKey } from "../chat-platform-links.ts";
import { itemOf, type ItemRow } from "../sqlite/apps.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase } from "./database.ts";

export function postgresPlatformGrants(database: PostgresDatabase): PlatformGrantRepository {
  const sql = platformGrantStatements(i => "$" + i);
  const store = repositoryOf<PlatformGrantStore>(database, {
    bindAddress: async (on, hash, id) => void await on.query(sql.bindAddress, [id, hash]),
    addressInstallation: async (on, org, hash) => (await on.query<{ installation_id: string | null }>(sql.addressInstallation, [org, hash])).rows[0]?.installation_id ?? undefined,
    bindLink: async (on, org, speaker, grant, item) => void await on.query(sql.bindLink, [...speakerKey(org, speaker), grant, item]),
    linkedGrant: async (on, org, speaker, client) => (await on.query<{ account: string; grant: string; item: string }>(sql.linkedGrant, [...speakerKey(org, speaker), client])).rows[0],
    unbindLink: async (on, org, speaker) => (await on.query<{ grant_id: string }>(sql.unbindLink, speakerKey(org, speaker))).rows.map(row => row.grant_id),
    bindDelivery: async (on, id, delivery, item) => void await on.query(sql.bindDelivery, [item, id, delivery]),
    async deliveryItem(on, id, delivery) {
      const [row] = (await on.query<ItemRow & { use_task: string | null }>(sql.deliveryItem, [id, delivery])).rows;
      return row && { ...itemOf(row), receiptTask: row.use_task ?? undefined };
    },
    claimLapseNotice: async (on, id, delivery) => (await on.query(sql.claimLapseNotice, [id, delivery])).rowCount === 1,
    choosePost: async (on, id, delivery, at) => (await on.query(sql.choosePost, [at, id, delivery])).rowCount === 1,
    postChosen: async (on, id, delivery) => ((await on.query(sql.postChosen, [id, delivery])).rows[0]?.post_chosen_at ?? null) !== null,
  }, { lock: "chat_platform_installations", joins: true });
  return { ...store, withTransactionReads: read => withTransactionReads(database, read) };
}
