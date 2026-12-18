import { useCallback, useEffect, useState } from "react";
import { ReadOnlyAnswer } from "./Answer";
import { AiFeedbackControls } from "@open-workspace/client-core/AiFeedbackControls";
import { AiFeedbackRequestBar } from "@open-workspace/client-core/AiFeedbackRequestBar";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { CopilotGemView } from "@open-workspace/core/outside-connections";
import { capability, useOffered } from "./availability";

interface OfferedConnectorOption {
  id: string;
  name: string;
  kind: string;
}

interface GemRunAnswer {
  outputId?: string;
  gemId: string;
  gemName: string;
  prompt: string;
  answer: string;
  sourcesUsed: string[];
  citations: { source: string; title: string; excerpt: string; connectionName?: string; operation?: string; sentArguments?: Record<string, unknown> }[];
  notices?: string[];
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function GemsPanel() {
  const t = useT();
  const runOffered = useOffered(capability("copilot.gem.run"));
  const [gems, setGems] = useState<CopilotGemView[]>([]);
  const [connectors, setConnectors] = useState<OfferedConnectorOption[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [scope, setScope] = useState<"personal" | "organization">("personal");
  const [sourceFilesText, setSourceFilesText] = useState("");
  const [selectedConnectors, setSelectedConnectors] = useState<string[]>([]);

  const [prompt, setPrompt] = useState("");
  const [answer, setAnswer] = useState<GemRunAnswer>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      const [gemRes, connRes] = await Promise.all([
        callCapability<{ gems: CopilotGemView[] }>(capability("copilot.gem.list"), {}),
        callCapability<{ connectors: OfferedConnectorOption[] }>(capability("automation.connector.list"), {}).catch(() => ({ connectors: [] })),
      ]);
      setGems(gemRes.gems);
      setConnectors(connRes.connectors);
      setSelectedId((prev) => prev && gemRes.gems.some((g) => g.id === prev) ? prev : gemRes.gems[0]?.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const selected = gems.find((g) => g.id === selectedId);

  async function saveGem() {
    setBusy("save");
    setError(undefined);
    try {
      const sourceFiles = sourceFilesText.split(",").map((s) => s.trim()).filter(Boolean);
      const res = await callCapability<{ gem: CopilotGemView }>(capability("copilot.gem.create"), {
        name,
        description,
        instructions,
        scope,
        sourceFiles,
        connectorIds: selectedConnectors,
      });
      setCreating(false);
      setName("");
      setDescription("");
      setInstructions("");
      setSourceFilesText("");
      setSelectedConnectors([]);
      await load();
      setSelectedId(res.gem.id);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function deleteGem(id: string) {
    setBusy("delete");
    setError(undefined);
    try {
      await callCapability(capability("copilot.gem.delete"), { id });
      setAnswer(undefined);
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  async function runGem() {
    if (!selected || !prompt.trim()) return;
    setBusy("run");
    setError(undefined);
    try {
      const res = await callCapability<GemRunAnswer>(capability("copilot.gem.run"), {
        id: selected.id,
        prompt: prompt.trim(),
      });
      setAnswer(res);
    } catch (failure) {
      setError(errorText(failure));
    }
    setBusy(undefined);
  }

  const toggleConnector = (id: string) => {
    setSelectedConnectors((prev) => prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]);
  };

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.gems.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.gems.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.gems.subtitle")}</p>
      </div>
      <button type="button" className="cp-chip" onClick={() => { setCreating((v) => !v); setError(undefined); }}>
        {t(creating ? "copilot.bp29.common.cancel" : "copilot.bp29.gems.new")}
      </button>
    </header>

    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    {creating && <div className="cp-bp-card">
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.gems.name")}</span>
        <input type="text" value={name} maxLength={120} placeholder={t("copilot.bp29.gems.namePlaceholder")} onChange={(e) => setName(e.target.value)}/>
      </label>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.gems.description")}</span>
        <input type="text" value={description} maxLength={500} placeholder={t("copilot.bp29.gems.descriptionPlaceholder")} onChange={(e) => setDescription(e.target.value)}/>
      </label>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.gems.instructions")}</span>
        <textarea rows={4} value={instructions} maxLength={8000} placeholder={t("copilot.bp29.gems.instructionsPlaceholder")} onChange={(e) => setInstructions(e.target.value)}/>
      </label>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.gems.scope")}</span>
        <SelectControl value={scope} onChange={(e) => setScope(e.target.value as "personal" | "organization")}>
          <option value="personal">{t("copilot.bp29.scope.personal")}</option>
          <option value="organization">{t("copilot.bp29.scope.organization")}</option>
        </SelectControl>
      </label>
      <label className="cp-plan-field">
        <span>{t("copilot.bp29.gems.sourceFiles")}</span>
        <input type="text" value={sourceFilesText} placeholder={t("copilot.bp29.gems.sourceFilesPlaceholder")} onChange={(e) => setSourceFilesText(e.target.value)}/>
      </label>
      {connectors.length > 0 && <fieldset className="cp-bp-fieldset">
        <legend>{t("copilot.bp29.gems.connectors")}</legend>
        {connectors.map((conn) => <label key={conn.id} className="cp-plan-check">
          <input type="checkbox" checked={selectedConnectors.includes(conn.id)} onChange={() => toggleConnector(conn.id)}/>
          <span>{conn.name} ({conn.kind})</span>
        </label>)}
      </fieldset>}
      <div className="cp-plan-actions">
        <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || !name.trim() || !instructions.trim()} onClick={() => void saveGem()}>
          {t("copilot.bp29.gems.create")}
        </button>
      </div>
    </div>}

    {gems.length === 0
      ? <p className="cp-note">{t("copilot.bp29.gems.empty")}</p>
      : <div className="cp-bp-grid">
        <ul className="cp-bp-list" aria-label={t("copilot.bp29.gems.list")}>
          {gems.map((gem) => <li key={gem.id} className={gem.id === selected?.id ? "cp-bp-item active" : "cp-bp-item"}>
            <button type="button" className="cp-bp-select" onClick={() => { setSelectedId(gem.id); setAnswer(undefined); }}>
              <strong>{gem.name}</strong>
              <span className="cp-bp-badge">{t(gem.scope === "organization" ? "copilot.bp29.scope.organization" : "copilot.bp29.scope.personal")}</span>
              {gem.description && <small>{gem.description}</small>}
            </button>
          </li>)}
        </ul>

        {selected && <div className="cp-bp-card">
          <div className="cp-bp-card-head">
            <div>
              <h3>{selected.name}</h3>
              {selected.description && <p className="cp-note">{selected.description}</p>}
            </div>
            <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void deleteGem(selected.id)}>
              {t("copilot.bp29.common.delete")}
            </button>
          </div>
          <pre className="cp-role-instructions">{selected.instructions}</pre>
          {typeof runOffered === "string" && <p className="cp-unavailable" role="status">{runOffered || t("copilot.bp29.common.modelUnavailable")}</p>}
          <label className="cp-plan-field">
            <span>{t("copilot.bp29.gems.prompt")}</span>
            <textarea rows={3} value={prompt} disabled={Boolean(busy) || runOffered !== true} placeholder={t("copilot.bp29.gems.promptPlaceholder")} onChange={(e) => setPrompt(e.target.value)}/>
          </label>
          <div className="cp-plan-actions">
            <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || runOffered !== true || !prompt.trim()} onClick={() => void runGem()}>
              {t(busy === "run" ? "copilot.bp29.gems.running" : "copilot.bp29.gems.run")}
            </button>
          </div>
          {answer && <article className="cp-bp-result" aria-label={t("copilot.bp29.gems.answer")}>
            <h4>{t("copilot.bp29.gems.answer")}</h4>
            <div className="cp-bp-answer"><ReadOnlyAnswer text={answer.answer}/></div>
            {answer.citations.length > 0 && <ul className="cp-bp-citations">
              {answer.citations.map((cite, idx) => <li key={`${cite.source}-${idx}`}>
                <strong>{cite.title}</strong> ({cite.source}): {cite.excerpt}
              </li>)}
            </ul>}
            <AiFeedbackControls outputId={answer.outputId ?? `${answer.gemId}:${answer.prompt.slice(0, 40)}`} outputKind="gem"/>
            <AiFeedbackRequestBar
              outputId={answer.outputId ?? `${answer.gemId}:${answer.prompt.slice(0, 40)}`}
              outputKind="gem"
              featureId="copilot"
              skillId={answer.gemId}
            />
          </article>}
        </div>}
      </div>}
  </section>;
}
