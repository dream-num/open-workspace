import { ownerKey, type SubscriptionRepository } from "@open-workspace/server-core/subscriptions/repository";
import {
  deliveryColumns, deliveryRow, deliveryValues, patchColumns, subscriptionColumns, subscriptionRow, subscriptionValues, type DeliveryRow, type SubscriptionRow,
} from "../schema/subscriptions.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/* Outside subscriptions in SQLite (schema/subscriptions.ts). Joins a transaction it is called in, as the outbox does. */
export function sqliteSubscriptions(database: SqliteDatabase): SubscriptionRepository {
  const sql = (text: string) => database.prepare(text);
  const add = sql(`INSERT INTO subscriptions (${subscriptionColumns}) VALUES (${subscriptionColumns.split(",").map(() => "?").join(", ")})`);
  const get = sql("SELECT * FROM subscriptions WHERE id = ?");
  const active = sql("SELECT * FROM subscriptions WHERE workspace_id = ? AND state = 'active' ORDER BY created_at DESC, id DESC");
  const byResource = sql("SELECT * FROM subscriptions WHERE workspace_id = ? AND kind = ? AND resource_type = ? AND resource_id = ? LIMIT 1");
  const count = sql("SELECT COUNT(*) AS n FROM subscriptions WHERE workspace_id = ? AND owner_key = ? AND kind = ?");
  const succeeded = sql("UPDATE subscriptions SET failures = 0, delivered_at = ? WHERE id = ?");
  const failed = sql("UPDATE subscriptions SET failures = failures + 1, failed_at = ? WHERE id = ?");
  const addDelivery = sql(`INSERT INTO subscription_deliveries (${deliveryColumns}) VALUES (${deliveryColumns.split(",").map(() => "?").join(", ")})`);
  const one = (row: unknown) => row ? subscriptionRow(row as SubscriptionRow) : undefined;
  return repositoryOf<SubscriptionRepository>(database, {
    add: (record) => void add.run(...subscriptionValues(record, ownerKey(record.owner))),
    get: (id) => one(get.get(id)),
    list: ({ workspace, owner, kind, state, before, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (owner) { where.push("owner_key = ?"); values.push(owner); }
      if (kind) { where.push("kind = ?"); values.push(kind); }
      if (state) { where.push("state = ?"); values.push(state); }
      if (before !== undefined) {
        where.push("(created_at, id) < (SELECT created_at, id FROM subscriptions WHERE id = ?)");
        values.push(before);
      }
      return (sql(`SELECT * FROM subscriptions WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...values, limit) as SubscriptionRow[]).map(subscriptionRow);
    },
    active: (workspace) => (active.all(workspace) as SubscriptionRow[]).map(subscriptionRow),
    byResource: (workspace, kind, resource) => one(byResource.get(workspace, kind, resource.type, resource.id)),
    count: (workspace, owner, kind) => (count.get(workspace, owner, kind) as { n: number }).n,
    change: (id, patch) => {
      const columns = patchColumns(patch);
      if (columns.length) sql(`UPDATE subscriptions SET ${columns.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`).run(...columns.map(([, value]) => value), id);
      return one(get.get(id));
    },
    attempted: (id, { delivered, at }) => {
      (delivered ? succeeded : failed).run(at, id);
      return one(get.get(id));
    },
    remove: (id) => {
      sql("DELETE FROM subscription_deliveries WHERE subscription_id = ?").run(id);
      sql("DELETE FROM subscriptions WHERE id = ?").run(id);
    },
    addDelivery: (delivery) => void addDelivery.run(...deliveryValues(delivery)),
    deliveries: ({ subscription, before, limit }) => {
      const after = before === undefined ? "" : "AND seq < COALESCE((SELECT seq FROM subscription_deliveries WHERE id = ?), 0)";
      return (sql(`SELECT * FROM subscription_deliveries WHERE subscription_id = ? ${after} ORDER BY seq DESC LIMIT ?`)
        .all(...[subscription, ...(before === undefined ? [] : [before]), limit]) as DeliveryRow[]).map(deliveryRow);
    },
    purge: (before) => {
      sql("DELETE FROM subscription_deliveries WHERE at < ?").run(before);
      sql("DELETE FROM subscriptions WHERE kind = 'callback' AND state = 'ended' AND updated_at < ?").run(before);
    },
  }, { joins: true });
}
