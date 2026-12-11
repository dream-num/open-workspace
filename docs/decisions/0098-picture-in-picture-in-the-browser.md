# 0098 Picture-in-picture is the browser's floating window, opened as Google Meet opens it

Date: 2026-12-11. Status: accepted, by the owner. Extends [decision 0097](0097-the-call-stays-in-the-tab.md) (the call that stays) and [decision 0096](0096-chat-captures-beyond-google-chat.md) (one capture source, one floating window).

## Context

Google Meet offers picture-in-picture in Chrome on a computer: More options › Open picture-in-picture, a small window of the meeting above every other tab, window and application, with Back to tab at its top; it opens by itself when the person switches tabs (where the browser allows it) and when they share a window or a screen, and its settings let the person choose never, tab switching only, sharing only, or always ([Google Meet Help](https://support.google.com/meet/answer/13665919); Workspace Updates, August 2024 and December 2025). The owner asked for it on 2026-12-10 (MC2).

## Decision

1. **The floating window is the browser's Document Picture-in-Picture, opened through `platform/client-core` (`floating`) alone** (CAP-002). It copies the page's stylesheets and root attributes into the window, so a module draws there with a React portal and its own styles, and every control in it is the module's own. A desktop shell may later put a window of its own behind the same module.
2. **The room draws the call there itself.** The window shows the docked call's controls (MC1's `MiniCall`) with captions added, the people and what is presented; closing it never leaves the call, and the call's end closes it.
3. **It opens by itself as Google Meet's does**, on a tab switch through the browser's own automatic request (the media session's `enterpictureinpicture`), and on sharing a window or a screen. A browser opens the window only shortly after a click; when sharing took longer, the call says so and points to More options instead of failing silently.
4. **The person's choice is kept in the browser**, not in the account: automatic picture-in-picture on a tab switch is a permission the browser grants the site, so the choice lives where that permission does. It is "always" until the person chooses, as in Google Meet.
5. **The choice sits in More options**, under the item that opens the window. Google Meet keeps it in its Settings, General tab; the workspace's Meet has no settings dialog yet, and More options is where the person meets picture-in-picture.

## Alternatives not taken

- **A window of the page's own, drawn over the page.** It disappears with the tab, which is what picture-in-picture exists to avoid.
- **Keeping the choice with the account through `meet.preferences.update`.** It would follow the person to a browser where the permission it depends on was never given, and it needs a schema change for a per-browser matter.
- **The video element's own picture-in-picture.** It shows one video and no controls.

## Consequences

- Picture-in-picture is offered in Chrome and Edge on a computer; elsewhere More options shows it disabled with the reason, as Google Meet's is not offered there.
- Stylesheets a page loads after the window opened are not in it; the call's styles are loaded before.
- The automatic opening on a tab switch depends on the browser's permission and could not be checked in a headless browser; the owner checks it in a real Chrome.
