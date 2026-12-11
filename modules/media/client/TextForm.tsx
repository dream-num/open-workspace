import type { FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { MAX_TEXT } from "@open-workspace/media-contracts/asks";
import { change } from "./changes";
import type { ImageStore } from "./store";

/*
 * The text in the picture: what it says now and what it is to say. With the first left empty text is added, with the
 * second left empty it is removed, and a selected area says where, whichever it is.
 */
export interface Words { find: string; text: string }
export const NO_WORDS: Words = { find: "", text: "" };

/** The fields are the bar's, which shows something else while the model works and has them again if it failed. */
export function TextForm({ store, words, onWords, onDone }: { store: ImageStore; words: Words; onWords(words: Words): void; onDone(): void }) {
  const t = useT(), { find, text } = words;
  const { area } = store, ready = Boolean(find.trim() || text.trim() || area);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (ready && await change(store, "text", { text: text.trim(), ...(find.trim() ? { find: find.trim() } : {}), ...(area ? { area } : {}) })) onDone();
  };
  return <form className="mi-text" onSubmit={(event) => void submit(event)} data-testid="image-text">
    <label>{t("images.text.find")}<input maxLength={MAX_TEXT} value={find} placeholder={t("images.text.find.empty")} onChange={(event) => onWords({ ...words, find: event.currentTarget.value })}/></label>
    <label>{t("images.text.text")}<input maxLength={MAX_TEXT} value={text} placeholder={t("images.text.text.empty")} onChange={(event) => onWords({ ...words, text: event.currentTarget.value })}/></label>
    <button type="submit" className="mi-pill mi-done" disabled={!ready || store.locked}>{t("images.text.apply")}</button>
  </form>;
}
