import {
  decodePlatformStanceValue,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — Microsoft Teams Adaptive Card (`Action.Submit`) 4-stance builder & callback parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildTeamsStanceAdaptiveCard(prompt: PlatformStanceProposalPrompt): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    body: [
      { type: "TextBlock", text: prompt.question, weight: "Bolder", wrap: true },
      {
        type: "TextBlock",
        text: `${prompt.optionTitle} (v${prompt.optionVersion})${prompt.optionSummary?.trim() ? ` — ${prompt.optionSummary.trim()}` : ""}`,
        wrap: true,
      },
      { type: "TextBlock", text: footer, isSubtle: true, size: "Small", wrap: true },
    ],
    actions: PLATFORM_STANCE_BUTTONS.map((btn) => ({
      type: "Action.Submit",
      title: btn.label,
      data: {
        k: "ow_stance",
        actionId: btn.actionId,
        d: prompt.decisionId,
        o: prompt.optionId,
        v: prompt.optionVersion,
        ...(prompt.proposalId ? { p: prompt.proposalId } : {}),
        s: btn.stance,
      },
    })),
  };
}

export function parseTeamsStanceAction(payload: unknown): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  const value = isRecord(payload.value)
    ? (isRecord(payload.value.action) && isRecord(payload.value.action.data)
      ? payload.value.action.data
      : payload.value)
    : undefined;
  if (!value) return undefined;

  const decoded = decodePlatformStanceValue(value);
  if (!decoded) return undefined;

  const from = isRecord(payload.from) ? payload.from : undefined;
  const conversation = isRecord(payload.conversation) ? payload.conversation : undefined;
  const recipient = isRecord(payload.recipient) ? payload.recipient : undefined;
  const channelData = isRecord(payload.channelData) ? payload.channelData : undefined;
  const tenant = isRecord(channelData?.tenant) ? channelData.tenant : undefined;

  const userId =
    (nonEmpty(from?.aadObjectId) ? from.aadObjectId : undefined) ??
    (nonEmpty(from?.id) ? from.id : undefined);
  const convId = nonEmpty(conversation?.id) ? conversation.id : undefined;
  const installation =
    (nonEmpty(recipient?.id) ? recipient.id : undefined) ??
    (nonEmpty(tenant?.id) ? tenant.id : undefined);
  const workspace =
    (nonEmpty(tenant?.id) ? tenant.id : undefined) ??
    (nonEmpty(conversation?.tenantId) ? conversation.tenantId : undefined) ??
    installation;
  const messageId =
    (nonEmpty(payload.replyToId) ? payload.replyToId : undefined) ??
    (nonEmpty(payload.id) ? payload.id : undefined);

  if (!userId || !convId || !installation || !workspace || !messageId) return undefined;

  const actionId = nonEmpty(value.actionId) ? value.actionId : `ow_stance_${decoded.stance}`;
  const eventTime =
    (nonEmpty(payload.timestamp) ? payload.timestamp : undefined) ??
    (nonEmpty(payload.localTimestamp) ? payload.localTimestamp : undefined) ??
    "";
  const deliveryId = nonEmpty(payload.id)
    ? payload.id
    : `teams_card:${installation}:${convId}:${messageId}:${userId}:${actionId}:${eventTime}`;

  const conditionText =
    decoded.conditionText ??
    (decoded.stance === "agree_with_conditions" ? "Condition to be added in thread" : undefined);
  const questionText =
    decoded.questionText ??
    (decoded.stance === "question" ? "Question to be added in thread" : undefined);

  return {
    installation,
    deliveryId,
    conversation: convId,
    platformMessageId: messageId,
    speaker: { platform: "teams", workspace, user: userId },
    decisionId: decoded.decisionId,
    optionId: decoded.optionId,
    optionVersion: decoded.optionVersion,
    ...(decoded.proposalId ? { proposalId: decoded.proposalId } : {}),
    stance: decoded.stance,
    ...(conditionText ? { conditionText } : {}),
    ...(questionText ? { questionText } : {}),
    rawActionId: actionId,
  };
}
