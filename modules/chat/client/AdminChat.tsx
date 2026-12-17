import { useCallback, useEffect, useRef, useState } from "react";
import { holdsPrivilege, useAdminGrants } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import { AdminForwardRules } from "./ForwardRules";
import { ForwardPolicy } from "./ForwardPolicy";
import { AdminEmoji } from "./OrganizationEmoji";
import { ChatPolicyPanel } from "./ChatPolicyPanel";
import "./chat.css";

/*
 * Admin › Apps › Chat (CHAT-072, CAT-42): the provider's state, how much it holds, the conversations and their
 * members, never their messages. An administrator removes a member from a space, gives a space a manager or deletes a
 * space; each goes through Chat's capabilities, which record it in the audit log.
 */

interface Overview { provider: { configured: boolean; ready: boolean; reason?: string; server?: string; version?: string }; conversations: number; messages: number; lastBackup: number | null }
interface Listed { id: string; kind: string; name: string; department?: string; allowsGuests: boolean; createdAt: number; lastActivityAt: number; members: { id: string; name: string; role: string; external: boolean }[] }

export default function AdminChat() {
  const t = useT();
  const locale = useLocale();
  const grants = useAdminGrants();
  // Forwarding is ruled per connected chat platform, and those are listed to whoever manages the connections.
  const managesPlatforms = !grants || holdsPrivilege(grants, adminPrivilegeIds.identityAppsManage);
  const [overview, setOverview] = useState<Overview>();
  const [conversations, setConversations] = useState<Listed[]>();
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const managesSpaces = !grants || holdsPrivilege(grants, adminPrivilegeIds.chatSpacesManage);
  const readConversations = useCallback(async (after?: string) => {
    if (!managesSpaces) return;
    const current = ++request.current;
    setLoading(true);
    try {
      const batch = await callCapability<Listed[]>("chat.admin.conversation.list", { limit: 200, ...(after && { after }) });
      if (current !== request.current) return;
      setConversations(previous => after ? [...previous ?? [], ...batch] : batch);
      setMore(batch.length === 200);
    } catch (failure) { if (current === request.current) setError(errorText(failure)); }
    finally { if (current === request.current) setLoading(false); }
  }, [managesSpaces]);
  const load = useCallback(() => {
    void callCapability<Overview>("chat.admin.overview.get").then(setOverview, (failure) => setError(errorText(failure)));
    void readConversations();
  }, [readConversations]);
  useEffect(load, [load]);
  const act = (work: Promise<unknown>) => void work.then(load, (failure) => setError(errorText(failure)));
  const kind = (value: string) => value === "space" ? t("chat.adminSpace") : value === "group" ? t("chat.adminGroup") : value === "self" ? t("chat.adminSelf") : t("chat.adminDirect");
  return <>
    <h1>{t("chat.adminTitle")}</h1>
    <p className="ad-lead">{t("chat.adminLead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {overview && <dl className="ch-admin-facts" aria-label={t("chat.adminServer")}>
      <dt>{t("chat.adminServer")}</dt>
      <dd>{!overview.provider.configured ? t("chat.adminNotConfigured") : overview.provider.ready ? t("chat.adminRunning") : t("chat.adminNotAnswering")}
        {overview.provider.reason ? ` (${overview.provider.reason})` : ""}</dd>
      <dt>{t("chat.adminVersion")}</dt><dd>{[overview.provider.server, overview.provider.version].filter(Boolean).join(" ") || t("chat.adminUnknown")}</dd>
      <dt>{t("chat.adminHolds")}</dt><dd>{t("chat.adminCounts", { conversations: overview.conversations, messages: overview.messages })}</dd>
      <dt>{t("chat.adminBackup")}</dt><dd>{overview.lastBackup ? formatWhen(overview.lastBackup, locale) : t("chat.adminNoBackup")}</dd>
    </dl>}
    <ChatPolicyPanel/>
    <AdminEmoji/>
    {managesPlatforms && <ForwardPolicy conversations={(conversations ?? []).map(room => ({ ...room, name: room.name || room.members.map(member => member.name).join(", ") || room.id }))}
      onBind={(id, department) => setConversations(rooms => rooms?.map(room => room.id === id ? { ...room, department: department ?? undefined } : room))}
      onConflict={() => void readConversations()}/>}
    {more && <button type="button" className="text-button" disabled={loading} onClick={() => void readConversations(conversations?.at(-1)?.id)}>{t("chat.rules.moreConversations")}</button>}
    <AdminForwardRules/>
    {managesSpaces && <h2>{t("chat.adminConversations")}</h2>}
    {conversations && !conversations.length && <p className="ad-message">{t("chat.adminNone")}</p>}
    {conversations && conversations.length > 0 && <div className="ad-scroll"><table className="ad-table" aria-label={t("chat.adminConversations")}>
      <thead><tr><th>{t("chat.adminName")}</th><th>{t("chat.adminKind")}</th><th>{t("chat.adminMembers")}</th><th>{t("chat.adminActivity")}</th><th/></tr></thead>
      <tbody>{conversations.map((entry) => <tr key={entry.id}>
        <td>{entry.name || entry.members.map((member) => member.name).join(", ")}</td>
        <td>{kind(entry.kind)}{entry.allowsGuests ? ` · ${t("chat.external")}` : ""}</td>
        <td><ul className="ch-admin-members">{entry.members.map((member) => <li key={member.id}>
          {member.name}{member.role === "manager" ? ` (${t("chat.manager")})` : ""}{member.external ? ` · ${t("chat.external")}` : ""}
          {entry.kind === "space" && member.role !== "manager" && !member.external && <button type="button" className="ad-button" onClick={() => act(callCapability("chat.admin.manager.add", { conversation: entry.id, user: member.id }))}>{t("chat.makeManager")}</button>}
          {entry.kind !== "direct" && entry.kind !== "self" && <button type="button" className="ad-button" onClick={() => act(callCapability("chat.admin.member.remove", { conversation: entry.id, user: member.id }))}>{t("chat.removeFromSpace")}</button>}
        </li>)}</ul></td>
        <td>{formatWhen(entry.lastActivityAt, locale)}</td>
        <td>{entry.kind === "space" && <button type="button" className="ad-button" onClick={() => act(callCapability("chat.admin.conversation.delete", { conversation: entry.id }))}>{t("chat.deleteSpace")}</button>}</td>
      </tr>)}</tbody>
    </table></div>}
  </>;
}
