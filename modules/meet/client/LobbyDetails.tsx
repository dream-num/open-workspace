import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { serverStatus } from "@open-workspace/client-core/server";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, Pencil } from "@open-workspace/client-core/ui/icons";
import { Avatar, type MeetingView } from "./common";

export function LobbyPeople({ meeting }: { meeting: MeetingView }) {
  const t = useT(), locale = useLocale();
  const lobby = meeting.lobby;
  if (!lobby?.people.length) {
    return <p className="mg-here">{t(meeting.call && !lobby ? "meet.green.inProgress" : "meet.green.nobody")}</p>;
  }
  const remaining = lobby.count - lobby.people.length;
  const names = lobby.people.map(person => person.name);
  if (remaining > 0) names.push(t(remaining === 1 ? "meet.green.oneMore" : "meet.green.more", { count: remaining }));
  const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
  return <div className="mg-people">
    <div className="mg-avatars" aria-hidden="true">
      {lobby.people.map(person => <Avatar key={person.id} {...person} size={30}/>)}
      {remaining > 0 && <span className="mg-count">+{remaining}</span>}
    </div>
    <p className="mg-here">{t(lobby.count === 1 ? "meet.green.presentOne" : "meet.green.presentMany", { names: list })}</p>
  </div>;
}

export function LobbyNotes({ meeting, onChange, refresh }: {
  meeting: MeetingView; onChange(next: MeetingView): void; refresh(): void;
}) {
  const t = useT();
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    void serverStatus().then(server => setAvailable(!!server?.modules && "minutes" in server.modules));
  }, []);
  if (!available) return null;
  const enabled = !!meeting.autoCapture?.notes;
  async function toggle() {
    setBusy(true);
    setProblem(undefined);
    try {
      // Only opt in to notes from an eligible transcript. Recording and transcription have separate consent.
      const result = await callCapability<{ meeting: MeetingView }>("meet.meeting.update", {
        meeting: meeting.id, expectedRevision: meeting.revision, autoCapture: { notes: !enabled },
      });
      onChange(result.meeting);
    } catch (error) {
      setProblem(errorText(error));
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return <div className="mg-notes">
    <Pencil size={22}/>
    <div>
      <strong>{t("meet.green.notes")}</strong>
      <p>{t("meet.green.notesHint")}</p>
    </div>
    <button type="button" disabled={busy} aria-label={t("meet.green.notesRequest")} aria-pressed={enabled} onClick={() => void toggle()}>
      {enabled && <Check size={16}/>}{t(enabled ? "meet.green.notesOn" : "meet.green.notesStart")}
    </button>
    {problem && <p role="alert">{problem}</p>}
  </div>;
}
