import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { openDatabase } from "../sqlite/database.ts";

const database = openDatabase(process.argv[2], []);
try {
  database.exec("BEGIN IMMEDIATE");
  const release = once(process, "message");
  process.send!("locked");
  const [holdMs] = await release;
  await wait(Number(holdMs));
  database.exec("COMMIT");
} finally {
  database.close();
  process.disconnect!();
}
