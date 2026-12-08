// Helper invoked by `scripts/start.mjs` under `--experimental-strip-types` so `pnpm start --https`
// reuses the canonical LAN HTTPS CA initialization and OS trust script generators without duplicating crypto logic.
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { initializeLanHttps, readLanInfo } from "../platform/server-core/src/tls/lan.ts";
import { lanTrustArtifact, type EnrollmentFormat } from "../platform/server-core/src/tls/enrollment.ts";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    data: { type: "string" },
    ip: { type: "string" },
    explicit: { type: "boolean", default: false },
    format: { type: "string" },
  },
});

if (!values.data) {
  console.error("Missing --data directory.");
  process.exit(1);
}

if (command === "init") {
  const existing = await readLanInfo(values.data);
  let ip: string;
  let fingerprint: string;
  let created = false;
  if (existing) {
    if (values.explicit && values.ip && existing.ip !== values.ip) {
      console.error(
        `This data directory is already enrolled for LAN HTTPS at ${existing.ip}. Reuse that address, or run with --fresh to enroll ${values.ip}.`,
      );
      process.exit(1);
    }
    ip = existing.ip;
    fingerprint = existing.fingerprint;
  } else {
    if (!values.ip) {
      console.error("Missing --ip private IPv4 address.");
      process.exit(1);
    }
    const initialized = await initializeLanHttps(values.data, values.ip);
    ip = values.ip;
    fingerprint = initialized.fingerprint;
    created = true;
  }
  const rootPemPath = join(values.data, "lan-https", "root.pem");
  const cert = new X509Certificate(await readFile(rootPemPath));
  const sha1 = cert.fingerprint.replaceAll(":", "").toUpperCase();
  process.stdout.write(`${JSON.stringify({ ip, fingerprint, sha1, created, rootPemPath })}\n`);
} else if (command === "script") {
  if (!values.ip || !values.format) {
    console.error("Missing --ip or --format.");
    process.exit(1);
  }
  const artifact = await lanTrustArtifact(values.data, values.ip, values.format as EnrollmentFormat);
  process.stdout.write(artifact.content);
} else {
  console.error("Usage: lan-https-setup.ts <init|script> --data DIR [--ip IP] [--explicit] [--format FORMAT]");
  process.exit(1);
}
