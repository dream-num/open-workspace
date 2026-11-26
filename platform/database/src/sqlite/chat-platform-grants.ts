import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import { platformGrantStatements, type PlatformGrantStore } from "../chat-platform-grants.ts";
import { speakerKey } from "../chat-platform-links.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqlitePlatformGrants(database: SqliteDatabase): PlatformGrantRepository {
  const sql = platformGrantStatements(() => "?");
  const setDetails = database.prepare(sql.setDetails);
  const details = database.prepare(sql.details);
  const bindAddress = database.prepare(sql.bindAddress);
  const addressInstallation = database.prepare(sql.addressInstallation);
  const bindLink = database.prepare(sql.bindLink);
  const linkedGrant = database.prepare(sql.linkedGrant);
  const unbindLink = database.prepare(sql.unbindLink);
  const bindDelivery = database.prepare(sql.bindDelivery);
  const deliveryGrant = database.prepare(sql.deliveryGrant);
  const store = repositoryOf<PlatformGrantStore>(database, {
    setDetails: (id, details) => void setDetails.run(JSON.stringify(details), id),
    details(org, id) {
      const row = details.get(org, id) as { grant_details: string | null } | undefined;
      return row?.grant_details ? JSON.parse(row.grant_details) : undefined;
    },
    bindAddress: (hash, id) => void bindAddress.run(id, hash),
    addressInstallation: (org, hash) => (addressInstallation.get(org, hash) as { installation_id: string | null } | undefined)?.installation_id ?? undefined,
    bindLink: (org, speaker, grant) => void bindLink.run(...speakerKey(org, speaker), grant),
    linkedGrant(org, speaker, client) {
      const row = linkedGrant.get(...speakerKey(org, speaker), client) as { account: string; grant: string } | undefined;
      return row && { account: row.account, grant: row.grant };
    },
    unbindLink: (org, speaker) => (unbindLink.all(...speakerKey(org, speaker)) as { grant_id: string }[]).map(row => row.grant_id),
    bindDelivery: (id, delivery, grant) => void bindDelivery.run(grant, id, delivery),
    deliveryGrant: (id, delivery) => (deliveryGrant.get(id, delivery) as { grant_id: string | null } | undefined)?.grant_id ?? undefined,
  }, { joins: true });
  return { ...store, withTransactionReads: read => withTransactionReads(database, read) };
}
