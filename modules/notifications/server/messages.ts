// The texts of the notifications this module writes itself, in English, their source (ICU MessageFormat): for the
// events it listens to, which carry no text of their own, and for its test notification.
export default {
  "notifications.someone": "Someone",
  "notifications.time.origin": "{time} ({origin})",
  "notifications.mention.title": "{where, select, comment {{actor} mentioned you in a comment} message {{actor} mentioned you in a message} todo {{actor} mentioned you in a to-do} other {{actor} mentioned you}}",
  "notifications.mention.hidden": "You cannot open where it was written yet. Ask {actor} to share it with you.",
  "notifications.chat.title": "{reason, select, direct {{actor} sent you a message} mention {{actor} mentioned you in Chat} thread {{actor} replied in a thread you follow} other {{actor} posted a message}}",
  "notifications.chat.unnamed": "{reason, select, direct {New direct message} mention {You were mentioned in Chat} thread {New reply in a thread you follow} other {New message in Chat}}",
  "notifications.call.ringing": "{actor} is calling you",
  "notifications.call.missed": "Missed call from {actor}",
  "notifications.call.missedAt": "{time}",
  "notifications.test.title": "Test notification",
  "notifications.test.body": "Sent {time}. This device is set up when it shows here.",
  "notifications.mail.open": "Open it: {link}",
  "notifications.mail.footer": "You get this mail because the workspace tells you about it. Change what you are told under Notifications in the workspace.",
  "notifications.notice.title": "{organization}: {title}",
  "notifications.notice.body": "{text}",
  "notifications.outbound.test.subject": "Test message from {organization}",
  "notifications.outbound.test.text": "This message was sent to check how the workspace of {organization} sends its mail. It left from {from} {route, select, server {through the organization's own mail server} other {through the SMTP relay {host}}}.\n\nIf it reached you, the workspace's invitations, notification mail and notices reach people the same way. Nothing else needs to be done.",
} satisfies Record<string, string>;
