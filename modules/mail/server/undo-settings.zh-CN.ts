import { mailUndoSeconds } from "@open-workspace/mail-contracts";

export const undoSettingZhCN = {
  label: "撤销发送时长", description: "邮件投递前可撤销的时间。成员默认跟随组织，也可以在邮件设置中选择自己的时长。",
  options: Object.fromEntries(mailUndoSeconds.map(seconds => [seconds, `${seconds} 秒`])),
};
