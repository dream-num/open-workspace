import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import { platformGrantStatements, type PlatformGrantStore } from "../chat-platform-grants.ts";
import { speakerKey } from "../chat-platform-links.ts";
import { itemOf, type ItemRow } from "../sqlite/apps.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqlitePlatformGrants(database: SqliteDatabase): PlatformGrantRepository {
  const sql = platformGrantStatements(() => "?");
  const bindAddress = database.prepare(sql.bindAddress);
  const addressInstallation = database.prepare(sql.addressInstallation);
  const bindLink = database.prepare(sql.bindLink);
  const linkedGrant = database.prepare(sql.linkedGrant);
  const unbindLink = database.prepare(sql.unbindLink);
  const bindDelivery = database.prepare(sql.bindDelivery);
  const deliveryItem = database.prepare(sql.deliveryItem);
  const claimLapseNotice = database.prepare(sql.claimLapseNotice);
  const store = repositoryOf<PlatformGrantStore>(database, {
    bindAddress: (hash, id) => void bindAddress.run(id, hash),
    addressInstallation: (org, hash) => (addressInstallation.get(org, hash) as { installation_id: string | null } | undefined)?.installation_id ?? undefined,
    bindLink: (org, speaker, grant, item) => void bindLink.run(...speakerKey(org, speaker), grant, item),
    linkedGrant(org, speaker, client) {
      const row = linkedGrant.get(...speakerKey(org, speaker), client) as { account: string; grant: string; item: string } | undefined;
      return row && { account: row.account, grant: row.grant, item: row.item };
    },
    unbindLink: (org, speaker) => (unbindLink.all(...speakerKey(org, speaker)) as { grant_id: string }[]).map(row => row.grant_id),
    bindDelivery: (id, delivery, item) => void bindDelivery.run(item, id, delivery),
    deliveryItem(id, delivery) {
      const row = deliveryItem.get(id, delivery) as (ItemRow & { use_task: string | null }) | undefined;
      return row && { ...itemOf(row), receiptTask: row.use_task ?? undefined };
    },
    claimLapseNotice: (id, delivery) => claimLapseNotice.run(id, delivery).changes === 1,
  }, { joins: true });
  return { ...store, withTransactionReads: read => withTransactionReads(database, read) };
}
