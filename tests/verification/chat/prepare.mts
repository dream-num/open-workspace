import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "open-workspace-chat-"));
for (const name of ["http.mts", "probe-policy.mts", "probe-restore.mts", "probe-sdk.mts", "probe-search-stream.mts", "probe-controlled-search.mts", "lazy"]) {
  cpSync(fileURLToPath(new URL(name, import.meta.url)), join(scratch, name), { recursive: true });
}

const registrationToken = randomBytes(32).toString("hex");
const jwtKey = randomBytes(32).toString("hex");
const listener = process.argv.includes("--private-origin")
  ? 'unix_socket_path = "./tuwunel.sock"'
  : 'address = ["127.0.0.1"]\nport = 18008';
writeFileSync(join(scratch, ".env.local"), [
  "M1_PROBE_REGISTRATION_TOKEN=" + registrationToken,
  "M1_PROBE_JWT_KEY=" + jwtKey,
  "",
].join("\n"), { mode: 0o600 });
writeFileSync(join(scratch, "tuwunel.toml"), `
[global]
server_name = "m1.test"
database_path = "./data"

[global.http.listen]
${listener}

[global.federation]
enable = false

[global.registration]
enable = true
token = "${registrationToken}"

[global.jwt]
enable = true
key = "${jwtKey}"
audience = ["m1-chat"]
issuer = ["m1-workspace"]
require_exp = true
expire_access_token = true

[global.profile]
require_auth = true
limit_requests_to_users_who_share_rooms = true
`, { mode: 0o600 });
writeFileSync(join(scratch, "ca.pem"), rootCertificates.join("\n") + "\n");
writeFileSync(join(scratch, "package.json"), JSON.stringify({ private: true, type: "module" }) + "\n");
console.log(scratch);
