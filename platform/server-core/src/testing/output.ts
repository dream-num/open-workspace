import type { TestContext } from "node:test";

/** Console methods also write to these streams. Restore both before the test runner reports an assertion. */
export function captureOutput<T>(t: TestContext, run: () => T) {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const capture = (chunks: Buffer[]) => (chunk: string | Uint8Array, encoding?: BufferEncoding) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
    return true;
  };
  const out = t.mock.method(process.stdout, "write", capture(stdout));
  const err = t.mock.method(process.stderr, "write", capture(stderr));
  try {
    const value = run();
    return { value, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
  } finally {
    out.mock.restore();
    err.mock.restore();
  }
}
