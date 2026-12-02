const english = {
  shareMinutes: "Send meeting highlights to attendees", reviewMinutes: "Review the actual attendees and the exact text. Each recipient will receive one workspace notification.",
  daily: "Daily report", everyDay: "Every day", workingDays: "My Calendar working days", completedTasks: "My completed tasks today",
  done: "Completed this week", open: "Open tasks", documents: "My documents updated this week", calendar: "On my calendar",
  decisions: "Meeting decisions", replies: "My thread replies", report: "Weekly report", none: "None",
  noSources: "No work sources were available for this week.", reply: "Reply to", review: "Review the reply you prepared.",
  shorten: "This reply is too long to display in full for approval. Shorten it here and select Review before sending again.",
};
const chinese: typeof english = {
  shareMinutes: "向参会者发送纪要摘要", reviewMinutes: "请核对实际参会者和要发送的内容。每位收件人会收到一条工作区通知。",
  daily: "个人日报", everyDay: "每天", workingDays: "我的日历工作日", completedTasks: "我今天完成的任务",
  done: "本周已完成", open: "进行中", documents: "本周有更新的个人文档", calendar: "我的日历安排",
  decisions: "会议决定", replies: "我回复的讨论", report: "个人周报", none: "无",
  noSources: "本周无可用工作记录。", reply: "回复给", review: "请审核你准备发送的回复。",
  shorten: "回复过长，审批页无法完整显示。请在这里缩短正文，再次选择“发送前审核”。",
};
export const secretaryTexts = (locale?: string) => locale === "zh-CN" ? chinese : english;
