import { useId } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { RefreshCw, RotateCcw, SlidersHorizontal } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { AGENT_COLOR, agentColors, agentEyes, agentPalette, agentShapes, randomFace, type AgentFace } from "@open-workspace/copilot-contracts";

/** Curated 7-swatch primary row shown directly on the identity card (never wraps on desktop). */
const PRIMARY_COLOR_NAMES = ["blue", "teal", "green", "amber", "red", "purple", "pink"] as const;
const primaryColors = PRIMARY_COLOR_NAMES
  .map((name) => agentColors.find((entry) => entry.name === name))
  .filter((entry): entry is (typeof agentColors)[number] => Boolean(entry));
const extraColors = agentColors.filter((entry) => !PRIMARY_COLOR_NAMES.includes(entry.name as (typeof PRIMARY_COLOR_NAMES)[number]));

/** Compact button that draws a fresh random look within the workspace avatar set. */
export function FaceShuffleButton({ onShuffle, disabled }: { onShuffle(): void; disabled?: boolean }) {
  const t = useT();
  return <button type="button" className="cp-shuffle-btn" disabled={disabled} onClick={onShuffle}>
    <RefreshCw size={16} aria-hidden="true"/>
    <span>{t("copilot.agent.shuffle")}</span>
  </button>;
}

