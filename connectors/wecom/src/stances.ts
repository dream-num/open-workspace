import {
  decodePlatformStanceValue,
  encodeCompactStanceKey,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — WeCom (Enterprise WeChat) `template_card` (`button_interaction`) 4-stance builder
 * & callback parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildWecomStanceTemplateCard(
  prompt: PlatformStanceProposalPrompt,
  taskId: string,
): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    msgtype: "template_card",
    template_card: {
      card_type: "button_interaction",
      task_id: taskId,
      main_title: {
        title: prompt.question,
        desc: `${prompt.optionTitle} (v${prompt.optionVersion})${prompt.optionSummary?.trim() ? ` — ${prompt.optionSummary.trim()}` : ""}`,
      },
      sub_title_text: footer,
      button_list: PLATFORM_STANCE_BUTTONS.map((btn, index) => ({
        text: btn.label,
        style: index === 0 ? 1 : 2,
        key: encodeCompactStanceKey({
          decisionId: prompt.decisionId,
          optionId: prompt.optionId,
          optionVersion: prompt.optionVersion,
          ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
          stance: btn.stance,
        }),
      })),
    },
  };
}

export function parseWecomStanceAction(payload: unknown, botUserId?: string): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  const eventType = payload.Event ?? payload.event;
  if (eventType !== undefined && eventType !== "template_card_event") return undefined;

  const eventKey = payload.EventKey ?? payload.eventKey ?? payload.key;
  const decoded = decodePlatformStanceValue(eventKey);
  if (!decoded) return undefined;

  const corpId =
    (nonEmpty(payload.ToUserName) ? payload.ToUserName : undefined) ??
    (nonEmpty(payload.CorpId) ? payload.CorpId : undefined) ??
    (nonEmpty(payload.installation) ? payload.installation : undefined);
  const userId =
    (nonEmpty(payload.FromUserName) ? payload.FromUserName : undefined) ??
    (nonEmpty(payload.userId) ? payload.userId : undefined);
  if (!userId || userId === "sys" || (botUserId && userId === botUserId)) return undefined;
  const taskId =
    (nonEmpty(payload.TaskId) ? payload.TaskId : undefined) ??
    (nonEmpty(payload.taskId) ? payload.taskId : undefined) ??
    (nonEmpty(payload.MsgId) ? payload.MsgId : undefined);
  const conversation =
    (nonEmpty(payload.ChatId) ? payload.ChatId : undefined) ??
    (nonEmpty(payload.conversation) ? payload.conversation : undefined) ??
    `user:${userId}`;

  if (!corpId || !taskId || !conversation) return undefined;

  const actionId = `ow_stance_${decoded.stance}`;
  const createTime =
    (nonEmpty(payload.CreateTime) ? payload.CreateTime : undefined) ??
    (typeof payload.CreateTime === "number" ? String(payload.CreateTime) : undefined) ??
    "";
  const deliveryId = nonEmpty(payload.MsgId)
    ? payload.MsgId
    : `wecom_card:${corpId}:${taskId}:${userId}:${actionId}:${createTime}`;

  const conditionText =
    decoded.conditionText ??
    (decoded.stance === "agree_with_conditions" ? "Condition to be added in thread" : undefined);
  const questionText =
    decoded.questionText ??
    (decoded.stance === "question" ? "Question to be added in thread" : undefined);

  return {
    installation: corpId,
    deliveryId,
    conversation,
    platformMessageId: taskId,
    speaker: { platform: "wecom", workspace: corpId, user: userId },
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
