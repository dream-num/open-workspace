import { createHash } from "node:crypto";
import type { ContactChanges, PhoneNumber, PostalAddress } from "@open-workspace/contacts-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";

const invalid = (reason: string): never => { throw new WorkspaceError("invalid_input", reason); };

/** Split before unescaping, so a literal semicolon in a street or family name stays in that component. */
function parts(value: string, separator: string) {
  const pieces: string[] = []; let part = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\" && i + 1 < value.length) { part += value[i] + value[++i]; continue; }
    if (value[i] === separator) { pieces.push(part); part = ""; } else part += value[i];
  }
  pieces.push(part); return pieces;
}
const text = (value: string) => value.replace(/\\([nN,;\\])/g, (_all, escaped: string) => escaped.toLowerCase() === "n" ? "\n" : escaped);
const component = (entry = "") => parts(entry,",").map(text).join(" ");

export function readVCards(input: string): { source: string; details: ContactChanges }[] {
  const entries: { source: string; details: ContactChanges }[] = [];
  let fields: string[] | undefined;
  for (const line of input.replace(/^\uFEFF/, "").replace(/\r\n/g,"\n").replace(/\n[ \t]/g, "").split("\n")) {
    if (!line.trim()) continue;
    if (line.toUpperCase() === "BEGIN:VCARD") { if (fields) invalid("Finish the current vCard before starting the next."); fields = []; continue; }
    if (line.toUpperCase() !== "END:VCARD") {
      if (!fields) invalid("A contact file must contain vCard records.");
      fields!.push(line); continue;
    }
    if (!fields || entries.length >= 100) invalid("Import between one and 100 vCards at a time.");
    const details: ContactChanges = { name: {}, emails: [], phones: [], addresses: [] };
    let uid: string | undefined, version: string | undefined;
    for (const property of fields!) {
      // A quoted parameter can include a colon; the property value starts after the first unquoted one.
      const match = /^((?:[^":]|"[^"]*")+):(.*)$/.exec(property);
      if (!match) invalid("The contact contains a malformed vCard property.");
      const [name,...parameters] = match![1].split(";"), value = match![2];
      const key = name.split(".").at(-1)!.toUpperCase(), params = parameters.join(";").toLowerCase();
      if (!["VERSION","UID","FN","N","EMAIL","TEL","ADR","BDAY"].includes(key)) continue;
      if (/encoding=(quoted-printable|b|base64)/i.test(params)) invalid("Export your contacts as UTF-8 vCard text.");
      const values = parts(value,";").map(component);
      if (key === "VERSION") version = value;
      if (key === "UID") uid = text(value).trim();
      if (key === "FN" && !details.name.full) {
        details.name.full = text(value);
        const language = /(?:^|;)language="?([a-z0-9-]+)"?(?:;|$)/i.exec(parameters.join(";"))?.[1];
        if (language) {
          try { details.name.language = Intl.getCanonicalLocales(language)[0]; }
          catch { invalid("The language of the contact name is not a valid language tag."); }
        }
      }
      if (key === "N") [details.name.family,details.name.given,details.name.middle,details.name.prefix,details.name.suffix] = values;
      if (key === "EMAIL") details.emails!.push(text(value).replace(/^mailto:/i,""));
      if (key === "TEL") {
        const type: PhoneNumber["kind"] = /cell|mobile/.test(params) ? "mobile" : /home/.test(params) ? "home" : /work/.test(params) ? "work" : /fax/.test(params) ? "fax" : "other";
        details.phones!.push({ value: text(value).replace(/^tel:/i,"").replace(/;ext=(\d+)$/i," ext $1"), kind: type });
      }
      if (key === "ADR") {
        const [box, extended, street, locality, region, postalCode, country] = values;
        const code = /(?:^|;)cc="?([a-z]{2})"?(?:;|$)/i.exec(params)?.[1] ?? country;
        if (!code || !/^[a-z]{2}$/i.test(code)) invalid("A vCard address needs an ISO two-letter country or CC parameter.");
        const address: PostalAddress = { country: code, lines: [box,extended,...(street ?? "").split("\n")].filter(Boolean), locality, region, postalCode };
        details.addresses!.push(address);
      }
      if (key === "BDAY") {
        const date = /^(?:(\d{4})-?|--)(\d\d)-?(\d\d)$/.exec(value);
        if (!date) invalid("Use a birthday with a month, a day and an optional year.");
        details.birthday = { month: Number(date![2]), day: Number(date![3]), ...(date![1] && { year: Number(date![1]) }) };
      }
    }
    if (version !== "3.0" && version !== "4.0") invalid("Choose a vCard 3.0 or 4.0 contact file.");
    if (uid && uid.length > 256) invalid("The source UID is too long.");
    entries.push({ source: uid || createHash("sha256").update(fields!.join("\n")).digest("hex"), details });
    fields = undefined;
  }
  if (fields || !entries.length) invalid("The contact file is empty or incomplete.");
  return entries;
}
