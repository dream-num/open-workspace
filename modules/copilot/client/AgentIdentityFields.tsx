import { useId, type ComponentProps } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { RefreshCw } from "@open-workspace/client-core/ui/icons";
import { AGENT_NAME_MAX, namesFor, randomFace } from "@open-workspace/copilot-contracts";
import { FaceControls, FaceShuffleButton } from "./FaceControls";
import { AgentFaceView } from "./face";
import "./copilot.css";

type IdentityProps = ComponentProps<NonNullable<AppManifest["AgentIdentityFields"]>>;

/** Onboarding and Chat use the same name and face fields. Only onboarding adds a persona. */
export default function AgentIdentityFields({ seed, label, name, face, first, disabled, still, thinking, children, onName, onFace }: IdentityProps) {
  const t = useT();
  const locale = useLocale();
  const nameId = useId();

  function shuffleName() {
    const pool = namesFor(locale);
    const trimmed = name.trim();
    const candidates = pool.filter((candidate) => candidate !== trimmed);
    const next = candidates[Math.floor(Math.random() * candidates.length)] ?? pool[0];
    if (next) onName(next);
  }

  return <div className="cp-identity-card">
    <div className="cp-identity-avatar">
      <AgentFaceView
        face={face}
        seed={seed}
        size={112}
        state={thinking ? "thinking" : "idle"}
        mood="happy"
        label={label}
        still={still}
      />
      <FaceShuffleButton disabled={disabled} onShuffle={() => onFace(randomFace())}/>
    </div>

    <div className="cp-identity-fields">
      <div className="cp-field">
        <label htmlFor={nameId}>{t("copilot.agent.name")}</label>
        <div className="cp-name-row">
          <input
            id={nameId}
            type="text"
            value={name}
            maxLength={AGENT_NAME_MAX}
            required
            disabled={disabled}
            onChange={(event) => onName(event.target.value)}
          />
          <button
            type="button"
            className="cp-name-shuffle"
            disabled={disabled}
            aria-label={t("copilot.setup.agent.shuffleName")}
            title={t("copilot.setup.agent.shuffleName")}
            onClick={shuffleName}
          >
            <RefreshCw size={16} aria-hidden="true"/>
          </button>
        </div>
      </div>

      {children}

      <FaceControls
        compact
        face={face}
        first={first}
        showShuffle={false}
        disabled={disabled}
        onChange={onFace}
      />
    </div>
  </div>;
}
