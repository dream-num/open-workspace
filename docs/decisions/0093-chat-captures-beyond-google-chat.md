# 0093 Chat captures screenshots and screen recordings, beyond Google Chat, through one capture source

Date: 2026-12-10. Status: accepted, by the owner. Extends [decision 0006](0006-chat-and-meet-built-here.md) (Chat and Meet built here) and keeps to [decision 0016](0016-heavy-work-optional-and-queued.md) (nothing heavy in the main install).

## Context

The owner asked on 2026-12-10 for a way to take a screenshot and to record the screen from Chat's composer, as the chat tools people here use every day offer, with the result in the composer and on the clipboard, and asked that the work be reusable by a desktop client planned later as an Electron shell with Rust engines.

Google Chat, which Chat follows ([ui/references.md](../ui/references.md)), has video messages recorded from a camera, up to three minutes (Workspace Updates, October 2024). It has no screenshot tool and no screen recorder: Google records screens in Vids, through a Chrome extension, up to 30 minutes. So two of the three captures have no Google product to follow.

In a browser, sharing a screen in a call, taking a still and recording all start from the same step: the person picks a tab, a window or a screen in the browser's own picker, and the page gets a stream. Before this decision only Meet did that, by calling the browser itself.

## Decision

1. **Chat's composer captures screenshots and screen recordings, as extensions beyond Google Chat.** They are marked as extensions in [ui/chat.md](../ui/chat.md#capture-screenshots-and-screen-recordings-cp1). Video messages follow Google Chat and come in their own package (VM1).
2. **One split button, built from Material Design 3's components.** Its leading part takes a screenshot at once, since that is what people capture most; its trailing part opens Screenshot and Screen recording. Where Google Chat has no screen to measure, the reference is Material Design 3 itself, through the pack's tokens, and the icons are Material Symbols: no other product is measured for it (the owner, 2026-12-10). Google's own buttons keep their measured order and the new button stands after them. The record button keeps what Google Chat puts there: what a person says and, with VM1, films.
3. **One capture source for every client, in `platform/client-core`.** Meet's sharing, Chat's stills and Chat's recordings ask it and never the browser. A desktop shell installs its own source, with its own picker, region selection and global shortcut, behind the same interface. The same holds for the recorder and, when it is built, for the floating window of picture-in-picture. `pnpm check` refuses the browser's calls anywhere else.
4. **Nothing is converted on a server.** The browser's recorder writes the file; the format is chosen for where it plays, and a WebM's missing length is written into its header in the client. A recording is an ordinary file in the sender's Drive.
5. **Every capture ends in the composer and on the clipboard**, never sent by itself: a picture as a picture, a recording as its file's link, which is all a browser's clipboard takes.
6. **A person's screen recording is not offered while they are in a call.** A meeting is recorded by the meeting's recording, which tells everyone (R5). Screenshots stay.
7. **The numbers are published defaults**: 180 seconds for a recording, Google Chat's limit for a recorded message, which administrators may raise to 1800, the limit of Google Vids' recorder.
8. **The stage of a decision it serves is `discuss`** (decision 0084, section 5): what is on a screen is shown where people are talking.

## Alternatives not taken

- **Two icons, or one menu holding everything.** Two icons crowd a row that already holds six; one menu costs the most frequent capture a second click.
- **Screen recording under the record button, beside Voice and Video message.** It groups by "recording" and not by what is recorded; the scissors group everything that takes the screen.
- **A recorder service that converts to MP4.** A service of its own for a three-minute clip, against decision 0016; the browser's file plays where the workspace runs once its length is in the header.
- **Putting the video itself on the clipboard.** A browser cannot; the interface leaves room for a shell that can.

## Consequences

- A browser cannot take a region of the desktop or a shortcut outside its tab, and cannot stop the operating system's own screenshots. The interface says so, and the desktop client is where those become possible.
- A control that is not square never takes the circle radius, which draws an ellipse on it: the first drawing of these buttons did, and [ui/chat.md](../ui/chat.md#capture-screenshots-and-screen-recordings-cp1) now states the rule with the measures.
