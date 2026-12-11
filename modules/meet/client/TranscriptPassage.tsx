import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import { Pencil } from "@open-workspace/client-core/ui/icons";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";

export function TranscriptPassage({ transcript, revision, segment, writable, refresh, seek }: {
  transcript: string; revision: number; segment: TranscriptSegment; writable: boolean; refresh(): void; seek?: () => void;
}) {
  const t = useT(), [editing, edit] = useState(false);
  const [text, setText] = useState(segment.text), [speaker, setSpeaker] = useState(segment.speaker.confirmedUserId);
  const [pending, setPending] = useState(false), [error, setError] = useState<string>();
  const wordsChanged = text.trim() !== segment.text.trim(), speakerChanged = speaker !== segment.speaker.confirmedUserId;
  async function save() {
    setPending(true); setError(undefined);
    try {
      await callCapability("transcription.transcript.edit", { transcript, expectedRevision: revision, segmentId: segment.segmentId,
        ...(wordsChanged && { text }), ...(speakerChanged && { confirmedUserId: speaker ?? null }) });
      edit(false); refresh();
    } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }
  if (editing && writable) return <div>
    <label>{t("meet.transcript.words")}<textarea value={text} disabled={pending} onChange={event => setText(event.target.value)}/></label>
    <PeoplePicker kinds={["person"]} label={t("meet.transcript.chooseSpeaker")} disabled={pending} onPick={person => setSpeaker(person.id)}/>
    {speaker && <><PersonName id={speaker}/> <MaterialButton disabled={pending} onClick={() => setSpeaker(undefined)}>{t("meet.transcript.clearSpeaker")}</MaterialButton></>}
    {error && <p role="alert">{error}</p>}
    <MaterialButton variant="filled-tonal" disabled={pending || (wordsChanged ? !text.trim() : !speakerChanged)} onClick={() => void save()}>{t("meet.minutes.save")}</MaterialButton>
    <MaterialButton disabled={pending} onClick={() => edit(false)}>{t("meet.minutes.cancel")}</MaterialButton>
  </div>;
  return <>
    {segment.text && (seek ? <button type="button" className="mr-passage-words" lang={segment.language} onClick={seek}>{segment.text}</button>
      : <p lang={segment.language}>{segment.text}</p>)}
    {segment.evidence && <div>
      {segment.evidence.marks?.map(mark => <p key={mark}>{t(`meet.transcript.mark.${mark}`)}</p>)}
      {segment.evidence.whisper ? <details>
        <summary>{t("meet.transcript.recognitionSource", { model: segment.evidence.model })}</summary>
        {segment.evidence.whisper?.avg_logprob !== undefined && <p>{t("meet.transcript.avgLogprob", { value: String(segment.evidence.whisper.avg_logprob) })}</p>}
        {segment.evidence.whisper?.no_speech_prob !== undefined && <p>{t("meet.transcript.noSpeechProb", { value: String(segment.evidence.whisper.no_speech_prob) })}</p>}
      </details> : <p>{t("meet.transcript.recognitionSource", { model: segment.evidence.model })}</p>}
    </div>}
    {segment.speaker.label && <p>{t("meet.transcript.estimatedVoice", { voice: segment.speaker.label })}</p>}
    {segment.speaker.confirmedUserId && <p>{t("meet.transcript.confirmedSpeaker")} <PersonName id={segment.speaker.confirmedUserId}/></p>}
    {writable && <MaterialButton icon={Pencil} onClick={() => { setText(segment.text); setSpeaker(segment.speaker.confirmedUserId); setError(undefined); edit(true); }}>{t("meet.transcript.correct")}</MaterialButton>}
  </>;
}
