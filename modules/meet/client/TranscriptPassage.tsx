import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";

export function TranscriptPassage({ transcript, revision, segment, writable, refresh }: {
  transcript: string; revision: number; segment: TranscriptSegment; writable: boolean; refresh(): void;
}) {
  const t = useT(), [editing, edit] = useState(false);
  const [text, setText] = useState(segment.text), [speaker, setSpeaker] = useState(segment.speaker.confirmedUserId);
  const [pending, setPending] = useState(false), [error, setError] = useState<string>();
  async function save() {
    setPending(true); setError(undefined);
    try {
      await callCapability("transcription.transcript.edit", { transcript, expectedRevision: revision, segmentId: segment.segmentId,
        text, ...(speaker !== segment.speaker.confirmedUserId && { confirmedUserId: speaker ?? null }) });
      edit(false); refresh();
    } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }
  if (editing && writable) return <div>
    <label>{t("meet.transcript.words")}<textarea value={text} disabled={pending} onChange={event => setText(event.target.value)}/></label>
    <PeoplePicker kinds={["person"]} label={t("meet.transcript.chooseSpeaker")} disabled={pending} onPick={person => setSpeaker(person.id)}/>
    {speaker && <><PersonName id={speaker}/> <button type="button" disabled={pending} onClick={() => setSpeaker(undefined)}>{t("meet.transcript.clearSpeaker")}</button></>}
    {error && <p role="alert">{error}</p>}
    <button type="button" disabled={pending || !text.trim() || (text.trim() === segment.text && speaker === segment.speaker.confirmedUserId)} onClick={() => void save()}>{t("meet.minutes.save")}</button>
    <button type="button" disabled={pending} onClick={() => edit(false)}>{t("meet.minutes.cancel")}</button>
  </div>;
  return <>
    <p lang={segment.language}>{segment.text}</p>
    {segment.speaker.label && <p>{t("meet.transcript.estimatedVoice", { voice: segment.speaker.label })}</p>}
    {segment.speaker.confirmedUserId && <p>{t("meet.transcript.confirmedSpeaker")} <PersonName id={segment.speaker.confirmedUserId}/></p>}
    {writable && <button type="button" onClick={() => { setText(segment.text); setSpeaker(segment.speaker.confirmedUserId); setError(undefined); edit(true); }}>{t("meet.transcript.correct")}</button>}
  </>;
}
