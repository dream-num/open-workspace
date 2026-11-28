import { useId } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { AGENT_COLOR, agentColors, agentEyes, agentPalette, agentShapes, randomFace, type AgentFace } from "@open-workspace/copilot-contracts";

export function FaceControls({ face, first, onChange, disabled }: {
  face: AgentFace; first: AgentFace; onChange(face: AgentFace): void; disabled?: boolean;
}) {
  const t = useT();
  const shapeId = useId();
  return <fieldset className="cp-field cp-face-controls" disabled={disabled}>
    <legend>{t("copilot.agent.face")}</legend>
    <label htmlFor={shapeId}>{t("copilot.agent.shape")}</label>
    <select id={shapeId} value={face.shape} onChange={(event) => onChange({ ...face, shape: event.target.value as AgentFace["shape"] })}>
      {agentShapes.map((shape) => <option key={shape} value={shape}>{t(`copilot.shape.${shape}`)}</option>)}
    </select>
    <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.color")}>
      {agentColors.map(({ value: color, name }) => <button key={color} type="button" role="radio" className="cp-swatch" style={{ background: color }} aria-checked={face.color === color}
        aria-label={t(`copilot.color.${name}`)} title={color} onClick={() => onChange({ ...face, color })}/>)}
      <label className="cp-other-color">{t("copilot.agent.otherColor")}
        <input type="color" value={AGENT_COLOR.test(face.color) ? face.color : agentPalette[0]} onChange={(event) => onChange({ ...face, color: event.target.value })}/></label>
    </div>
    <div className="cp-swatches" role="radiogroup" aria-label={t("copilot.agent.eyes")}>
      {agentEyes.map((color) => <button key={color} type="button" role="radio" className="cp-swatch" style={{ background: color }} aria-checked={face.eyes === color}
        aria-label={t(color === agentEyes[0] ? "copilot.agent.eyesDark" : "copilot.agent.eyesLight")} onClick={() => onChange({ ...face, eyes: color })}/>)}
      <label className="cp-other-color">{t("copilot.agent.otherEyes")}
        <input type="color" value={face.eyes} onChange={(event) => onChange({ ...face, eyes: event.target.value })}/></label>
    </div>
    <div className="cp-face-actions">
      <button type="button" className="secondary" onClick={() => onChange(randomFace())}>{t("copilot.agent.random")}</button>
      <button type="button" className="secondary" onClick={() => onChange(first)}>{t("copilot.agent.reset")}</button>
    </div>
    <p className="cp-in-effect">{t("copilot.agent.noUpload")}</p>
  </fieldset>;
}
