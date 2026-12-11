import { useState, type FormEvent, type KeyboardEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Crop, Send, X } from "@open-workspace/client-core/ui/icons";
import { MAX_PROMPT } from "@open-workspace/media-contracts/asks";
import { middle } from "./AreaFrame";
import { change, type Change } from "./changes";
import type { ImageStore } from "./store";
import { NO_WORDS, TextForm } from "./TextForm";

/*
 * What a model can do to the picture, under it, as Google Pics has its prompt there (docs/ui/media.md): shown only where
 * the workspace has a model for it. While the model works it says what is being done, and offers to stop it.
 */

const WORKING: Record<Change, string> = { prompt: "images.change.prompt.working", text: "images.change.text.working", background: "images.change.background.working" };

export function ChangeBar({ store }: { store: ImageStore }) {
  const t = useT();
  const [prompt, setPrompt] = useState("");
  const [writing, setWriting] = useState(false), [words, setWords] = useState(NO_WORDS);
  const { working, problem, offers, area, transform } = store;
  if (!offers.size && !problem) return null;
  const ask = async (event: FormEvent) => {
    event.preventDefault();
    const words = prompt.trim();
    if (words && await change(store, "prompt", { prompt: words, ...(area ? { area } : {}) })) setPrompt("");
  };
  // Enter sends, as in a conversation; with Shift it starts a line, and while a word is being composed it ends that.
  const send = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) void ask(event);
  };
  return <footer className="mi-change" data-testid="image-change">
    {problem && <p className="mi-problem" role="alert">{problem}
      <button type="button" className="mi-plain" aria-label={t("images.change.dismiss")} title={t("images.change.dismiss")} onClick={() => store.rest()}><X size={18}/></button></p>}
    {working ? <div className="mi-working">
      <span role="status">{t(working.cancelling ? "images.change.cancelling" : WORKING[working.change])}</span>
      <button type="button" className="mi-chip" disabled={working.cancelling} onClick={() => working.cancel()}>{t("images.change.cancel")}</button>
    </div> : offers.size > 0 && !store.readOnly && <>
      <div className="mi-ratios" role="group" aria-label={t("images.change.title")}>
        {offers.has("prompt") && <button type="button" className="mi-chip mi-marked" aria-pressed={Boolean(area)} disabled={store.locked}
          onClick={() => store.setArea(area || !transform ? undefined : middle(transform.frame))}><Crop size={18}/>{t("images.change.area")}</button>}
        {offers.has("text") && <button type="button" className="mi-chip" aria-pressed={writing} disabled={store.locked} onClick={() => setWriting(!writing)}>{t("images.change.text")}</button>}
        {offers.has("background") && <button type="button" className="mi-chip" disabled={store.locked} onClick={() => void change(store, "background")}>{t("images.change.background")}</button>}
      </div>
      {writing && offers.has("text") ? <TextForm store={store} words={words} onWords={setWords} onDone={() => { setWriting(false); setWords(NO_WORDS); }}/> : offers.has("prompt") && <form className="mi-ask" onSubmit={(event) => void ask(event)}>
        <textarea rows={1} maxLength={MAX_PROMPT} value={prompt} aria-label={t(area ? "images.change.prompt.area" : "images.change.prompt")} placeholder={t(area ? "images.change.prompt.area" : "images.change.prompt")}
          onChange={(event) => setPrompt(event.currentTarget.value)} onKeyDown={send}/>
        <button type="submit" className="mi-done" disabled={!prompt.trim() || store.locked} aria-label={t("images.change.send")} title={t("images.change.send")}><Send size={20}/></button>
      </form>}
      <p className="mi-sent">{t("images.change.sent")}</p>
    </>}
  </footer>;
}
