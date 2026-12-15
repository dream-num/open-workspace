import { useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { capability } from "./availability";
import { docRevisionNow, type OpenDoc } from "./DocDraft";
import { revisionNow, type OpenDeck } from "./PresentationPlan";

/*
 * Illustrations in Slides and images in Docs (BP19; GEN-009, GEN-011, GEN-014; docs/ui/copilot.md): the person
 * describes a picture, optionally sets a visual style and aspect shape, previews the generated image before anything
 * changes, and clicks Insert to place it onto the selected slide or into the open document at its saved revision.
 */

type ImageShape = "landscape" | "square" | "portrait";

interface GeneratedImage {
  data: string;
  mediaType: string;
  width: number;
  height: number;
  shape: ImageShape;
  alt: string;
}

interface Preview {
  image: GeneratedImage;
  notices?: string[];
  revision: number;
  slideId?: string;
  beforeParagraph?: string;
}

export type IllustrationTarget =
  | { kind: "slide"; deck: OpenDeck }
  | { kind: "doc"; doc: OpenDoc };

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function IllustrationDraft({ target, onClose }: { target: IllustrationTarget; onClose(): void }) {
  const t = useT();
  const isSlide = target.kind === "slide";
  const outputId = target.kind === "slide" ? target.deck.id : target.doc.id;
  const titleKey = isSlide ? "copilot.illustration.slide.title" : "copilot.illustration.doc.title";
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState("");
  const [shape, setShape] = useState<ImageShape>(isSlide ? "landscape" : "square");
  const [useContext, setUseContext] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState<"drawing" | "placing">();
  const [error, setError] = useState<string>();
  const [inserted, setInserted] = useState(false);

  async function ask() {
    const regenerating = Boolean(preview);
    setBusy("drawing");
    setError(undefined);
    try {
      if (target.kind === "slide") {
        const now = revisionNow(target.deck);
        if ("reason" in now) { setError(t(now.reason)); setBusy(undefined); return; }
        const answer = await callCapability<{ image: GeneratedImage; slideId?: string; notices?: string[] }>(
          capability("office.slide.illustrate"),
          {
            id: target.deck.id,
            expectedRevision: now.revision,
            prompt,
            shape,
            ...(style.trim() ? { style: style.trim() } : {}),
            ...(now.slide ? { slideId: now.slide, useSlideContext: useContext } : {}),
          },
        );
        setPreview({
          image: answer.image,
          notices: answer.notices,
          revision: now.revision,
          ...(now.slide ? { slideId: now.slide } : {}),
        });
        if (regenerating) void recordImplicitFeedbackSignal(outputId, "regenerated", "generated_image");
      } else {
        const now = docRevisionNow(target.doc);
        if ("reason" in now) { setError(t(now.reason)); setBusy(undefined); return; }
        const answer = await callCapability<{ image: GeneratedImage; notices?: string[] }>(
          capability("office.doc.illustrate"),
          {
            id: target.doc.id,
            expectedRevision: now.revision,
            prompt,
            shape,
            ...(style.trim() ? { style: style.trim() } : {}),
            useDocContext: useContext,
          },
        );
        setPreview({
          image: answer.image,
          notices: answer.notices,
          revision: now.revision,
          ...(now.beforeParagraph ? { beforeParagraph: now.beforeParagraph } : {}),
        });
        if (regenerating) void recordImplicitFeedbackSignal(outputId, "regenerated", "generated_image");
      }
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  async function insert() {
    if (!preview) return;
    setBusy("placing");
    setError(undefined);
    try {
      if (target.kind === "slide") {
        await callCapability(capability("office.slide.image.place"), {
          id: target.deck.id,
          expectedRevision: preview.revision,
          data: preview.image.data,
          mediaType: preview.image.mediaType,
          alt: preview.image.alt,
          ...(preview.slideId ? { slideId: preview.slideId } : {}),
        });
      } else {
        await callCapability(capability("office.doc.image.place"), {
          id: target.doc.id,
          expectedRevision: preview.revision,
          data: preview.image.data,
          mediaType: preview.image.mediaType,
          alt: preview.image.alt,
          ...(preview.beforeParagraph ? { beforeParagraph: preview.beforeParagraph } : {}),
        });
      }
      void recordImplicitFeedbackSignal(outputId, "inserted", "generated_image");
      setInserted(true);
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  if (inserted) {
    return <section className="cp-plan" aria-label={t(titleKey)}>
      <h2 className="cp-plan-title">{t(titleKey)}</h2>
      <p role="status">{t(isSlide ? "copilot.illustration.slide.inserted" : "copilot.illustration.doc.inserted")}</p>
      <AiFeedbackControls outputId={outputId} outputKind="generated_image"/>
      <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
    </section>;
  }

  return <section className="cp-plan" aria-label={t(titleKey)}>
    <h2 className="cp-plan-title">{t(titleKey)}</h2>
    <label className="cp-plan-field"><span>{t("copilot.illustration.about")}</span>
      <textarea
        rows={3}
        value={prompt}
        maxLength={2000}
        disabled={Boolean(busy)}
        placeholder={t(isSlide ? "copilot.illustration.slide.example" : "copilot.illustration.doc.example")}
        onChange={(event) => setPrompt(event.target.value)}
      />
    </label>
    <label className="cp-plan-field"><span>{t("copilot.illustration.style")}</span>
      <input
        type="text"
        value={style}
        maxLength={200}
        disabled={Boolean(busy)}
        placeholder={t("copilot.illustration.styleExample")}
        onChange={(event) => setStyle(event.target.value)}
      />
    </label>
    <label className="cp-plan-field"><span>{t("copilot.illustration.shape")}</span>
      <SelectControl value={shape} disabled={Boolean(busy)} onChange={(event) => setShape(event.target.value as ImageShape)}>
        <option value="landscape">{t("copilot.illustration.shape.landscape")}</option>
        <option value="square">{t("copilot.illustration.shape.square")}</option>
        <option value="portrait">{t("copilot.illustration.shape.portrait")}</option>
      </SelectControl>
    </label>
    <label className="cp-plan-check">
      <input type="checkbox" checked={useContext} disabled={Boolean(busy)} onChange={(event) => setUseContext(event.target.checked)}/>
      {t(isSlide ? "copilot.illustration.slide.useContext" : "copilot.illustration.doc.useContext")}
    </label>
    {preview && <article className="cp-image-preview" aria-label={t("copilot.illustration.preview")}>
      <img src={`data:${preview.image.mediaType};base64,${preview.image.data}`} alt={preview.image.alt}/>
      <p className="cp-plan-note">{preview.image.alt}</p>
      {preview.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
      <AiFeedbackControls outputId={outputId} outputKind="generated_image"/>
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "drawing" ? "copilot.illustration.drawing" : "copilot.illustration.placing")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !prompt.trim()} onClick={() => void ask()}>
        {t(preview ? "copilot.illustration.again" : "copilot.illustration.create")}
      </button>
      {preview && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void insert()}>
        {t("copilot.illustration.insert")}
      </button>}
      <button type="button" className="cp-chip" disabled={busy === "placing"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
