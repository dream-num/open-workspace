import {
  decodePlatformStanceValue,
  encodeCompactStanceKey,
  PLATFORM_STANCE_BUTTONS,
  platformStanceFooter,
  type PlatformStanceAction,
  type PlatformStanceProposalPrompt,
} from "@open-workspace/core/chat-platform";

/*
 * BP90 — Discord ActionRow (`type: 1`) + Button (`type: 2`) 4-stance builder & interaction parser (Z.17 E.15).
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

export function buildDiscordStanceMessage(prompt: PlatformStanceProposalPrompt): Record<string, unknown> {
  const footer = platformStanceFooter(prompt.deciderName);
  return {
    embeds: [
      {
        title: prompt.question,
        description: `${prompt.optionTitle} (v${prompt.optionVersion})${prompt.optionSummary?.trim() ? `\n${prompt.optionSummary.trim()}` : ""}`,
        footer: { text: footer },
      },
    ],
    components: [
      {
        type: 1, // ActionRow
        components: PLATFORM_STANCE_BUTTONS.map((btn) => ({
          type: 2, // Button
          style: btn.stance === "agree" ? 3 : btn.stance === "disagree" ? 4 : 2,
          label: btn.label,
          custom_id: encodeCompactStanceKey({
            decisionId: prompt.decisionId,
            optionId: prompt.optionId,
            optionVersion: prompt.optionVersion,
            ...(prompt.proposalId ? { proposalId: prompt.proposalId } : {}),
            stance: btn.stance,
          }),
        })),
      },
    ],
  };
}

export function parseDiscordStanceAction(payload: unknown): PlatformStanceAction | undefined {
  if (!isRecord(payload)) return undefined;
  // Discord Interaction Type 3 = MESSAGE_COMPONENT
  if (payload.type !== undefined && payload.type !== 3) return undefined;

  const data = isRecord(payload.data) ? payload.data : undefined;
  const customId = data?.custom_id;
  const decoded = decodePlatformStanceValue(customId);
  if (!decoded) return undefined;

  const member = isRecord(payload.member) ? payload.member : undefined;
  const memberUser = isRecord(member?.user) ? member.user : undefined;
  const directUser = isRecord(payload.user) ? payload.user : undefined;
  const userId =
    (nonEmpty(memberUser?.id) ? memberUser.id : undefined) ??
    (nonEmpty(directUser?.id) ? directUser.id : undefined);

  const channelId = nonEmpty(payload.channel_id) ? payload.channel_id : undefined;
  const message = isRecord(payload.message) ? payload.message : undefined;
  const messageId = nonEmpty(message?.id) ? message.id : undefined;
  const guildId = nonEmpty(payload.guild_id) ? payload.guild_id : undefined;
  const applicationId = nonEmpty(payload.application_id) ? payload.application_id : undefined;
  const installation = guildId ?? applicationId;
  const workspace = guildId ?? installation;

  if (!userId || !channelId || !messageId || !installation || !workspace) return undefined;

  const actionId = `ow_stance_${decoded.stance}`;
  const deliveryId = nonEmpty(payload.id)
    ? `discord_component:${payload.id}`
    : `discord_component:${installation}:${channelId}:${messageId}:${userId}:${actionId}`;

  return {
    installation,
    deliveryId,
    conversation: channelId,
    platformMessageId: messageId,
    speaker: { platform: "discord", workspace, user: userId },
    decisionId: decoded.decisionId,
    optionId: decoded.optionId,
    optionVersion: decoded.optionVersion,
    ...(decoded.proposalId ? { proposalId: decoded.proposalId } : {}),
    stance: decoded.stance,
    ...(decoded.conditionText ? { conditionText: decoded.conditionText } : {}),
    ...(decoded.questionText ? { questionText: decoded.questionText } : {}),
    rawActionId: actionId,
  };
}