export function FaceControls({ face, first, onChange, disabled, showShuffle = true, compact = false }: {
  face: AgentFace;
  first: AgentFace;
  onChange(face: AgentFace): void;
  disabled?: boolean;
  showShuffle?: boolean;
  compact?: boolean;
}) {
  const t = useT();
  const shapeId = useId();
  const bodyColorValue = AGENT_COLOR.test(face.color) ? face.color : agentPalette[0];
  const eyesColorValue = AGENT_COLOR.test(face.eyes) ? face.eyes : agentEyes[0];

  if (!compact) {
    return <fieldset className="cp-field cp-face-controls" disabled={disabled}>
      <legend>{t("copilot.agent.face")}</legend>
      <label htmlFor={shapeId}>{t("copilot.agent.shape")}</label>
      <SelectControl id={shapeId} value={face.shape} onChange={(event) => onChange({ ...face, shape: event.target.value as AgentFace["shape"] })}>
        {agentShapes.map((shape) => <option key={shape} value={shape}>{t(`copilot.shape.${shape}`)}</option>)}
      </SelectControl>
      <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.color")}>
        {agentColors.map(({ value: color, name }) => <button key={color} type="button" role="radio" className="cp-swatch" style={{ background: color }} aria-checked={face.color.toLowerCase() === color.toLowerCase()}
          aria-label={t(`copilot.color.${name}`)} title={t(`copilot.color.${name}`)} onClick={() => onChange({ ...face, color })}/>)}
        <label className="cp-other-color">{t("copilot.agent.otherColor")}
          <input type="color" value={bodyColorValue} onChange={(event) => onChange({ ...face, color: event.target.value })}/></label>
      </div>
      <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.eyes")}>
        {agentEyes.map((color) => <button key={color} type="button" role="radio" className="cp-swatch" style={{ background: color }} aria-checked={face.eyes.toLowerCase() === color.toLowerCase()}
          aria-label={t(color === agentEyes[0] ? "copilot.agent.eyesDark" : "copilot.agent.eyesLight")} onClick={() => onChange({ ...face, eyes: color })}/>)}
        <label className="cp-other-color">{t("copilot.agent.otherEyes")}
          <input type="color" value={eyesColorValue} onChange={(event) => onChange({ ...face, eyes: event.target.value })}/></label>
      </div>
      <div className="cp-face-actions">
        <button type="button" className="secondary" onClick={() => onChange(randomFace())}>{t("copilot.agent.random")}</button>
        <button type="button" className="secondary" onClick={() => onChange(first)}>{t("copilot.agent.reset")}</button>
      </div>
      <p className="cp-in-effect">{t("copilot.agent.noUpload")}</p>
    </fieldset>;
  }

  return <div className="cp-face-controls" role="group" aria-label={t("copilot.agent.face")} aria-disabled={disabled || undefined}>
    <div className="cp-face-primary">
      <span className="cp-face-label">{t("copilot.agent.color")}</span>
      <div className="cp-face-primary-row">
        <div className="cp-swatches cp-swatches-row" role="radiogroup" aria-label={t("copilot.agent.color")}>
          {primaryColors.map(({ value: color, name }) => <button
            key={color}
            type="button"
            role="radio"
            className="cp-swatch"
            style={{ background: color }}
            disabled={disabled}
            aria-checked={face.color.toLowerCase() === color.toLowerCase()}
            aria-label={t(`copilot.color.${name}`)}
            title={t(`copilot.color.${name}`)}
            onClick={() => onChange({ ...face, color })}
          />)}
        </div>
        {showShuffle && <FaceShuffleButton disabled={disabled} onShuffle={() => onChange(randomFace())}/>}
      </div>
    </div>

    <details className="cp-face-more">
      <summary className="cp-face-more-toggle">
        <SlidersHorizontal size={16} aria-hidden="true"/>
        <span>{t("copilot.agent.moreAppearance")}</span>
      </summary>
      <div className="cp-face-more-body">
        <div className="cp-field">
          <label htmlFor={shapeId}>{t("copilot.agent.shape")}</label>
          <SelectControl
            id={shapeId}
            value={face.shape}
            disabled={disabled}
            onChange={(event) => onChange({ ...face, shape: event.target.value as AgentFace["shape"] })}
          >
            {agentShapes.map((shape) => <option key={shape} value={shape}>{t(`copilot.shape.${shape}`)}</option>)}
          </SelectControl>
        </div>

        <div className="cp-face-subrow">
          <span className="cp-face-sublabel">{t("copilot.agent.moreColors")}</span>
          <div className="cp-swatches" role="group" aria-label={t("copilot.agent.moreColors")}>
            {extraColors.map(({ value: color, name }) => <button
              key={color}
              type="button"
              role="radio"
              className="cp-swatch"
              style={{ background: color }}
              disabled={disabled}
              aria-checked={face.color.toLowerCase() === color.toLowerCase()}
              aria-label={t(`copilot.color.${name}`)}
              title={t(`copilot.color.${name}`)}
              onClick={() => onChange({ ...face, color })}
            />)}
            <label className="cp-color-trigger" data-disabled={disabled || undefined}>
              <span className="cp-color-dot" style={{ background: bodyColorValue }} aria-hidden="true"/>
              <span>{t("copilot.agent.otherColor")}</span>
              <input
                type="color"
                disabled={disabled}
                aria-label={t("copilot.agent.otherColor")}
                value={bodyColorValue}
                onChange={(event) => onChange({ ...face, color: event.target.value })}
              />
            </label>
          </div>
        </div>

        <div className="cp-face-subrow">
          <span className="cp-face-sublabel">{t("copilot.agent.eyes")}</span>
          <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.eyes")}>
            {agentEyes.map((color) => <button
              key={color}
              type="button"
              role="radio"
              className="cp-swatch"
              style={{ background: color }}
              disabled={disabled}
              aria-checked={face.eyes.toLowerCase() === color.toLowerCase()}
              aria-label={t(color === agentEyes[0] ? "copilot.agent.eyesDark" : "copilot.agent.eyesLight")}
              title={t(color === agentEyes[0] ? "copilot.agent.eyesDark" : "copilot.agent.eyesLight")}
              onClick={() => onChange({ ...face, eyes: color })}
            />)}
            <label className="cp-color-trigger" data-disabled={disabled || undefined}>
              <span className="cp-color-dot" style={{ background: eyesColorValue }} aria-hidden="true"/>
              <span>{t("copilot.agent.otherEyes")}</span>
              <input
                type="color"
                disabled={disabled}
                aria-label={t("copilot.agent.otherEyes")}
                value={eyesColorValue}
                onChange={(event) => onChange({ ...face, eyes: event.target.value })}
              />
            </label>
          </div>
        </div>

        <div className="cp-face-more-footer">
          <button type="button" className="cp-face-reset" disabled={disabled} onClick={() => onChange(first)}>
            <RotateCcw size={14} aria-hidden="true"/>
            <span>{t("copilot.agent.reset")}</span>
          </button>
          <p className="cp-in-effect">{t("copilot.agent.noUpload")}</p>
        </div>
      </div>
    </details>
  </div>;
}
