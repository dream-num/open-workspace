import { fork, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";

let cleaner: ChildProcess | undefined;

function removeAfterExit(directory: string) {
  // A contract suite can create many databases. One detached child collects all of its locked directories.
  if (!cleaner) {
    cleaner = fork(new URL("./remove-after-exit.ts", import.meta.url), [String(process.pid)], {
      detached: true, windowsHide: true, stdio: "ignore", execArgv: [],
    });
    cleaner.unref();
    cleaner.channel!.unref();
  }
  cleaner.send(directory);
}

/** Call after closing the fixture. On Windows libsql can hold prepared statements until the process exits. */
export function removeTestDirectory(directory: string, { platform = process.platform, remove = rmSync, defer = removeAfterExit } = {}) {
  try {
    remove(directory, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
    defer(directory);
  }
}
