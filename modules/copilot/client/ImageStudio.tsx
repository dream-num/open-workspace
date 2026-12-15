import { useState } from "react";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { recordImplicitFeedbackSignal } from "@open-workspace/client-core/ai-feedback";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { capability, useOffered } from "./availability";

type Shape = "square" | "landscape" | "portrait";

interface ImageResult {
  outputId?: string;
  mode: "generate" | "edit";
  mediaType: string;
  data: string;
  width: number;
  height: number;
  shape: Shape;
  alt: string;
  prompt: string;
  notices?: string[];
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ImageStudio() {
  const t = useT();
  const offered = useOffered(capability("copilot.image.generate"));
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState("");
  const [shape, setShape] = useState<Shape>("square");
  const [editInstructions, setEditInstructions] = useState("");
  const [result, setResult] = useState<ImageResult>();
  const [busy, setBusy] = useState<"generate" | "edit">();
  const [error, setError] = useState<string>();

  async function generate() {
    if (!prompt.trim()) return;
    setBusy("generate");
    setError(undefined);
    try {
      const res = await callCapability<ImageResult>(capability("copilot.image.generate"), {
        prompt: prompt.trim(),
        ...(style.trim() ? { style: style.trim() } : {}),
        shape,
      });
      setResult(res);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function edit() {
    if (!editInstructions.trim()) return;
    const previousId = result?.outputId;
    setBusy("edit");
    setError(undefined);
    try {
      const res = await callCapability<ImageResult>(capability("copilot.image.edit"), {
        instructions: editInstructions.trim(),
        ...(result?.prompt ? { sourcePrompt: result.prompt } : prompt.trim() ? { sourcePrompt: prompt.trim() } : {}),
        ...(result?.data ? { sourceData: result.data } : {}),
        ...(style.trim() ? { style: style.trim() } : {}),
        shape,
      });
      if (previousId) void recordImplicitFeedbackSignal(previousId, "regenerated", "generated_image");
      setResult(res);
      setEditInstructions("");
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.images.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.images.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.images.subtitle")}</p>
      </div>
    </header>

    {typeof offered === "string" && <p className="cp-unavailable" role="status">{offered || t("copilot.bp29.common.modelUnavailable")}</p>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    <div className="cp-bp-card">
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.images.prompt")}</span>
        <textarea rows={3} value={prompt} disabled={Boolean(busy) || offered !== true} placeholder={t("copilot.bp29.images.promptPlaceholder")} onChange={(e) => setPrompt(e.target.value)}/>
      </label>
      <div className="cp-bp-row">
        <label className="cp-plan-field">
          <span>{t("copilot.bp29.images.style")}</span>
          <input type="text" value={style} disabled={Boolean(busy) || offered !== true} placeholder={t("copilot.bp29.images.stylePlaceholder")} onChange={(e) => setStyle(e.target.value)}/>
        </label>
        <label className="cp-plan-field">
          <span>{t("copilot.bp29.images.shape")}</span>
          <SelectControl value={shape} disabled={Boolean(busy) || offered !== true} onChange={(e) => setShape(e.target.value as Shape)}>
            <option value="square">{t("copilot.illustration.shape.square")}</option>
            <option value="landscape">{t("copilot.illustration.shape.landscape")}</option>
            <option value="portrait">{t("copilot.illustration.shape.portrait")}</option>
          </SelectControl>
        </label>
      </div>
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || offered !== true || !prompt.trim()} onClick={() => void generate()}>
          {t(busy === "generate" ? "copilot.bp29.images.generating" : "copilot.bp29.images.generate")}
        </button>
      </div>
    </div>

    {result && <article className="cp-bp-card" aria-label={t("copilot.bp29.images.preview")}>
      <div className="cp-bp-card-head">
        <h3>{t(result.mode === "edit" ? "copilot.bp29.images.editedPreview" : "copilot.bp29.images.preview")}</h3>
        <span className="cp-bp-badge">{result.width}×{result.height} · {result.mediaType}</span>
      </div>
      <img className="cp-bp-image" src={`data:${result.mediaType};base64,${result.data}`} alt={result.alt}/>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.images.editInstructions")}</span>
        <input type="text" value={editInstructions} disabled={Boolean(busy) || offered !== true} placeholder={t("copilot.bp29.images.editPlaceholder")} onChange={(e) => setEditInstructions(e.target.value)}/>
      </label>
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip" disabled={Boolean(busy) || offered !== true || !editInstructions.trim()} onClick={() => void edit()}>
          {t(busy === "edit" ? "copilot.bp29.images.editing" : "copilot.bp29.images.edit")}
        </button>
      </div>
      <AiFeedbackControls outputId={result.outputId ?? `copilot-image:${result.mode}`} outputKind="generated_image"/>
    </article>}
  </section>;
}
