/**
 * RT1 benchmark preload. Keep pg-pool admission, expiry and connection limits.
 * Only the wire client changes. Load in an isolated test process before opening
 * a database. Never accept a binding path from a workspace or an HTTP request.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import pg from "pg";

interface Lease {
  open(url: string): Promise<string>;
  execute(sql: string, values: (string | string[] | null)[], prepared: boolean): Promise<string>;
  finish(sql: string, values: (string | string[] | null)[]): Promise<string>;
  atomic(start: string, text: string, values: (string | string[] | null)[]): Promise<string>;
  close(): Promise<string>;
}
interface Transport { pgLease(): Lease }
type Parse = (text: string) => unknown;
interface Settings { connectionString: string; types: { getTypeParser(oid: number): Parse } }

const require = createRequire(import.meta.url);
const { prepareValue } = require("pg/lib/utils") as { prepareValue(value: unknown): string | Buffer | null };

function parameter(value: unknown): string | string[] | null {
  // Let the native worker encode text vectors in a single pass. Other pg
  // types, including mixed arrays and binary parameters, keep pg semantics.
  if (Array.isArray(value) && value.every(entry => typeof entry === "string")) return value;
  if (typeof value === "string" || value === null) return value;
  const text = prepareValue(value);
  return Buffer.isBuffer(text) ? "\\x" + text.toString("hex") : text;
}

// pg returns every result of a compound command, including the BEGIN before a
// lock. Preserve the workspace's int8 parser and the driver's own array parsing.
function unpack(text: string, types: Settings["types"]) {
  const results = [];
  const fields = text.split("\0");
  let at = 0;
  while (at < fields.length - 1) {
    const count = Number(fields[at++]);
    const width = Number(fields[at++]);
    const command = fields[at++].split(" ", 1)[0];
    const affected = fields[at++];
    const keys: string[] = [], parsers: (Parse | undefined)[] = [];
    for (let i = 0; i < width; i++) {
      keys.push(fields[at++]);
      const oid = Number(fields[at++]);
      parsers.push(oid === 25 || oid === 1043 ? undefined : types.getTypeParser(oid));
    }
    const rows = [];
    for (let i = 0; i < count; i++) {
      const row: Record<string, unknown> = {};
      for (let j = 0; j < width; j++) {
        const cell = fields[at++];
        const parser = parsers[j];
        const value = cell ? cell.slice(1) : null;
        row[keys[j]] = value === null || !parser ? value : parser(value);
      }
      rows.push(row);
    }
    results.push({ command, rows, rowCount: affected ? Number(affected) : null });
  }
  return results.length === 1 ? results[0] : results;
}

function failure(reason: unknown) {
  const code = reason instanceof Error && /^[0-9A-Z]{5}$/.test(reason.message) ? reason.message : "XX000";
  return Object.assign(new Error("Native PostgreSQL operation failed (" + code + ")"), { code });
}

export const transportCounts = { opened: 0, statements: 0, parameters: 0, commits: 0, atomic: 0, projected: 0 };

export function transportClient(binding: Transport, prepared: boolean) {
  return class NativeClient extends EventEmitter {
    _queryable = false;
    _ending = false;
    private lease = binding.pgLease();
    private options: Settings;
    private tail: Promise<void> = Promise.resolve();

    constructor(options: Settings) {
      super();
      this.options = options;
    }
    isConnected() { return this._queryable; }
    connect(done: (error?: Error) => void) {
      this.tail = this.lease.open(this.options.connectionString).then(() => {
        transportCounts.opened++;
        this._queryable = true;
        done();
      }, error => done(failure(error)));
    }
    query(sql: string, values?: unknown[], done?: (error?: Error, result?: unknown) => void) {
      // A transaction can issue concurrent promises. A mutex alone cannot
      // preserve submission order when libuv runs tasks on different threads.
      const result = this.tail.then(async () => {
        if (!this._queryable) throw new Error("08006");
        if (typeof sql !== "string") throw new Error("0A000");
        transportCounts.statements++;
        transportCounts.parameters += values?.length ?? 0;
        if (sql === "COMMIT") transportCounts.commits++;
        return unpack(await this.lease.execute(sql, values?.map(parameter) ?? [], prepared), this.options.types);
      }).catch(error => {
        const reason = failure(error);
        if (reason.code.startsWith("08")) this._queryable = false;
        throw reason;
      });
      this.tail = result.then(() => {}, () => {});
      if (done) void result.then(rows => done(undefined, rows), done);
      return result;
    }
    async nativeBatch(locks: string, text: string, values: unknown[]) {
      await this.tail;
      const start = `BEGIN ISOLATION LEVEL READ COMMITTED; ${locks} WHERE current_setting('transaction_read_only') = 'off'`;
      const packed = await this.lease.atomic(start, text, values.map(parameter)).catch(error => { throw failure(error); });
      transportCounts.atomic++;
      transportCounts.commits++;
      transportCounts.statements += 3;
      const result = unpack(packed, this.options.types);
      if (Array.isArray(result)) throw new Error("Unexpected compound batch result.");
      return result.rows;
    }
    async nativeFinish(sql: string, values: unknown[]) {
      await this.tail;
      const packed = await this.lease.finish(sql, values.map(parameter)).catch(error => { throw failure(error); });
      transportCounts.projected++;
      transportCounts.commits++;
      transportCounts.statements += 2;
      const result = unpack(packed, this.options.types);
      if (Array.isArray(result)) throw new Error("Unexpected compound projection result.");
      return result.rows;
    }
    end(done?: () => void) {
      this._ending = true;
      return this.tail.then(() => this.lease.close()).finally(() => {
        this._queryable = false;
        this.emit("end");
        done?.();
      });
    }
  };
}

// The test harness owns its pool factory. Ordinary server startup never imports
// this file. Leave the fixture's independent admin and migration tools untouched.
const projectedReads = process.env.WORKSPACE_TEST_PG_READS === "1";
const lanes = Number(process.env.WORKSPACE_TEST_PG_LANES ?? "0");
if (![0, 1, 2, 4].includes(lanes)) throw new Error("Unsupported test writer count.");
const path = process.env.WORKSPACE_TEST_PG_NATIVE;
if (!path && process.env.WORKSPACE_TEST_PG_PROJECTION === "1") {
  pg.Pool = class extends pg.Pool {
    readonly projectedReads = projectedReads;
    readonly projectionLanes = lanes;
    readonly projectedWrites = true;
  };
}
if (path) {
  const Client = transportClient(require(path), process.env.CHAT_PG_PREPARED === "1");
  const Base = pg.Pool;
  pg.Pool = class extends Base {
    readonly projectedReads = projectedReads;
    readonly projectionLanes = lanes;
    readonly projectedWrites = true;
    async nativeBatch(locks: string, text: string, values: unknown[]) {
      const client = await this.connect();
      let discard = false;
      try {
        const lease = client as unknown as InstanceType<typeof Client>;
        return await lease.nativeBatch(locks, text, values);
      } catch (error) {
        discard = true;
        throw error;
      } finally {
        client.release(discard);
      }
    }
    constructor(options?: pg.PoolConfig) {
      // pg-pool passes its settings to the client constructor even though
      // the declaration only describes the built-in no-argument constructor.
      super(options?.types && options.connectionString
        ? { ...options, Client: Client as unknown as pg.PoolConfig["Client"] } : options);
    }
  };
}
