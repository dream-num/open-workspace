import { useEffect, useState, type FormEvent } from "react";
import type { ChatMessage } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { DecisionStanceProposalTarget } from "@open-workspace/client-core/decision-stance-slot";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { Dialog } from "./Dialogs";

const CHAT_MESSAGE_RESOURCE = ["chat", "message"].join(".");

export function ProposeForDecisionDialog({
  workspace,
  conversationId,
  message,
  onProposed,
  onClose,
}: {
  workspace: string;
  conversationId: string;
  message: ChatMessage;
  onProposed(messageId: string, target: DecisionStanceProposalTarget): void;
  onClose(): void;
}) {
  const t = useT();
  const [decisions, setDecisions] = useState<DecisionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [decisionId, setDecisionId] = useState("");
  const [optionId, setOptionId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void callCapability<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      states: ["open", "preparing", "ready"],
      limit: 50,
    })
      .then((res) => {
        if (!live) return;
        const withOptions = res.decisions.filter((d) => d.options.length > 0);
        setDecisions(withOptions);
        if (withOptions[0]) {
          setDecisionId(withOptions[0].id);
          setOptionId(withOptions[0].options[0]?.id ?? "");
        }
      })
      .catch((failure) => {
        if (live) setError(errorText(failure));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, []);

  const selectedDecision = decisions.find((d) => d.id === decisionId);
  const selectedOption = selectedDecision?.options.find((o) => o.id === optionId);

  function handleDecisionChange(nextId: string) {
    setDecisionId(nextId);
    const dec = decisions.find((d) => d.id === nextId);
    setOptionId(dec?.options[0]?.id ?? "");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!selectedDecision || !selectedOption || busy) return;
    setBusy(true);
    setError("");
    try {
      const snippet = (message.text ?? "").trim().replace(/\s+/g, " ").slice(0, 240);
      const anchor: PinnedAnchor = {
        resource: { workspace, type: CHAT_MESSAGE_RESOURCE, id: message.id },
        anchor: {
          kind: "message",
          conversation: conversationId,
          ...(message.thread ? { thread: message.thread } : {}),
          ...(snippet ? { quote: { exact: snippet } } : {}),
        },
        revision: String(message.edited ?? message.sentAt),
      };
      const result = await callCapability<{
        proposal: {
          id: string;
          decisionId: string;
          optionId: string;
          optionVersion: number;
          anchor: PinnedAnchor;
        };
      }>("decisions.stance.propose", {
        decisionId: selectedDecision.id,
        optionId: selectedOption.id,
        optionVersion: selectedOption.currentVersion,
        sourceKind: "chat_message",
        sourceId: `${conversationId}:${message.id}`,
        anchor,
      });
      onProposed(message.id, {
        decisionId: result.proposal.decisionId,
        optionId: result.proposal.optionId,
        optionVersion: result.proposal.optionVersion,
        proposalEvidenceId: result.proposal.id,
        anchor: result.proposal.anchor,
        sourceKind: "chat",
      });
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t("chat.proposeForDecision.title")} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} data-testid="chat-propose-dialog">
        {loading ? (
          <p role="status">{t("chat.proposeForDecision.loading")}</p>
        ) : decisions.length === 0 ? (
          <p>{t("chat.proposeForDecision.empty")}</p>
        ) : (
          <>
            <label className="ch-field">
              <span>{t("chat.proposeForDecision.decision")}</span>
              <SelectControl
                value={decisionId}
                disabled={busy}
                data-testid="chat-propose-decision-select"
                onChange={(e) => handleDecisionChange(e.target.value)}
              >
                {decisions.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.question}
                  </option>
                ))}
              </SelectControl>
            </label>
            {selectedDecision && (
              <label className="ch-field">
                <span>{t("chat.proposeForDecision.option")}</span>
                <SelectControl
                  value={optionId}
                  disabled={busy}
                  data-testid="chat-propose-option-select"
                  onChange={(e) => setOptionId(e.target.value)}
                >
                  {selectedDecision.options.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {t("chat.proposeForDecision.optionVersionLabel", {
                        title: opt.title,
                        version: opt.currentVersion,
                      })}
                    </option>
                  ))}
                </SelectControl>
              </label>
            )}
          </>
        )}
        {error && (
          <p className="ch-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="text-button" disabled={busy} onClick={onClose}>
            {t("chat.cancel")}
          </button>
          <button
            type="submit"
            className="primary"
            data-testid="chat-propose-submit"
            disabled={busy || loading || !selectedDecision || !selectedOption}
          >
            {t("chat.proposeForDecision.submit")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
