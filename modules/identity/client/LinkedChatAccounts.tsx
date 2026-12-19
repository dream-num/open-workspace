import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import type { PlatformLink } from "@open-workspace/core/chat-platform";
import { platformLinkCapabilities as ops, platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { PlatformMark } from "./ChatPlatformMark";
import { platformName } from "./chat-platform-name";

export function LinkedChatAccounts({ revision, onChange }: { revision: number; onChange: () => void }) {
  const t = useT();
  const [links, setLinks] = useState<PlatformLink[]>();
  const [confirm, setConfirm] = useState<PlatformLink>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLiveEvents([platformLinkEvents.created.type, platformLinkEvents.removed.type], onChange, onChange);
  useEffect(() => {
    let active = true;
    callCapability<PlatformLink[]>(ops.list.id).then(rows => {
      if (active) { setLinks(rows.filter(row => !row.revokedAt)); setConfirm(undefined); setError(""); }
    }, cause => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, [revision]);

  async function unlink(link: PlatformLink) {
    setBusy(true);
    try {
      await callCapability(ops.remove.id, { speaker: link.speaker });
      setConfirm(undefined);
      onChange();
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <section className="ca-card" aria-labelledby="ma-chats">
    <header><div><h2 id="ma-chats">{t("identity.platformLink.accounts")}</h2>
      <p>{t("identity.platformLink.start")}</p></div></header>
    {links?.map(link => {
      const { platform, workspace, user } = link.speaker;
      return <div className="ca-row" key={JSON.stringify(link.speaker)}>
        <h3 className="id-linked-platform"><PlatformMark platform={platform} size={20}/><UserText>{platformName(t, platform)}</UserText></h3>
        <span><UserText>{workspace}</UserText> · <UserText>{user}</UserText></span>
        {confirm === link ? <>
          <p>{t("identity.platformLink.stop")}</p>
          <span><button className="text-button" disabled={busy} onClick={() => setConfirm(undefined)}>{t("workspace.cancel")}</button>
            <button className="text-button" disabled={busy} onClick={() => void unlink(link)}>{t("identity.platformLink.confirmRemove")}</button></span>
        </> : <button className="text-button" disabled={busy} onClick={() => setConfirm(link)}>{t("identity.platformLink.remove")}</button>}
      </div>;
    })}
    {error && <div className="ca-row" role="alert">{error}<button className="text-button" onClick={onChange}>{t("identity.apps.retry")}</button></div>}
  </section>;
}
