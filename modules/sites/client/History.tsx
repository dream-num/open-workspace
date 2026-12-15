import { useEffect, useId, useState } from "react";
import type { SiteProposal, SiteRelease, SiteVersion } from "@open-workspace/sites-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatActivity, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Eye, FactCheck, Globe, History } from "@open-workspace/client-core/ui/icons";
import { listProposals, listReleases, listVersions, restore, type Project } from "./api";

/*
 * Version history, as Google Sites shows it from the editor: the published versions, newest first, each of which its
 * publishers can publish again at the same address, and the draft's versions, each of which can be previewed. And what
 * agents proposed, which changes nothing until someone who may make the change accepts it.
 */

export function HistoryPanel({ project, onClose, onChanged }: { project: Project; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const locale = useLocale();
  const title = useId();
  const [releases, setReleases] = useState<SiteRelease[]>([]);
  const [versions, setVersions] = useState<SiteVersion[]>([]);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => {
    void listReleases(project.id).then(setReleases, (error: unknown) => setFailure(errorText(error)));
    void listVersions(project.id).then(setVersions, () => undefined);
  };
  useEffect(load, [project.id]);
  const by = (who: { name: string }, via?: string) => via ? t("sites.byVia", { name: who.name, via }) : who.name;
  return <Modal className="ss-history" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head"><History size={24}/><h2 id={title}>{t("sites.versionHistory")}</h2></div>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    <h3>{t("sites.publishedVersions")}</h3>
    <ul className="ss-versions" aria-label={t("sites.publishedVersions")}>
      {releases.length === 0 && <li className="ss-note">{t("sites.notPublishedYet")}</li>}
      {releases.map((release) => <li key={release.id}>
        <Globe size={20}/>
        <span className="ss-who"><strong>{t("sites.releaseNumber", { number: release.number, version: release.version })}</strong>
          <small>{formatActivity(release.publishedAt, locale)} · {by(release.publishedBy, release.via)}{release.restoredFrom ? ` · ${t("sites.restoredFrom", { number: releases.find((other) => other.id === release.restoredFrom)?.number ?? "?" })}` : ""}</small></span>
        {project.published?.id === release.id ? <span className="ss-fixed">{t("sites.live")}</span>
          : <button type="button" className="text-button" disabled={!project.access.canPublish || busy} onClick={() => {
            setBusy(true);
            void restore(project.id, release.id).then(() => { load(); onChanged(); }, (error: unknown) => setFailure(errorText(error))).finally(() => setBusy(false));
          }}>{t("sites.restoreThis")}</button>}
      </li>)}
    </ul>
    <h3>{t("sites.draftVersions")}</h3>
    <ul className="ss-versions" aria-label={t("sites.draftVersions")}>
      {versions.map((version) => <li key={version.version}>
        <span className="ss-version-number">{version.version}</span>
        <span className="ss-who"><strong>{by(version.createdBy, version.via)}</strong><small>{formatActivity(version.createdAt, locale)} · {t("sites.filesCount", { count: version.files })}</small></span>
        <a className="text-button" href={`#/sites/preview/${project.id}/${version.version}`}><Eye size={18}/>{t("sites.preview")}</a>
      </li>)}
    </ul>
    <div className="dialog-actions"><button type="button" className="primary" onClick={onClose}>{t("sites.done")}</button></div>
  </Modal>;
}

export function ProposalsPanel({ project, files, onClose, onChanged }: { project: Project; files: WorkspaceFile[]; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const locale = useLocale();
  const title = useId();
  const [proposals, setProposals] = useState<SiteProposal[]>([]);
  const [failure, setFailure] = useState("");
  const load = () => void listProposals(project.id).then(setProposals, (error: unknown) => setFailure(errorText(error)));
  useEffect(load, [project.id]);
  const decide = (proposal: SiteProposal, accept: boolean) => {
    setFailure("");
    const decided = accept ? callCapability("sites.proposal.accept", { proposal: proposal.id }) : callCapability("sites.proposal.reject", { proposal: proposal.id });
    void decided
      .then(() => { load(); onChanged(); }, (error: unknown) => setFailure(errorText(error)));
  };
  const describe = (proposal: SiteProposal) => {
    if (proposal.kind === "navigation") return ((proposal.content.items ?? []) as { label: string }[]).map((item) => item.label).join(" · ");
    if (proposal.kind === "branding") return [proposal.content.theme ? t("sites.proposalTheme", { name: String((proposal.content.theme as { name?: string }).name ?? "") }) : "", proposal.content.logo ? t("sites.proposalLogo") : ""].filter(Boolean).join(" · ");
    const cell = (proposal.content.target as { cell?: string } | undefined)?.cell;
    const source = files.find(file => file.id === proposal.content.source && file.kind === "sheet" && !file.trashedAt)?.name ?? String(proposal.content.source ?? "");
    if (cell) return [source, String(proposal.content.sheet), cell,
      t(proposal.content.direction === "readwrite" ? "sites.bound.cellInput" : "sites.bound.cellMode.output")].join(" · ");
    return t("sites.proposalBinding", { source });
  };
  return <Modal className="ss-history" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head"><FactCheck size={24}/><h2 id={title}>{t("sites.proposals")}</h2></div>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    <ul className="ss-versions" aria-label={t("sites.proposals")}>
      {proposals.length === 0 && <li className="ss-note">{t("sites.noProposals")}</li>}
      {proposals.map((proposal) => <li key={proposal.id}>
        <span className="ss-who"><strong>{t(`sites.proposalKind.${proposal.kind}`)}: {describe(proposal)}</strong>
          <small>{formatActivity(proposal.createdAt, locale)} · {proposal.via ? t("sites.byVia", { name: proposal.proposedBy.name, via: proposal.via }) : proposal.proposedBy.name}{proposal.note ? ` · ${proposal.note}` : ""}</small></span>
        {proposal.state === "open" ? <span className="ss-decide">
          <button type="button" className="text-button" disabled={!project.access.canEdit} onClick={() => decide(proposal, false)}>{t("sites.reject")}</button>
          <button type="button" className="primary" disabled={!project.access.canEdit} onClick={() => decide(proposal, true)}>{t("sites.accept")}</button>
        </span> : <span className="ss-fixed">{t(`sites.proposalState.${proposal.state}`)}</span>}
      </li>)}
    </ul>
    <div className="dialog-actions"><button type="button" className="primary" onClick={onClose}>{t("sites.done")}</button></div>
  </Modal>;
}
