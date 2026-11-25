import { Worker } from "node:worker_threads";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MAIL_ATTACHMENTS_LIMIT } from "@open-workspace/mail-contracts";
import type { MsgAnswer, MsgFile } from "./msg-worker.ts";

/*
 * An Outlook .msg attached to a message, read in place (E4; MAIL-040). The file is the sender's and is not trusted:
 * it is read in a worker thread with a time and a heap of its own (msg-worker.ts), so that a damaged or hostile file
 * is refused with why and never stops or crashes the server. A file larger than a message may carry is not read.
 */

/** The largest .msg read in place: what a message may carry in all (25 MB, as Gmail's attachments). */
export const MSG_LIMIT = MAIL_ATTACHMENTS_LIMIT;
/** How long reading one may take. */
const READ_MS = 10_000;
/** The worker's own heap: the reader keeps the file and its parts, a few times the 25 MB at most. */
const HEAP_MB = 256;

export type ReadMsg = Extract<MsgAnswer, { ok: true }>;
export type { MsgFile };

const refused = (reason: string) => new WorkspaceError("unsupported", `This Outlook .msg file cannot be opened in place: ${reason} Download it to open it in Outlook.`);

/** Reads an .msg in a worker, or refuses it with why: too large, not an Outlook message, damaged, or too slow to read. */
export async function readMsg(bytes: Uint8Array, options: { timeoutMs?: number; limit?: number } = {}): Promise<ReadMsg> {
  const limit = options.limit ?? MSG_LIMIT;
  if (bytes.byteLength > limit) throw refused(`it is larger than ${limit % (1024 * 1024) ? `${limit} bytes` : `${limit / 1024 / 1024} MB`}.`);
  const worker = new Worker(new URL("./msg-worker.ts", import.meta.url), {
    workerData: { msg: bytes },
    resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    // What the reader writes to the console is its own and is not the server's log.
    stdout: true, stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  try {
    const answer = await new Promise<MsgAnswer>((resolve, reject) => {
      const timer = setTimeout(() => reject(refused("reading it took longer than the workspace allows.")), options.timeoutMs ?? READ_MS);
      worker.once("message", (message: MsgAnswer) => { clearTimeout(timer); resolve(message); });
      worker.once("error", (error: Error & { code?: string }) => {
        clearTimeout(timer);
        reject(refused(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "reading it needs more memory than the workspace allows." : "it is damaged, and its compound file cannot be read."));
      });
      worker.once("exit", () => { clearTimeout(timer); reject(refused("it is damaged, and its compound file cannot be read.")); });
    });
    if (!answer.ok) throw refused(answer.reason);
    return answer;
  } finally {
    await worker.terminate();
  }
}
