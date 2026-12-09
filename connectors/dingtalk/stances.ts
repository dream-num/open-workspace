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
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error("DingTalk actionBaseUrl must be a valid https: URL.");
  }
  if (parsedBase.protocol !== "https:") {
    throw new Error("DingTalk actionBaseUrl must use https:.");
  }

  const btns = PLATFORM_STANCE_BUTTONS.map((btn) => {
    const encoded = encodePlatformStanceValue({
      decisionId: prompt.decisionId,
      optionId: prompt.optionId,
      optionVersion: prompt.optionVersion,
      ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
      stance: btn.stance,
    });
    const url = new URL(parsedBase.toString());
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
  const eventTime =
    (nonEmpty(payload.timestamp) ? payload.timestamp : undefined) ??
    (typeof payload.timestamp === "number" ? String(payload.timestamp) : undefined) ??
    (nonEmpty(payload.createTime) ? payload.createTime : undefined) ??
    (typeof payload.createTime === "number" ? String(payload.createTime) : undefined) ??
    "";
  const deliveryId = nonEmpty(payload.eventId)
    ? payload.eventId
    : `dingtalk_card:${installation}:${conversation}:${messageId}:${userId}:${resolvedActionId}:${eventTime}`;

  const conditionText =
    decoded.conditionText ??
    (decoded.stance === "agree_with_conditions" ? "Condition to be added in thread" : undefined);
  const questionText =
    decoded.questionText ??
    (decoded.stance === "question" ? "Question to be added in thread" : undefined);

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
    ...(conditionText ? { conditionText } : {}),
    ...(questionText ? { questionText } : {}),
    rawActionId: resolvedActionId,
  };
}
