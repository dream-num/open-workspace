const english = {
  shareMinutes: "Send meeting highlights to attendees", reviewMinutes: "Review the actual attendees and the exact text. Each recipient will receive one workspace notification.",
  daily: "Daily report", everyDay: "Every day", workingDays: "My Calendar working days", completedTasks: "My completed tasks today",
  done: "Tasks I completed this week", open: "Open tasks", documents: "My documents updated this week", calendar: "On my calendar",
  approved: "My requests approved this week", partial: "Only the latest 200 approved requests were checked.",
  unverified: "No completed tasks or approved requests verified. Add any confirmed deliverables and their sources.",
  reference: "Supporting context", unavailable: "Approval records unavailable",
  decisions: "Meeting decisions", replies: "My thread replies", report: "Weekly report", none: "None",
  reply: "Reply to", review: "Review the reply you prepared.",
  shorten: "This reply is too long to display in full for approval. Shorten it here and select Review before sending again.",
};
const chinese: typeof english = {
  shareMinutes: "向参会者发送纪要摘要", reviewMinutes: "请核对实际参会者和要发送的内容。每位收件人会收到一条工作区通知。",
  daily: "个人日报", everyDay: "每天", workingDays: "我的日历工作日", completedTasks: "我今天完成的任务",
  done: "本周我完成的任务", open: "待跟进的任务", documents: "本周有更新的个人文档", calendar: "我的日历安排",
  approved: "本周获批的申请（我发起）", partial: "仅核对了最近 200 条获批申请。",
  unverified: "暂未核实已完成的任务或已获批的申请。请补充实际交付的成果和依据。",
  reference: "参考资料", unavailable: "暂时无法核对审批记录",
  decisions: "会议决定", replies: "我回复的讨论", report: "个人周报", none: "无",
  reply: "回复给", review: "请审核你准备发送的回复。",
  shorten: "回复过长，审批页无法完整显示。请在这里缩短正文，再次选择“发送前审核”。",
};
export const secretaryTexts = (locale?: string) => locale === "zh-CN" ? chinese : english;
