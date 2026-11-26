import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";
import { platformGrantStatements, type PlatformGrantStore } from "../chat-platform-grants.ts";
import { speakerKey } from "../chat-platform-links.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase } from "./database.ts";

export function postgresPlatformGrants(database: PostgresDatabase): PlatformGrantRepository {
  const sql = platformGrantStatements(i => "$" + i);
  const store = repositoryOf<PlatformGrantStore>(database, {
    setDetails: async (on, id, details) => void await on.query(sql.setDetails, [JSON.stringify(details), id]),
    async details(on, org, id) {
      const row = (await on.query<{ grant_details: string | null }>(sql.details, [org, id])).rows[0];
      return row?.grant_details ? JSON.parse(row.grant_details) : undefined;
    },
    bindAddress: async (on, hash, id) => void await on.query(sql.bindAddress, [id, hash]),
    addressInstallation: async (on, org, hash) => (await on.query<{ installation_id: string | null }>(sql.addressInstallation, [org, hash])).rows[0]?.installation_id ?? undefined,
    bindLink: async (on, org, speaker, grant) => void await on.query(sql.bindLink, [...speakerKey(org, speaker), grant]),
    linkedGrant: async (on, org, speaker, client) => (await on.query<{ account: string; grant: string }>(sql.linkedGrant, [...speakerKey(org, speaker), client])).rows[0],
    unbindLink: async (on, org, speaker) => (await on.query<{ grant_id: string }>(sql.unbindLink, speakerKey(org, speaker))).rows.map(row => row.grant_id),
    bindDelivery: async (on, id, delivery, grant) => void await on.query(sql.bindDelivery, [grant, id, delivery]),
    deliveryGrant: async (on, id, delivery) => (await on.query<{ grant_id: string | null }>(sql.deliveryGrant, [id, delivery])).rows[0]?.grant_id ?? undefined,
  }, { lock: "chat_platform_installations", joins: true });
  return { ...store, withTransactionReads: read => withTransactionReads(database, read) };
}
