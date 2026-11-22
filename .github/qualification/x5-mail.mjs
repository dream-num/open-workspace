import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const mail = "cc3de88693e39bb1a7b853ff92bd1b6ccfe94d98";
execFileSync("git", ["fetch", "--no-tags", "origin", mail], { stdio: "inherit" });
const paths = ["modules/mail/server", "modules/mail/contracts", "platform/database/src/schema/mail.ts", "platform/database/src/sqlite/mail.ts", "platform/database/src/postgres/mail.ts"];
execFileSync("git", ["checkout", mail, "--", ...paths], { stdio: "inherit" });
execFileSync("git", ["diff", "--exit-code", mail, "--", ...paths], { stdio: "inherit" });
console.log("Verified original Mail modules, database stores and migration at", mail);
function insert(path, replacements) {
  let content = readFileSync(path, "utf8");
  for (const [key, value] of replacements) {
    if (content.split(key).length !== 2) throw new Error("Unexpected source around " + key + " in " + path);
    content = content.replace(key, value);
  }
  writeFileSync(path, content);
}
insert("platform/database/src/open.ts", [
  ["import type { ModelsRepository }", 'import type { MailRepository } from "@open-workspace/mail-server/repository";\nimport type { ModelsRepository }'],
  ["import { postgresModels }", 'import { postgresMail } from "./postgres/mail.ts";\nimport { postgresModels }'],
  ["import { sqliteModels }", 'import { sqliteMail } from "./sqlite/mail.ts";\nimport { sqliteModels }'],
  ["  models: ModelsRepository;", "  mail: MailRepository;\n  models: ModelsRepository;"],
  ["models: postgresModels(database)", "mail: postgresMail(database), models: postgresModels(database)"],
  ["models: sqliteModels(database)", "mail: sqliteMail(database), models: sqliteModels(database)"],
]);
insert("platform/database/src/schema/index.ts", [
  ['import { modelsMigrations }', 'import { mailMigrations } from "./mail.ts";\nimport { modelsMigrations }'],
  ["...sitesMigrations];", "...sitesMigrations, ...mailMigrations];"],
  ['"site_proposals"]', '"site_proposals", "mail_instances", "mail_mailboxes", "mail_access", "mail_sends", "mail_providers", "mail_imports", "mail_import_items", "mail_pending"]'],
]);
insert("apps/api/src/server.ts", [
  ["import { MODELS_REPOSITORY }", 'import { MAIL_REPOSITORY } from "@open-workspace/mail-server/repository";\nimport { MODELS_REPOSITORY }'],
  [".bind(MODELS_REPOSITORY, database.models)", ".bind(MAIL_REPOSITORY, database.mail)\n    .bind(MODELS_REPOSITORY, database.models)"],
]);
const original = JSON.parse(execFileSync("git", ["show", mail + ":package.json"], { encoding: "utf8" }));
const pkg = JSON.parse(readFileSync("package.json"));
for (const [group, names] of [["dependencies", ["imapflow", "nodemailer", "postal-mime", "sanitize-html"]], ["devDependencies", ["@types/nodemailer", "@types/sanitize-html"]]]) {
  for (const name of names) {
    if (!original[group][name]) throw new Error("Missing pinned Mail dependency " + name);
    pkg[group][name] = original[group][name];
  }
}
writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
const db = JSON.parse(readFileSync("platform/database/package.json"));
db.dependencies["@open-workspace/mail-server"] = "workspace:*";
writeFileSync("platform/database/package.json", JSON.stringify(db, null, 2) + "\n");
