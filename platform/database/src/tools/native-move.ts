import { existsSync, lstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import * as postgresSDK from "@univerjs-pro/collaboration-database-postgres";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { SQLiteWorktreeDatabaseAdapter } from "@univerjs-pro/collaboration-worktree-database-sqlite";
import type { PoolClient } from "pg";
import { univerPrefix, type CollaborationObjects } from "../objects.ts";
import { postgresCollaboration } from "../postgres/collaboration.ts";
import type { PostgresDatabase } from "../postgres/database.ts";

type StoreBlock = (unit: string, block: string, payload: Uint8Array) => Promise<void>;
type Transfer = (options: {
  source: DatabaseSync; target: PoolClient; worktrees: SQLiteWorktreeDatabaseAdapter;
  verifyFile(file: string, key: string, size: number): Promise<void>; storeSheetBlock?: StoreBlock;
}) => Promise<void>;

// The installed release remains usable while deployments qualify the SDK's native transfer in a private build.
const inspect: ((source: DatabaseSync) => void) | undefined = Reflect.get(postgresSDK, "inspectSQLiteCollaboration");
const transfer: Transfer | undefined = Reflect.get(postgresSDK, "transferSQLiteCollaboration");

export type NativeMove = { state: "empty" | "transfer" } | { state: "refused"; reason: string };

export function inspectNativeMove(directory: string): NativeMove {
  const filename = resolve(directory, "collaboration.sqlite");
  let sdk: DatabaseSync | undefined;
  try {
    if (!lstatSync(filename, { throwIfNoEntry: false })) return { state: "empty" };
    sdk = new DatabaseSync(filename, { readOnly: true });
    sdk.exec("BEGIN");
    const tables = sdk.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name <> 'collaboration_schema_versions' ORDER BY name").all();
    const units = tables.some(table => table.name === "collaboration_units") ? Number(sdk.prepare("SELECT COUNT(*) AS units FROM collaboration_units").get()?.units) : 0;
    const populated = units || tables.some(table => sdk!.prepare('SELECT 1 FROM "' + String(table.name).replaceAll('"', '""') + '" LIMIT 1').get());
    if (!populated) return { state: "empty" };
    if (inspect && transfer) {
      inspect(sdk);
      return { state: "transfer" };
    }
    const reason = units ? `The Univer Server SDK keeps ${units} collaborative document${units === 1 ? "" : "s"} here, which this command cannot move yet.`
      : "The local Office collaboration store contains SDK data that cannot be moved to PostgreSQL.";
    return { state: "refused", reason: reason + " Keep this installation on SQLite with a verified backup." };
  } catch {
    return { state: "refused", reason: "The local Office collaboration store could not be inspected. Verify the SQLite backup before converting this installation." };
  } finally {
    sdk?.close();
  }
}

async function verifyFile(directory: string, objects: CollaborationObjects | undefined, file: string, key: string, size: number) {
  if (objects) {
    const prefix = univerPrefix(objects, "files");
    const expected = prefix + "/" + file;
    if (key !== file && key !== expected) throw new Error("The SDK attachment references a different object location.");
    const { ContentLength } = await objects.client.send(new HeadObjectCommand({ Bucket: objects.bucket, Key: expected }));
    if (ContentLength !== size) throw new Error("The SDK attachment size differs in the object store.");
  } else {
    const files = resolve(directory, "files");
    if (!existsSync(files) || key !== file) throw new Error("The SDK attachment is missing from the local file store. Use the deployment's object store when its files are external.");
    const store = new LocalFileBlobStore({ directory: files });
    try {
      const stream = await store.open(key, { userID: "", customData: {}, request: { fileID: file } });
      let bytes = 0;
      for await (const chunk of stream) bytes += chunk.byteLength;
      if (bytes !== size) throw new Error("The local SDK attachment size differs from its record.");
    } finally { await store.dispose(); }
  }
}

export async function prepareNativeMove(directory: string, database: PostgresDatabase, objects?: CollaborationObjects) {
  if (!transfer) throw new Error("The installed Univer Server SDK cannot transfer this store.");
  const copy = await mkdtemp(resolve(tmpdir(), "workspace-office-transfer-"));
  let source: DatabaseSync | undefined;
  let worktrees: SQLiteWorktreeDatabaseAdapter | undefined;
  const close = async () => {
    try { await worktrees?.dispose(); } finally {
      try { source?.close(); } finally { await rm(copy, { recursive: true, force: true }); }
    }
  };
  try {
    const filename = resolve(copy, "collaboration.sqlite");
    const original = new DatabaseSync(resolve(directory, "collaboration.sqlite"), { readOnly: true });
    try { await backup(original, filename); } finally { original.close(); }
    // Open the Worktree codec on the private copy. It can initialize its component without touching the source.
    worktrees = new SQLiteWorktreeDatabaseAdapter({ filename });
    source = new DatabaseSync(filename, { readOnly: true });
    source.exec("BEGIN");
    const native = await postgresCollaboration(database, objects);
    const storeBlock: StoreBlock | undefined = Reflect.get(native.database, "storeTransferredSheetBlock");
    const snapshot = source, reader = worktrees;
    return {
      run: (target: PoolClient) => transfer({
        source: snapshot, worktrees: reader, target,
        verifyFile: (file, key, size) => verifyFile(directory, objects, file, key, size),
        ...(storeBlock && { storeSheetBlock: storeBlock.bind(native.database) }),
      }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
