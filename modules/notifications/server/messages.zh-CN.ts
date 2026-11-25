// The texts of the notifications this module writes itself, in Simplified Chinese.
export default {
  "notifications.someone": "有人",
  "notifications.time.origin": "{time}（{origin}）",
  "notifications.mention.title": "{where, select, comment {{actor}在评论中提到了你} message {{actor}在消息中提到了你} todo {{actor}在待办事项中提到了你} other {{actor}提到了你}}",
  "notifications.mention.hidden": "你暂时无法打开提及所在的位置。请让{actor}与你共享。",
  "notifications.chat.title": "{reason, select, direct {{actor}给你发了一条消息} mention {{actor}在聊天中提到了你} thread {{actor}回复了你关注的会话串} other {{actor}发了一条消息}}",
  "notifications.chat.unnamed": "{reason, select, direct {新私信} mention {有人在聊天中提到了你} thread {你关注的会话串有新回复} other {聊天中有新消息}}",
  "notifications.call.ringing": "{actor}正在呼叫你",
  "notifications.call.missed": "{actor}的未接来电",
  "notifications.call.missedAt": "{time}",
  "notifications.test.title": "测试通知",
  "notifications.test.body": "发送于{time}。此设备收到即表示已设置完成。",
  "notifications.mail.open": "打开：{link}",
  "notifications.mail.footer": "你收到此邮件是因为工作区会通知你此事。可在工作区的“通知”中更改通知内容。",
} satisfies Record<string, string>;
