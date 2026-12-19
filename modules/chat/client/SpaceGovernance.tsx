import type { ConversationView, FlagView, InactiveMemberView } from "@open-workspace/chat-contracts";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { translateParts, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { ShieldCheck } from "@open-workspace/client-core/ui/icons";
import { useCallback, useEffect, useState } from "react";
import { chatApi } from "./api";
import { notificationEvent } from "./Inbox";

/*
 * Space governance and moderation panel for managers (CA3; AGH-221, AGH-224, AGH-225, AGH-226, AGH-227).
 * Rendered only for space managers inside "About this agent": shows pending join requests (with the agent's
 * directory-grounded advice) and pin/unpin proposals, private rule violation flags, and inactive member
 * removal proposals that managers decide in person.
 */

export function SpaceGovernance({ conversation, hasHousekeeping, onChanged }: {
  conversation: ConversationView;
  hasHousekeeping: boolean;
  onChanged(): void;
}) {
  const t = useT();
  const [requests, setRequests] = useState<WorkspaceRequest[]>([]);
  const [flags, setFlags] = useState<FlagView[]>([]);
  const [inactive, setInactive] = useState<{ thresholdDays: number; proposals: InactiveMemberView[] }>({ thresholdDays: 90, proposals: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [revision, setRevision] = useState(0);
  const load = useCallback(() => setRevision(value => value + 1), []);
  // Moderation may finish after the manager opens the dialog. Refresh on the
  // recipient's private notification and read through the manager-only APIs.
  useLiveEvents([notificationEvent("created")], event => {
    const notice = event.data as { app?: string; category?: string };
    if (notice.app === "chat" && notice.category === "agent") load();
  }, load);
  useEffect(() => {
    let live = true;
    void chatApi.pendingRequests().then((all) => {
      if (!live) return;
      setRequests(all.filter((req) =>
        (req.kind === "access" && req.action === "join" && req.resource?.type === "chat.conversation" && req.resource.id === conversation.id)
        || (req.kind === "confirmation" && (req.capability === "chat.message.pin" || req.capability === "chat.message.unpin")
          && req.deciders.some((d) => d.kind === "managers" && d.type === "chat.conversation" && d.id === conversation.id))));
    }, () => { if (live) setRequests([]); });
    void chatApi.flags(conversation.id).then(found => { if (live) setFlags(found.flags); }, () => { if (live) setFlags([]); });
    void chatApi.inactive(conversation.id).then(found => { if (live) setInactive(found); }, () => {
      if (live) setInactive({ thresholdDays: 90, proposals: [] });
    });
    return () => { live = false; };
  }, [conversation.id, revision]);

  async function act(work: () => Promise<unknown>) {
    setError("");
    setBusy(true);
    try { await work(); load(); onChanged(); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  const openFlags = flags.filter((flag) => flag.state === "open");
  const openInactive = inactive.proposals.filter((entry) => entry.state === "proposed");

  return <section className="ch-agent-governance" aria-label={t("chat.governance.title")}>
    <h3><ShieldCheck size={16}/> {t("chat.governance.title")}</h3>
    <p className="ch-note">{t("chat.governance.means")}</p>
    {error && <p className="ch-error" role="alert">{error}</p>}

    <div className="ch-governance-block">
      <h4>{t("chat.governance.proposals")}</h4>
      {requests.length ? <ul className="ch-governance-list">{requests.map((req) => {
        const advice = req.shown?.advice;
        const isJoin = req.kind === "access" && req.action === "join";
        return <li key={req.id} className="ch-governance-item" data-kind={isJoin ? "join" : req.capability}>
          <div className="ch-governance-main">
            <strong>{isJoin ? translateParts("chat.governance.joinFrom", {
              name: <PersonChip key={req.asker.id} id={req.asker.id} name={req.asker.name} size={22}/>,
            })
              : req.capability === "chat.message.pin" ? t("chat.governance.pinProposal")
                : t("chat.governance.unpinProposal")}</strong>
            {req.message && <p className="ch-note">{req.message}</p>}
            {advice && <div className="ch-governance-advice" role="note">
              <span className="ch-chip">{t("chat.governance.adviceBy", { agent: advice.agent })}</span>
              <span>{advice.summary}</span>
            </div>}
          </div>
          <div className="ch-governance-actions">
            <button type="button" className="text-button" disabled={busy}
              onClick={() => void act(() => chatApi.decideRequest(req.id, "approve"))}>{t("chat.governance.approve")}</button>
            <button type="button" className="text-button" disabled={busy}
              onClick={() => void act(() => chatApi.decideRequest(req.id, "decline"))}>{t("chat.governance.decline")}</button>
          </div>
        </li>;
      })}</ul> : <p className="ch-note">{t("chat.governance.noProposals")}</p>}
    </div>

    <div className="ch-governance-block">
      <h4>{t("chat.governance.flags")}</h4>
      {openFlags.length ? <ul className="ch-governance-list">{openFlags.map((flag) => <li key={flag.id} className="ch-governance-item" data-state={flag.state}>
        <div className="ch-governance-main">
          <strong>{t("chat.governance.flagRule", { rule: flag.rule })}</strong>
          {flag.messageText && <p className="ch-governance-excerpt">{flag.messageText}</p>}
          <small className="ch-note">{flag.reason}</small>
        </div>
        <div className="ch-governance-actions">
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void act(() => chatApi.resolveFlag(conversation.id, flag.id, "acknowledge"))}>{t("chat.governance.acknowledge")}</button>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void act(() => chatApi.resolveFlag(conversation.id, flag.id, "dismiss"))}>{t("chat.governance.dismiss")}</button>
        </div>
      </li>)}</ul> : <p className="ch-note">{t("chat.governance.noFlags")}</p>}
    </div>

    <div className="ch-governance-block">
      <div className="ch-governance-head">
        <h4>{t("chat.governance.inactive", { days: inactive.thresholdDays })}</h4>
        <button type="button" className="text-button" disabled={busy || !hasHousekeeping}
          title={hasHousekeeping ? undefined : t("chat.governance.needsHousekeeping")}
          onClick={() => void act(() => chatApi.scanInactive(conversation.id))}>{t("chat.governance.scanInactive")}</button>
      </div>
      {openInactive.length ? <ul className="ch-governance-list">{openInactive.map((entry) => <li key={entry.id} className="ch-governance-item" data-state={entry.state}>
        <div className="ch-governance-main">
          <PersonChip id={entry.user} name={entry.name} size={22}/>
          <small className="ch-note">{t("chat.governance.inactiveFor", { days: entry.inactiveDays })}</small>
        </div>
        <div className="ch-governance-actions">
          <button type="button" className="text-button destructive" disabled={busy}
            onClick={() => void act(() => chatApi.decideInactive(conversation.id, entry.id, "remove"))}>{t("chat.governance.removeMember")}</button>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void act(() => chatApi.decideInactive(conversation.id, entry.id, "dismiss"))}>{t("chat.governance.dismiss")}</button>
        </div>
      </li>)}</ul> : <p className="ch-note">{t("chat.governance.noInactive")}</p>}
    </div>
  </section>;
}
