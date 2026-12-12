import { spawnSync } from "node:child_process";

// Use the current Node executable on every platform and stop at the first failed step.
export function runNode(...args: string[]) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
