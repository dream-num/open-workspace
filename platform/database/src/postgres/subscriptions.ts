import { ownerKey, type SubscriptionRepository } from "@open-workspace/server-core/subscriptions/repository";
import {
  deliveryColumns, deliveryRow, deliveryValues, patchColumns, subscriptionColumns, subscriptionRow, subscriptionValues, type DeliveryRow, type SubscriptionRow,
} from "../schema/subscriptions.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/* Outside subscriptions in PostgreSQL (schema/subscriptions.ts), with SQLite's rules. Joins a transaction it is called in. */

const placeholders = (count: number) => Array.from({ length: count }, (_, index) => `$${index + 1}`).join(", ");

export function postgresSubscriptions(database: PostgresDatabase): SubscriptionRepository {
  const rows = async (on: Queryable, text: string, values: unknown[]) => (await on.query<SubscriptionRow>(text, values)).rows.map(subscriptionRow);
  const one = async (on: Queryable, id: string) => (await rows(on, "SELECT * FROM subscriptions WHERE id = $1", [id]))[0];
  return repositoryOf<SubscriptionRepository>(database, {
    async add(on, record) {
      await on.query(`INSERT INTO subscriptions (${subscriptionColumns}) VALUES (${placeholders(20)})`, subscriptionValues(record, ownerKey(record.owner)));
    },
    get: (on, id) => one(on, id),
    list(on, { workspace, owner, kind, state, before, limit }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const add = (clause: (at: string) => string, value: unknown) => { values.push(value); where.push(clause(`$${values.length}`)); };
      if (owner) add((at) => `owner_key = ${at}`, owner);
      if (kind) add((at) => `kind = ${at}`, kind);
      if (state) add((at) => `state = ${at}`, state);
      if (before !== undefined) add((at) => `(created_at, id) < (SELECT created_at, id FROM subscriptions WHERE id = ${at})`, before);
      values.push(limit);
      return rows(on, `SELECT * FROM subscriptions WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`, values);
    },
    active: (on, workspace) => rows(on, "SELECT * FROM subscriptions WHERE workspace_id = $1 AND state = 'active' ORDER BY created_at DESC, id DESC", [workspace]),
    byResource: async (on, workspace, kind, resource) =>
      (await rows(on, "SELECT * FROM subscriptions WHERE workspace_id = $1 AND kind = $2 AND resource_type = $3 AND resource_id = $4 LIMIT 1", [workspace, kind, resource.type, resource.id]))[0],
    count: async (on, workspace, owner, kind) =>
      (await on.query<{ n: number }>("SELECT COUNT(*)::integer AS n FROM subscriptions WHERE workspace_id = $1 AND owner_key = $2 AND kind = $3", [workspace, owner, kind])).rows[0].n,
    async change(on, id, patch) {
      const columns = patchColumns(patch);
      if (columns.length) {
        await on.query(`UPDATE subscriptions SET ${columns.map(([column], index) => `${column} = $${index + 1}`).join(", ")} WHERE id = $${columns.length + 1}`,
          [...columns.map(([, value]) => value), id]);
      }
      return one(on, id);
    },
    async attempted(on, id, { delivered, at }) {
      await on.query(delivered
        ? "UPDATE subscriptions SET failures = 0, delivered_at = $1 WHERE id = $2"
        : "UPDATE subscriptions SET failures = failures + 1, failed_at = $1 WHERE id = $2", [at, id]);
      return one(on, id);
    },
    async remove(on, id) {
      await on.query("DELETE FROM subscription_deliveries WHERE subscription_id = $1", [id]);
      await on.query("DELETE FROM subscriptions WHERE id = $1", [id]);
    },
    async addDelivery(on, delivery) {
      await on.query(`INSERT INTO subscription_deliveries (${deliveryColumns}) VALUES (${placeholders(13)})`, deliveryValues(delivery));
    },
    async deliveries(on, { subscription, before, limit }) {
      const values: unknown[] = [subscription];
      let after = "";
      if (before !== undefined) { values.push(before); after = `AND seq < COALESCE((SELECT seq FROM subscription_deliveries WHERE id = $${values.length}), 0)`; }
      values.push(limit);
      return (await on.query<DeliveryRow>(`SELECT * FROM subscription_deliveries WHERE subscription_id = $1 ${after} ORDER BY seq DESC LIMIT $${values.length}`, values)).rows.map(deliveryRow);
    },
    async purge(on, before) {
      await on.query("DELETE FROM subscription_deliveries WHERE at < $1", [before]);
      await on.query("DELETE FROM subscriptions WHERE kind = 'callback' AND state = 'ended' AND updated_at < $1", [before]);
    },
  }, { lock: "subscriptions", joins: true });
}
