import {
  decodePlatformStanceValue,
  encodePlatformStanceValue,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — Feishu / Lark interactive card 4-stance builder & callback parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildFeishuStanceCard(prompt: PlatformStanceProposalPrompt): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: prompt.question },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "plain_text",
          content: `${prompt.optionTitle} (v${prompt.optionVersion})${prompt.optionSummary?.trim() ? `\n${prompt.optionSummary.trim()}` : ""}`,
        },
      },
      {
        tag: "action",
        actions: PLATFORM_STANCE_BUTTONS.map((btn) => ({
          tag: "button",
          type: btn.stance === "agree" ? "primary" : "default",
          text: { tag: "plain_text", content: btn.label },
          value: {
            k: "ow_stance",
            actionId: btn.actionId,
            payload: encodePlatformStanceValue({
              decisionId: prompt.decisionId,
              optionId: prompt.optionId,
              optionVersion: prompt.optionVersion,
              ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
              stance: btn.stance,
            }),
          },
        })),
      },
      {
        tag: "note",
        elements: [{ tag: "plain_text", content: footer }],
      },
    ],
  };
}

export function parseFeishuStanceAction(
  payload: unknown,
  platform: "feishu" | "lark" = "feishu",
  botUserId?: string,
): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  const event = isRecord(payload.event) ? payload.event : payload;
  const header = isRecord(payload.header) ? payload.header : undefined;
  const action = isRecord(event.action) ? event.action : undefined;
  if (!action) return undefined;

  const rawValue = isRecord(action.value) && action.value.payload !== undefined ? action.value.payload : action.value;
  const decoded = decodePlatformStanceValue(rawValue);
  if (!decoded) return undefined;

  const operator = isRecord(event.operator) ? event.operator : undefined;
  const context = isRecord(event.context) ? event.context : undefined;
  const userId =
    (nonEmpty(operator?.open_id) ? operator.open_id : undefined) ??
    (nonEmpty(event.open_id) ? event.open_id : undefined);
  if (!userId || (botUserId && userId === botUserId)) return undefined;
  const installation =
    (nonEmpty(header?.app_id) ? header.app_id : undefined) ??
    (nonEmpty(payload.app_id) ? payload.app_id : undefined) ??
    (nonEmpty(event.tenant_key) ? event.tenant_key : undefined);
  const tenant =
    (nonEmpty(header?.tenant_key) ? header.tenant_key : undefined) ??
    (nonEmpty(event.tenant_key) ? event.tenant_key : undefined) ??
    installation;
  const operatorTenant = nonEmpty(operator?.tenant_key) ? operator.tenant_key : tenant;
  if (operatorTenant !== tenant) return undefined;
  const conversation =
    (nonEmpty(context?.open_chat_id) ? context.open_chat_id : undefined) ??
    (nonEmpty(event.open_chat_id) ? event.open_chat_id : undefined);
  const messageId =
    (nonEmpty(context?.open_message_id) ? context.open_message_id : undefined) ??
    (nonEmpty(event.open_message_id) ? event.open_message_id : undefined);
  if (!installation || !tenant || !conversation || !messageId) return undefined;

  const actionId =
    isRecord(action.value) && nonEmpty(action.value.actionId)
      ? action.value.actionId
      : `ow_stance_${decoded.stance}`;
  const eventTime = nonEmpty(header?.create_time) ? header.create_time : "";
  const deliveryId =
    (nonEmpty(header?.event_id) ? header.event_id : undefined) ??
    (nonEmpty(payload.token) ? `feishu_card:${payload.token}` : undefined) ??
    `feishu_card:${installation}:${conversation}:${messageId}:${userId}:${actionId}:${eventTime}`;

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
    speaker: { platform, workspace: tenant, user: userId },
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
