import { fileRef } from "@open-workspace/core/files";
import { useState } from "react";
import { EMBED_PROTOCOL, type EmbedResource, type EmbedSessionView } from "@open-workspace/core/embedding";
import { useLocale, useT } from "../i18n";
import { ProductIcon } from "../shell";
import { Search } from "../ui/icons";
import { type EmbedConnection } from "./connection";
import { nameFilter } from "../names";
import { UserText } from "../text";

export function Picker({ session, connection }: { session: EmbedSessionView; connection: EmbedConnection }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const locale = useLocale();
  const matches = nameFilter(query, locale);
  const files = session.resources.filter((file) => matches(file.name));
  const pick = (file: EmbedResource) => connection.send({ protocol: EMBED_PROTOCOL, type: "picked", resource: fileRef(session.workspace, file.id) });
  const chosen = files.find((file) => file.id === selected);
  return <main className="emb-picker">
    <h1>{t("workspace.embedPickFile")}</h1>
    <label className="emb-search"><Search size={20}/><input type="search" aria-label={t("workspace.embedSearch")} placeholder={t("workspace.embedSearch")} value={query} onChange={(event) => setQuery(event.target.value)}/></label>
    <div className="emb-tabs"><strong>{t("workspace.embedFiles")}</strong><button disabled aria-description={t("workspace.embedUploadUnavailable")} title={t("workspace.embedUploadUnavailable")}>{t("workspace.embedUpload")}</button></div>
    <div className="emb-files" role="group" aria-label={t("workspace.embedFiles")}>
      {files.length ? files.map((file) => <button key={file.id} className="emb-file" aria-pressed={selected === file.id}
        onClick={() => setSelected(file.id)} onDoubleClick={() => pick(file)}><ProductIcon kind={file.kind} size={24}/><UserText>{file.name}</UserText></button>)
        : <p role="status">{t(query ? "workspace.embedNoMatches" : "workspace.embedNoFiles")}</p>}
    </div>
    <footer><button onClick={() => connection.send({ protocol: EMBED_PROTOCOL, type: "cancelled" })}>{t("workspace.cancel")}</button>
      <button className="emb-primary" disabled={!chosen} onClick={() => chosen && pick(chosen)}>{t("workspace.embedSelect")}</button></footer>
  </main>;
}
