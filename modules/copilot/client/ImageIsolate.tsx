import { useState, type ChangeEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { capability } from "./availability";
import { docRevisionNow, type OpenDoc } from "./DocDraft";
import { revisionNow, type OpenDeck } from "./PresentationPlan";

/*
 * Isolate an image subject in Docs and Slides (BP28; SAI-007): accepts a local PNG, JPEG or WebP upload, isolates
 * the foreground subject through the configured image model, previews the transparent PNG on a checkerboard
 * background, and inserts it at the saved revision.
 */

export type IsolateTarget =
  | { kind: "doc"; doc: OpenDoc }
  | { kind: "slide"; deck: OpenDeck };

interface IsolatedImage {
  data: string;
  mediaType: string;
  width: number;
  height: number;
  hasTransparency: boolean;
  alt: string;
}

interface Preview {
  image: IsolatedImage;
  notices?: string[];
  revision: number;
  slideId?: string;
  beforeParagraph?: string;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function readFileAsBase64(file: File, errors: { read: string; invalid: string }): Promise<{ data: string; mediaType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(errors.read));
    reader.onload = () => {
      const text = String(reader.result ?? "");
      const comma = text.indexOf(",");
      if (comma < 0) { reject(new Error(errors.invalid)); return; }
      resolve({ data: text.slice(comma + 1), mediaType: file.type || "image/png" });
    };
    reader.readAsDataURL(file);
  });
}

export function ImageIsolate({ target, onClose }: { target: IsolateTarget; onClose(): void }) {
  const t = useT();
  const isSlide = target.kind === "slide";
  const [source, setSource] = useState<{ name: string; data: string; mediaType: string }>();
  const [subject, setSubject] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState<"isolating" | "placing">();
  const [error, setError] = useState<string>();
  const [inserted, setInserted] = useState(false);

  async function pickFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError(undefined);
    try {
      const encoded = await readFileAsBase64(file, {
        read: t("copilot.imageIsolate.readError"),
        invalid: t("copilot.imageIsolate.invalidData"),
      });
      setSource({ name: file.name, ...encoded });
      setPreview(undefined);
    } catch (failure) {
      setError(message(failure));
    }
  }

  async function isolate() {
    if (!source) return;
    setBusy("isolating");
    setError(undefined);
    try {
      if (target.kind === "slide") {
        const now = revisionNow(target.deck);
        if ("reason" in now) { setError(t(now.reason)); setBusy(undefined); return; }
        const answer = await callCapability<{ image: IsolatedImage; notices?: string[] }>(capability("office.image.isolate"), {
          id: target.deck.id,
          expectedRevision: now.revision,
          data: source.data,
          mediaType: source.mediaType,
          ...(subject.trim() ? { subject: subject.trim() } : {}),
        });
        setPreview({ image: answer.image, notices: answer.notices, revision: now.revision, ...(now.slide ? { slideId: now.slide } : {}) });
      } else {
        const now = docRevisionNow(target.doc);
        if ("reason" in now) { setError(t(now.reason)); setBusy(undefined); return; }
        const answer = await callCapability<{ image: IsolatedImage; notices?: string[] }>(capability("office.image.isolate"), {
          id: target.doc.id,
          expectedRevision: now.revision,
          data: source.data,
          mediaType: source.mediaType,
          ...(subject.trim() ? { subject: subject.trim() } : {}),
        });
        setPreview({ image: answer.image, notices: answer.notices, revision: now.revision, ...(now.beforeParagraph ? { beforeParagraph: now.beforeParagraph } : {}) });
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
      setInserted(true);
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  if (inserted) return <section className="cp-plan" aria-label={t("copilot.imageIsolate.title")}>
    <h2 className="cp-plan-title">{t("copilot.imageIsolate.title")}</h2>
    <p role="status">{t(isSlide ? "copilot.illustration.slide.inserted" : "copilot.illustration.doc.inserted")}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.imageIsolate.title")}>
    <h2 className="cp-plan-title">{t("copilot.imageIsolate.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.imageIsolate.file")}</span>
      <input type="file" accept="image/png,image/jpeg,image/webp" disabled={Boolean(busy)} onChange={(event) => void pickFile(event)}/>
    </label>
    {source && <p className="cp-plan-note">{source.name}</p>}
    <label className="cp-plan-field"><span>{t("copilot.imageIsolate.subject")}</span>
      <input type="text" value={subject} maxLength={300} disabled={Boolean(busy)} placeholder={t("copilot.imageIsolate.subjectExample")} onChange={(event) => setSubject(event.target.value)}/>
    </label>
    {preview && <article className="cp-image-preview" aria-label={t("copilot.imageIsolate.preview")}>
      <div className="cp-checkerboard">
        <img src={`data:${preview.image.mediaType};base64,${preview.image.data}`} alt={preview.image.alt}/>
      </div>
      <p className="cp-plan-note">{preview.image.hasTransparency ? t("copilot.imageIsolate.transparentReady") : preview.image.alt}</p>
      {preview.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "placing" ? "copilot.illustration.placing" : "copilot.imageIsolate.working")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !source} onClick={() => void isolate()}>{t(preview ? "copilot.illustration.again" : "copilot.imageIsolate.run")}</button>
      {preview && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void insert()}>{t("copilot.illustration.insert")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "placing"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
