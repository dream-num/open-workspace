import { rmSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";

const parent = Number(process.argv[2]);
const directories = new Set<string>();
process.on("message", (directory: string) => directories.add(directory));
process.once("disconnect", async () => {
  // IPC can close before Windows has released the parent's file handles.
  for (;;) {
    try { process.kill(parent, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
      throw error;
    }
    await wait(100);
  }
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
