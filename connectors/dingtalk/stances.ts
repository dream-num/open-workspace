import {
  decodePlatformStanceValue,
  encodePlatformStanceValue,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — DingTalk ActionCard 4-stance builder & interaction callback parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildDingtalkStanceActionCard(prompt: PlatformStanceProposalPrompt): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  const summaryLine = prompt.optionSummary?.trim() ? `\n\n${prompt.optionSummary.trim()}` : "";
  const baseUrl = prompt.actionBaseUrl?.trim() || "https://open-workspace.local/stance";

  const btns = PLATFORM_STANCE_BUTTONS.map((btn) => {
    const encoded = encodePlatformStanceValue({
      decisionId: prompt.decisionId,
      optionId: prompt.optionId,
      optionVersion: prompt.optionVersion,
      ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
      stance: btn.stance,
    });
    const url = new URL(baseUrl);
    url.searchParams.set("actionId", btn.actionId);
    url.searchParams.set("payload", encoded);
    return {
      title: btn.label,
      actionURL: url.toString(),
      actionId: btn.actionId,
      value: encoded,
    };
  });

  return {
    msgKey: "sampleActionCard6",
    actionCard: {
      title: prompt.question,
      text: `**${prompt.question}**\n\n${prompt.optionTitle} (v${prompt.optionVersion})${summaryLine}\n\n_${footer}_`,
      btnOrientation: "1",
      btns,
    },
    footer,
  };
}

export function parseDingtalkStanceAction(payload: unknown): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  let rawValue: unknown = payload.value ?? payload.payload;
  let actionId: string | undefined = nonEmpty(payload.actionId) ? payload.actionId : undefined;

  if (rawValue === undefined && typeof payload.content === "string") {
    try {
      const content = JSON.parse(payload.content) as unknown;
      if (isRecord(content) && isRecord(content.cardPrivateData) && isRecord(content.cardPrivateData.params)) {
        rawValue = content.cardPrivateData.params.payload ?? content.cardPrivateData.params;
        if (!actionId && nonEmpty(content.cardPrivateData.params.actionId)) {
          actionId = content.cardPrivateData.params.actionId;
        }
      }
    } catch {
      return undefined;
    }
  } else if (rawValue === undefined && isRecord(payload.content) && isRecord(payload.content.cardPrivateData)) {
    const params = isRecord(payload.content.cardPrivateData.params) ? payload.content.cardPrivateData.params : undefined;
    if (params) {
      rawValue = params.payload ?? params;
      if (!actionId && nonEmpty(params.actionId)) actionId = params.actionId;
    }
  }

  const decoded = decodePlatformStanceValue(rawValue);
  if (!decoded) return undefined;

  const installation =
    (nonEmpty(payload.robotCode) ? payload.robotCode : undefined) ??
    (nonEmpty(payload.installation) ? payload.installation : undefined);
  const workspace =
    (nonEmpty(payload.corpId) ? payload.corpId : undefined) ??
    (nonEmpty(payload.chatbotCorpId) ? payload.chatbotCorpId : undefined) ??
    installation;
  const userId =
    (nonEmpty(payload.userId) ? payload.userId : undefined) ??
    (nonEmpty(payload.senderStaffId) ? payload.senderStaffId : undefined);
  const conversation =
    (nonEmpty(payload.openConversationId) ? payload.openConversationId : undefined) ??
    (nonEmpty(payload.conversationId) ? payload.conversationId : undefined);
  const messageId =
    (nonEmpty(payload.outTrackId) ? payload.outTrackId : undefined) ??
    (nonEmpty(payload.msgId) ? payload.msgId : undefined);

  if (!installation || !workspace || !userId || !conversation || !messageId) return undefined;

  const resolvedActionId = actionId ?? `ow_stance_${decoded.stance}`;
  const deliveryId = nonEmpty(payload.eventId)
    ? payload.eventId
    : `dingtalk_card:${installation}:${conversation}:${messageId}:${userId}:${resolvedActionId}`;

  return {
    installation,
    deliveryId,
    conversation,
    platformMessageId: messageId,
    speaker: { platform: "dingtalk", workspace, user: userId },
    decisionId: decoded.decisionId,
    optionId: decoded.optionId,
    optionVersion: decoded.optionVersion,
    ...(decoded.proposalId ? { proposalId: decoded.proposalId } : {}),
    stance: decoded.stance,
    ...(decoded.conditionText ? { conditionText: decoded.conditionText } : {}),
    ...(decoded.questionText ? { questionText: decoded.questionText } : {}),
    rawActionId: resolvedActionId,
  };
}
