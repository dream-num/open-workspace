import {
  decodePlatformStanceValue,
  encodePlatformStanceValue,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — Google Chat Card v2 (`buttonList`) 4-stance builder & interaction callback parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildGoogleChatStanceCard(prompt: PlatformStanceProposalPrompt): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    cardsV2: [
      {
        cardId: `ow_stance_${prompt.decisionId}_${prompt.optionId}_v${prompt.optionVersion}`,
        card: {
          header: {
            title: prompt.question,
            subtitle: `${prompt.optionTitle} (v${prompt.optionVersion})`,
          },
          sections: [
            {
              widgets: [
                ...(prompt.optionSummary?.trim()
                  ? [{ textParagraph: { text: prompt.optionSummary.trim() } }]
                  : []),
                {
                  buttonList: {
                    buttons: PLATFORM_STANCE_BUTTONS.map((btn) => ({
                      text: btn.label,
                      onClick: {
                        action: {
                          function: btn.actionId,
                          parameters: [
                            {
                              key: "payload",
                              value: encodePlatformStanceValue({
                                decisionId: prompt.decisionId,
                                optionId: prompt.optionId,
                                optionVersion: prompt.optionVersion,
                                ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
                                stance: btn.stance,
                              }),
                            },
                          ],
                        },
                      },
                    })),
                  },
                },
                {
                  decoratedText: {
                    text: footer,
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  };
}

export function parseGoogleChatStanceAction(payload: unknown): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  if (payload.type !== undefined && payload.type !== "CARD_CLICKED") return undefined;

  const action = isRecord(payload.action) ? payload.action : undefined;
  const params = Array.isArray(action?.parameters) ? action.parameters.filter(isRecord) : [];
  const rawPayload = params.find((p) => p.key === "payload")?.value;
  const decoded = decodePlatformStanceValue(rawPayload);
  if (!decoded) return undefined;

  const user = isRecord(payload.user) ? payload.user : undefined;
  const space = isRecord(payload.space) ? payload.space : undefined;
  const message = isRecord(payload.message) ? payload.message : undefined;
  const userId = nonEmpty(user?.name) ? user.name : undefined;
  const conversation = nonEmpty(space?.name) ? space.name : undefined;
  const messageId = nonEmpty(message?.name) ? message.name : undefined;
  const workspace =
    (nonEmpty(user?.domainId) ? user.domainId : undefined) ??
    (nonEmpty(space?.spaceType) ? conversation : undefined);
  const installation =
    (nonEmpty(payload.installation) ? payload.installation : undefined) ??
    workspace;

  if (!userId || !conversation || !messageId || !workspace || !installation) return undefined;

  const actionId = nonEmpty(action?.actionMethodName)
    ? action.actionMethodName
    : nonEmpty(action?.function)
      ? action.function
      : `ow_stance_${decoded.stance}`;
  const interactionId = nonEmpty(action?.interactionId) ? action.interactionId : undefined;
  const deliveryId = interactionId
    ? `gchat_card:${interactionId}`
    : nonEmpty(payload.eventTime)
      ? `gchat_card:${messageId}:${userId}:${actionId}:${payload.eventTime}`
      : `gchat_card:${messageId}:${userId}:${actionId}`;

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
    speaker: { platform: "google-chat", workspace, user: userId },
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
