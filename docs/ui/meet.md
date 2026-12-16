# Meet, compared with Google Meet

The [Meet client](../../modules/meet/README.md) implements the home, lobby and call pages.

Read from Google Meet's home page on 2026-11-20 in a window 2560×1313 CSS pixels, light theme. Nothing was changed in the account and none of its content is recorded here.

## The home page

| Part | Google Meet |
| --- | --- |
| Top bar | 64px high. The logo and the product name at x=20. In the middle, a field "Enter a code or link" in 16px/24px and a Join button beside it, 64×40, radius 20px, greyed (`#1f1f1f` at 12%) until something is typed. Then "New meeting", 48px high, radius 24px, `#c4eed0`, and a second pill of the same shape in `#bbe2ff`. On the right: Support and Settings as 40px round buttons, the launcher and the account picture |
| Rail | 104px wide: Meetings and Calls, each 104×56 with a 24px icon above a 12px/16px/500 label. The current one is `#00639b` |
| The day | The date, "Fri, Nov 20", in 22px/28px/400. Beside it a week of days as pills 48×56, radius 28px, padding 16px 12px: the weekday in 11px/16px/500, the number in 16px/24px/500, `#444746`; today `#c2e7ff` with `#004a77`. Arrows for the previous and next week |
| Notice | A line about meetings being safe in 14px/20px `#444746`, with "Learn more" |
| Nothing scheduled | An illustration; "No meetings scheduled for today" in 32px/40px/400 `#1f1f1f`; a line in 16px/24px `#444746`; a "New" button with its label in 16px/24px/500 `#0f5223` on the green of "New meeting" |
| Notifications offer | A card at the bottom right in `#004a77` type with "Not now" and "Allow notifications" |

## Workspace comparison

When an urgent workspace notification is present, Google and Slack keep it in place from the home screen through the lobby, call and exit screen. On phones the call starts below the notice. On desktop the control bar fits beside the card when at least 1024px remain and sits above it at narrower widths. The join and leave checks in `tests/meet.spec.ts` cover both packs at 390, 1024 and 1440px.

On 2026-11-23, the workspace Meet component in Chromium at the same 2560×1313 viewport measured 64px for the top bar, x=20 for the logo, 104×56 for each rail entry, 64×40 for Join and 48×56 for a day. The green New meeting button measured 48px high with a 24px radius and an RGB background of (196, 238, 208). The empty-state heading used a 40px line height. At 390×844 the home fit the viewport horizontally.

On 2026-12-09, the home page was re-measured against signed-in Google Meet (`meet.google.com/home`, 1440×900 light theme) and aligned 1:1 on desktop and wide monitors:

- **Top bar**: 3-column grid (`1fr auto 1fr`) visually centering the unified `#e9eef6` (`--ow-color-surface-container-high`) full-pill code + Join capsule (`min(380px, 34vw) × 48px`, `border-radius: 9999px`, nested `64×40` Join pill) beside the `48px` green `New meeting` pill (`#c4eed0` / `#0f5223`, `14px/20px 500`).
- **Left rail**: `104px` wide with `48px` top padding and `14px` item gap; `56×32` pill indicator (`#c2e7ff` / `#004a77`) with `CalendarDays` (`calendar_month`) for Meetings and `Phone` for Calls, plus smooth hover state layer.
- **Centered agenda column**: `.mh-day` centered inside `.mh-main` at `width: min(1052px, 100%); margin-inline: auto;` (symmetric 142px side margins at 1440×900, staying centered on 1920px+ ultrawide displays), with sticky date header (`padding: 22px 16px 8px`), `40×40` Calendar link icon button beside the date heading, and right-aligned week strip (`10px` gap, `48×56` full-capsule pills with uppercase weekdays). `.mh-calls` is similarly centered at `min(760px, 100%)`.
- **Empty state**: Centered with `padding-top: clamp(32px, 8vh, 108px)`, `16px` gap, interactive colorized 3D Hairline studio stage (`LazyHairlineStage` `variant="meet-empty"` with `frameless`, backed 100% by `--ow-*` semantic container tokens with pointer parallax), `32px/40px` heading, `16px/24px` subtitle (`max-width: 520px; text-wrap: balance`), and `56px` high green `New` pill (`padding-inline: 24px`, `VideoCall` icon). The unstyled safety notice line above the empty state was removed to match signed-in Google Meet.
- **New meeting menu & joining-info dialog**: Start-aligned `#f0f4f9` (`--ow-color-surface-container`) `16px`-radius menu (`min-width: 268px`, `48px` rows, `CalendarDays` icon wired to `#/calendar` when Calendar is enabled). "Create a meeting for later" opens a modal with `--ow-color-scrim` backdrop, `368px` wide `28px`-radius tonal dialog, `40×40` close button, and `#e9eef6` (`--ow-color-surface-container-high`) `16px`-radius inner link card with `40×40` copy icon button and copy confirmation state.
- **Calls tab (`#/meet/calls`)**: Hides meeting-only top-bar controls to match Google Meet's Calls header; centers a `720px` elevated `#f0f4f9` `28px`-radius search card with a `56px` white inner pill search field; renders an interactive colorized 3D Hairline dual-node acoustic bridge (`LazyHairlineStage` `variant="calls-empty"`, `frameless`) + `45/52px` heading hero when empty, and tonal `16px`-radius cards for organization members and call history.
- **Lobby (green room) & post-call ended screen**: Adds a `64px` Meet header (`Meet` logo + `AccountMenu`), `16px`-radius `740×416` self-view preview with `56×48` capsule mic/camera toggles, `32px` device selector pills, `28/36px` `"Ready to join?"` heading, and `246×56px` primary `"Join now"` pill.

Using the installed Meet and RTC services with a test session, the browser created a shareable link, entered its lobby, joined without granting camera or microphone access and left the call. The secondary blue action, support/settings and notification offer from Google's home remain outside this slice. The empty-state illustration uses the workspace video glyph.

## The call, measured on 2026-11-23

Read in the owner's Business Plus test organization ([references.md](references.md), rule 7) at 1440×690 to 1440×747 CSS pixels: a call with the owner (Leon, host) and the second test account (Wayne), camera on, a tab shared. The call was recorded briefly, a test poll, question and timer were made, and Gemini was asked two questions. No faces, voices or numbers from the call are recorded here.

### Home and lobby

| Part | Google Meet |
| --- | --- |
| Home in Workspace | The bar has "Enter a code or nickname" with Join, a green "New" pill and a blue "✧ In-person notes" pill. New opens Create a meeting for later, Start an instant meeting, Schedule in Google Calendar |
| Lobby | The account and "Switch account" at the top right. On the left the self-view 740×416, radius 16px, on `#202124`: the name at the top left, ⋮ at the top right, "Camera is starting" while it starts, three round buttons at the bottom (microphone and camera 56×48 on `#dde3ea`, radius 24px; background blur), and under it device pills 179×32, radius 16px, 1px `#c4c7c5` (microphone, speaker, camera with their names, "Backgrounds and effects"). On the right "Ready to join?" 400 28px/36px `#1f1f1f`, the pictures of who is there and "<names> are in this call" 500 14px/20px, a card 322×64 on `#f0f4f9`, radius 16px, "Use Gemini to take notes — Share notes and transcript" with "Start" (80×40 on `#e9eef6`), the main button 246×56 `#0b57d0`, radius 28px ("Join now", or "Switch here" when one is in the call on another device, with a tip 322×156 on `#c2e7ff` explaining it), and "Other ways to join ▾". A footer line 500 11px/16px: Gemini analyses the conversation with temporary access, and the host can turn it off |
| Leaving | A white page: "You left the meeting" 400 36px/44px `#3c4043`; "Rejoin" outlined 90×40 and "Return to home screen" filled 196×40 `#0b57d0`; a card "How was the audio and video?" with five 48px stars from "Very bad" to "Very good"; a 60-second countdown "Returning to home screen" at the top left |

### The stage and the bar

| Part | Google Meet |
| --- | --- |
| Page | `#131314`. At the top left the time and the code, "5:06 PM \| dxd-cmod-kkg (i)", 500 16px/24px white. At the top right status pills (36 to 48px high, radius 48px), the people count with their pictures, and Gemini's notes button |
| Tiles | With one other person, a tile about 654×330 to 1175×595, radius 24px, in the person's colour with their 96px letter picture in the middle when the camera is off, the name 500 16px/24px white at the bottom left and a muted badge (28px) at the top right; the self-view floats as a 234×132 tile at the right. Hovering a tile offers Pin, mute (disabled for others: "You can't unmute someone else") and ⋮; one's own tile offers Reframe, Backgrounds and effects and ⋮ |
| Control bar | Centred at the bottom, buttons 48px high, radius 24px, on `#333537` with `#e3e3e3` icons: the audio group (a 88×48 "^" settings half on `#282a2c` joined to the 48×48 microphone), the video group the same way, Present, Send a reaction, Captions and translation and Raise hand (56×48 each), More options (36×48), and Leave call 72×48 on `#db372d`. A button that is on turns `#a8c7fa` with `#062e6f`, radius 12px. At the bottom right Chat with everyone, Meeting tools and Host controls (48px, transparent, `#c4c7c5`). At the bottom left the "Ask Gemini" field |
| Side panels | People, chat, tools and host controls open a panel 358px wide on `#1e1f20` (radius 20px) at the right under the top bar, and the stage narrows; the title 400 18px/24px with ×, a ← when nested |
| Presenting | A pill at the top, 621×36 on `#282a2c`, radius 18px: "<name> (You, presenting, annotating)", a "Presentation audio" switch, and "Stop presenting" 127×32 on `#a8c7fa`. The shared tab fills a tile at the left (radius 8px) and the people stack in a column at the right. Over the share a floating pill 168×48 on `#1b1b1b`, radius 40px: "Disappearing ink ▾" (annotation, visible to everyone), "Scroll & zoom your presentation in Meet", and full screen. Present while presenting offers "Present something else" and "Stop sharing"; starting a share opens Chrome's own picker |
| Reactions | A strip 360×40 on `#282a2c`, radius 36px, above the bar: nine emoji as 40px buttons and "more emoji". A sent reaction rises over the stage with the sender's name |
| Raise hand | The button turns `#a8c7fa`; a green pill (95×36, `#80da88`) with the name appears at the top and a "✋ <name>" chip on the tile. When the person speaks a snackbar (558×48, `#3c4043`) says the hand will be lowered, with "Keep it raised" (`#8ab4f8`) |
| Captions | Captions and translation opens two pills above the bar, "Turn on captions" and "Translate speech", and a settings gear. On, the pill turns `#004a77` with a check, and captions appear in a band 616×64 above the bar: the speaker's 40px picture, the name 500 16px and the words 400 24px white. A row offers "Live captions ▾", the language ("Auto"), font size, colour and settings |
| More options | A menu 233px wide, radius 12px, rows 48px: Recording, Adjust view, Full screen, Open picture-in-picture, Backgrounds and effects, Use a phone for audio; Report a problem, Report abuse, Troubleshooting & help, Settings |
| Adjust view | A light dialog 349×478, radius 8px, without a scrim: Auto (dynamic), Tiled (legacy), Spotlight and Sidebar as radios with thumbnails, "Selection is saved for future meetings"; a slider for the most tiles shown; "Hide tiles without video" |

### Panels

| Part | Google Meet |
| --- | --- |
| People | "Add people" tonal 147×40 `#004a77`; "Search for people" 338×48; "IN THE MEETING" 500 11px/16px `#9aa0a6`; a group "Contributors 3 ▴"; rows with a 32px picture, the name 14px `#e8eaed`, the role 12px `#9aa0a6` ("Meeting host", "Your presentation"), the microphone state and ⋮. Someone outside the organization carries a "Visitor" badge, and a status pill at the top says "External participants joined" |
| In-call messages | "Let participants send messages" with a switch (host); a notice on `#282a2c`, radius 8px, that continuous chat is off and messages are not kept, and that a pinned message is shown to people who join later; one's own message at the right in a bubble 244px wide on `#004a77`, radius 20px, 14px/20px, with "Hover over a message to pin it"; the field "Send a message" in an outlined pill 328×50, radius 25px |
| Meeting tools | Tabs Tools and Add-ons. Tools as pill rows 318×64 with an icon, a 500 14px/20px title, a 12px/16px line and ›: Record, Transcribe (with its own ▶ segment), Breakout rooms, Polls, Q&A, Timer; under "Premium or unavailable features", Live streaming |
| Recording | An illustration, "Record your video call" 500 16px/24px `#d3e3fd`, where it is saved (the organizer's Drive, linked from the Calendar event), the language of captions and transcripts (a link), and the checkboxes Include captions, Also start a transcript, Also start Take Notes with Gemini; "Start recording" 286×48 on `#a8c7fa`. Start asks "Make sure everyone is ready" (a dialog 560×220 on `#e9eef6`, radius 28px, about consent). While recording, pills at the top read "Recording", "Transcribing" (pink `#ffb3ae`) and "Gemini is taking notes"; they fold into icons when space is short, and open "Meeting activity" with a ■ to stop each. Stopping asks "Stop recording?" with Also stop transcription and Also stop taking notes; the pills then read "Recording stopped", "Transcript stopped" and "Gemini isn't taking notes" |
| Polls | Empty: "Find out what others think" and "Start a poll". The form: a filled question field with a 0/300 counter, options as outlined fields with radios and counters, "Add an option", "Responses appear without names", delete, Launch and Save. Live: a lilac pill "New poll is live" (`#d9bafd`) at the top; the poll in an outlined card, radius 8px, with bars 8px high on `#444746` and the vote counts, "Show everyone the results", "End the poll" and Vote |
| Q&A | Selects "Show: All questions" and "Sort by: Oldest first", a gear for settings, "No questions yet", "+ Ask a question". Asking: a textarea with a counter, "Your name and question will be recorded", "Post anonymously", Cancel and Post. A question is a card with the picture, name and time, an upvote count, and for the host delete, hide and mark answered; a lilac pill "New question in Q&A" at the top |
| Breakout rooms | "Set up breakout rooms" over the people as chips. Setting up: Rooms (a number), Timer, Shuffle and Clear as round controls; the main call and each room as a card with an editable name, a count and the people as chips with ×, or "Type a name or drag it here"; "Cancel changes" and "Open rooms" |
| Timer | "Everyone can see and control the timer"; Minutes and Seconds fields, +, a sound toggle, Cancel and Start. Running: a lilac pill with the time left at the top, and Start becomes Pause |
| Host controls | "Only hosts have access to these controls", in sections: Meeting moderation (Host management, which limits what contributors may turn on, Gemini notes and recording among them, and lets the host appoint co-hosts; what contributors may do: share their screen, send reactions, turn on their microphone and video; breakout room controls; a watermark with the viewer's address, not available while recording), Chat moderation (continuous chat, sending messages), Gemini (Ask Gemini), Meeting access for future instances (Open, Trusted, Restricted; attendance reports), Meeting activities (Q&A, approval of questions, anonymous questions, add-on activities, third-party apps' access to audio and video) |
| Meeting details | "Joining info": the link, a dial-in number and PIN, "More phone numbers", "Copy joining info"; and "Google Calendar attachments show up here" |
| Backgrounds and effects | A live preview 334×188, radius 16px; tabs Backgrounds, Filters and Appearance; sections in boxes on `#333537`, radius 16px, of 68×68 thumbnails: seasonal ones, blur and personal (including "Generate a background" with Gemini and one's own picture), professional rooms and more |
| Settings | A light dialog 800×650, radius 8px: "Settings" 400 22px/28px; tabs on the left 248×48 (the chosen one `#1967d2` on `#e8f0fe`, radius 0 36px 36px 0): Audio (microphone with a level meter, Studio sound, Push to talk, speaker with Test, Adaptive audio, Call control), Video (enhancements, backgrounds, camera, send and receive resolution), General (automatic picture-in-picture, desktop notifications, leave empty calls, raise hand with the palm, share content from a camera), Captions (live captions and their language, translated captions, their font, size and colours), Speech translation (the language to hear, languages never to translate, Translate my voice), Meeting records (record, take notes and transcribe automatically; the default spoken language for notes, Ask Gemini and transcripts), Reactions |

In OWS desktop Chrome at 1440 × 900, **In-call messages** measured 360 × 772 px. Its **Open workspace Chat** link has a 40 px target beneath the call-only notice. Choosing a shared space and addressing its organization agent happens in the new Chat tab. The meeting and its draft stay open.

In the workspace participant menu at 1360px, the list had 247px of usable width. A focused row used 275px because its 14px of padding on each side was added to its full width. Both interface packs include that padding in the row width, so its focus ring stays inside the menu.

### Camera backgrounds (RTC-010, RAT-33)

The supplied Google Meet screenshots at 2× scale show a 360 px dark panel, a 64 px header, a 334 × 188 preview with a 16 px radius, a 60 px tab row and 16 px rounded sections on #333537. The 68 px square controls have 8 px gaps. OWS keeps those dimensions for blur, reset, upload and color controls. The twelve photo thumbnails use two columns of 16:9 tiles so the preview shows the actual widescreen composition. The three collections are Cozy home, Professional and Scenery. The photos and their source records are in [Licenses](../licenses.md).

The camera menu offers one-click blur and the effects panel. A live status beside the preview distinguishes fetching files, preparing a cached model and starting the effect. It remains visible until the first processed frame. The indicator respects reduced motion. Settings uses the existing 800 × 650 dialog, a 248 px navigation column and 48 px rows. Audio reuses the device and microphone controls. Video has a 100 × 56 preview and a shortcut to the panel. Appearance changes only the local preview. The background itself is composited before encoding and sent to everyone. The lobby reserves room for the panel on wide displays.

### Gemini in the call

| Part | Google Meet |
| --- | --- |
| Take notes | Offered in the lobby and by the pen-spark button at the top right. Its panel, under the bar: "Gemini is taking notes — Notes will be available after the meeting"; Settings ▾ with rows on `#333537` (notes go to invited guests in the organization; length Standard; sections Summary, Details, Next steps…; the meeting language); a notice that audio is used and kept temporarily; "✦ Catch me up" (`#004a77`) and "Stop taking notes". A first-time tip explains that Meet follows the conversation to write a summary with action items |
| Ask Gemini | A field at the bottom left (360×58 on `#1e1f20`, radius 28px) with an "Only you" chip: answers are seen by the asker alone. Focused, it grows into a card with that notice and suggestions ("Summarize the discussion so far"). A question opens a panel 360px wide at the left of the stage, with a blue glow: the question in a bubble at the right (`#1e1f20`, radius 16px with the top right corner 4px), "Collecting info…", then the answer 14px/24px with a heading and bullets drawn from what was said and what was shared, a source count, Copy, Report and thumbs, and further suggestions. Catch me up asks the same panel to summarize. With little said, it answers that it found nothing to summarize |
| Speech translation | "Translate speech" asks "What language do you want to hear?" (a select and Next), then "Let Gemini translate what you say for others", which translates one's speech in a voice like one's own, with a note that no voice data is kept, and "Not now" or "Translate me". Each tile then shows a "Not translating ▾" chip, and a tooltip says when others did not allow their voice to be translated. It was not turned on |
| In-person notes | From the home page, a dark page "Take notes" with a card 360×410 on `#282a2c`, radius 16px: "Let Gemini take notes for in-person meetings" in a blue-to-violet gradient, what is captured, "Let everyone know Gemini will be taking notes", Settings, and "Start taking notes" 328×56 on `#a8c7fa`. It was not started |

### What the call shows of its media (R3)

Nothing here was measured anew. R3 takes the values recorded above, and was not compared with Google Meet on a screen: the page's calls with real media have not run in a browser yet.

| Part | Open Workspace | From the values above |
| --- | --- | --- |
| Page and tiles | `#131314`. A tile has a 24px radius, the name in 500 16px/24px white at the bottom left and a 28px muted badge at the top right, from the call's own list of tracks. A camera's video fills its tile, one's own as in a mirror unless it is a phone's back camera. A camera that is paused shows the person's picture, not its last frame. A video this browser has no codec for says so on the tile | The colour, the radius, the name and the badge. The tile keeps `#3c4043`, not the person's colour, and the self-view floats in a two-person call on a large stage |
| Control bar | Buttons 48px high with a 24px radius on `#333537` with `#e3e3e3` icons: the microphone and the camera 48×48 beside a 40×48 settings button in an 88×48 group on `#282a2c` (R4), Present and Raise hand 56×48, Leave call 72×48 on `#db372d`. A button that is on, Present while presenting, turns `#a8c7fa` with `#062e6f` and a 12px radius. On a phone, Present stays available for files and shows the reason if the browser cannot share a screen. The camera switch appears when the camera is on | The sizes, the radius and the colours. The centered row includes reactions, captions, translation and More options. Microphone and camera are red (`#ea4335`) when off; Google Meet's own value for that was not recorded |
| Device menus (R4) | The settings half opens a menu above it on `#1e1f20` with a 12px radius and 48px rows, the radius and rows of the More options menu: under "Microphone" the microphones and under "Speakers" the speakers where the browser lets a page choose them, or under "Camera" the cameras, the one in use with a check. Choosing one switches to it at once. Disabled with the reason, as the controls are, while the call has no media. Left out on a phone, which turns its camera instead | Google Meet's own device menu was not measured: its colours, width and the level meter beside the microphone are not taken. Only the More options menu's radius and rows are |
| Reconnecting (R4) | A tile whose person's devices all lost their connection says "Reconnecting…" in a 12px badge at its top right, until the person is back or leaves after the grace period | Not measured |
| Disabled controls | The microphone and camera show why they are disabled in a tooltip. Present still opens. If media is unavailable or connecting, the browser cannot capture a screen or the call restricts sharing, the disabled screen item explains why. File presentation stays available where permitted. A person may restart a source stopped by a host if the rules allow it. | Not measured |
| Presenting | A pill at the top, 36px high on `#282a2c` with an 18px radius: "You are presenting" and "Stop presenting", 32px high on `#a8c7fa`. A shared screen fills a tile with an 8px radius at the left, one's own too, and the people stand in a column at the right, a quarter of the width. The browser's own picker chooses what is shared | The pill's height, colours and radius, the screen tile's radius, and the column. Without the presentation-audio switch, annotation, and scroll and zoom |
| The state of the media | One line above the stage, only when media is not live: unavailable, being set up, reconnecting, not possible with this browser's formats, or not started by this browser. Further lines say that a host turned a device off, that the browser paused the camera or the microphone, that a device could not be opened and why, and that the browser holds back sound until the person allows it, with a "Turn on sound" action in `#8ab4f8` | Google Meet has no such lines; it shows snackbars, whose measures are not recorded. The action's colour is the snackbar action's |
| Lobby | The microphone and camera that are on when Join is pressed are on in the call, with the devices chosen there. The device pills are the microphone, the speakers and the camera, in Google Meet's order (R4); the speakers chosen are the call's. A browser that cannot choose its speakers shows that pill disabled, "System default", with the reason in its title. "Present" stays disabled: a screen is shared from the call's controls | The pills keep their own 40px height and `#747775` border, not the measured 179×32 and `#c4c7c5`; the speaker pill was not compared on a screen (2026-11-25) |

### Adaptive stage (RTC-057, RTC-058, RAT-33)

[Google Meet's dynamic layout](https://support.google.com/meet/answer/9292748?hl=en) accounts for window size, participant count and presentation state. Its desktop two-person default floats the self-view. The 234×132 self-view, 24px tile corners and 48px controls follow the desktop measurements above. The following thresholds are Open Workspace choices.

With two people the self-view sits 16px from the lower trailing corner if at least 720×400 is available. With three, a stage at least 3:2 wide has three equal tiles across. A stage at most 3:4 stacks the tiles. In between, the last tile fills the second row. The stage measures the space left after panels and captions. Rows share the width with 8px gaps. Crowded rooms scroll within the grid. Presenting retains the separate strip and fits the shared screen without cropping.

The media controls are centered between workspace tools and call panels. Panel buttons have distinct symbols, translated titles and accessible names. Below 1024px the desktop layout reserves a 32px gap between rows for the 24px panel hints and their 6px offset. On a phone they use 44px targets. Recording and listening status have space above the stage.

### Call header and hang-up (RTC-012)

In a solo Google Meet in Chrome at 1440×900 on 2026-12-15, Meeting details was at the upper left (29×29), People at the upper right (57×36 with a count of one). The dark People panel began at y=64 and was about 368px wide. Chat, meeting tools and host controls used 48px targets at the lower right. The 72×48 hang-up button left immediately.

The workspace uses a 56px header with 36px buttons and an 8px gap before the stage. On phones the header is 48px with 44px targets. The People count excludes waiting participants. Above the stage limit the count shows a lower bound until a complete roster arrives. Agenda, Sources and Recording remain in the bottom bar. The microphone and camera groups sit together. Other primary controls use 24px Material Symbols. More options occupies 36×48 on desktop.

[Google Meet's host flow](https://support.google.com/meet/answer/9303164?hl=en) starts from the single phone button. The full bar keeps that button at 72×48 on desktop and 56×44 on a phone. With `call.end` and others in the call or waiting, it opens a choice between leaving this device and ending the call for everyone. Close or Escape dismisses it. Members and solo hosts leave directly. The compact dock and floating window retain their leave-only controls.

The dark dialog has a local maximum width of 440px. Its actions are at least 44px high and stack on phones. All ten panel buttons and the phone button use the shared tooltip on hover and keyboard focus. Backgrounds uses a landscape, Activities a chart. The Sources and Activities hints explain what each panel contains.

### People in the call

The People panel uses the call's dark palette, a 20px radius and the existing 360px width. The 48px search field filters the admitted roster by name. It leaves waiting and raised hands in their original order. Rows use a 32px avatar, 14px name and 12px role. The name truncates before the controls. Microphone moderation stays on the row. The [participant actions menu](https://support.google.com/meet/answer/9303164?hl=en) offers removal and the host actions available for that participant. Its label includes the person's name. Escape returns focus to that row.

Add people expands the existing external guest form. The invitation field shrinks beside the send button. The list remains flat and the other panel themes are unchanged. The upper left shows the meeting title or code next to Meeting details.

### Personal agent on the meeting microphone

The personal agent menu sits beside People in the header. Its trigger shows the agent's face and name. The two actions are private search, initially scoped to this call, and the employee's microphone listening control. Search needs no audio. Opening the menu leaves the microphone alone. While listening, the notice offers a direct stop action.

Google Meet's **Ask Gemini** field and its **Only you** notice are recorded above. The workspace control names the private recipient and the employee's microphone. Before enabling it, the menu and accessible description explain that the workspace speech provider transcribes the microphone while enabled and only requests addressed to the agent enter the private chat. While the employee is speaking, the indicator appears below the header. After a spoken request, **Show private reply** opens the answer in the notice. On the same 1440×900 desktop a one-line answer measured 316×40 CSS pixels, with 14px text on a 24px line, above the private Chat link. **Review request** opens the signed-in employee’s ordinary approval page in another tab. The meeting stays connected and displays the outcome after the employee returns. A saved Flow draft opens in the same editor from **Preview Flow draft** in a separate tab. Its starter and steps remain available for the employee to review before enabling it. The [Chrome microphone scenario](../../tests/verification/meet/wake-name.mts) exercises both links and clears the previous answer when a new request starts or the private conversation is deleted.

### Captions (MA2)

The band takes the Captions row recorded above. The desktop call has a single captions and translation button between reactions and Raise hand.

| Part | Open Workspace | From the values above |
| --- | --- | --- |
| Button | Captions and translation, 56×48 before Raise hand, uses the `closed_caption` symbol. The panel stays available when a service is missing and explains each disabled control. Choices apply only to the listener. On a 390px phone, primary controls use 44×44 targets with a 2px gap and Leave call uses 56×44. The two rows fit in 108px without horizontal overflow. | Google groups captions and translated speech under one button. The workspace [language panel](#live-caption-translation-and-spoken-interpretation) puts the caption toggle, target language and spoken interpretation together. |
| Band | Above the bar, centred, at most 616px wide (the window less 32px on a phone), on `rgba(32, 33, 36, .8)` with a 12px radius and 8px 12px padding. At most three lines, the newest last; a line leaves 8 seconds after its speaker's last words. Each line: the speaker's 40px picture, the name 500 16px/24px, and the words 400 24px/32px white (18px/24px on a phone). An agent's line carries an "AI" mark, 12px on `#a8c7fa` | The width, the picture, the name and the words. The band's background, radius and the 8-second linger were not measured; the three-line limit keeps the band out of the stage on a phone |

### Presenting a workspace file (MA4)

An admitted participant with screen-sharing permission can present a workspace presentation, spreadsheet, document or PDF directly inside the call without a screen video track. Every participant opens the file in its Univer editor and follows the presenter through whitelisted view operations (`liveshare.operation`) over the collaboration room.

| Part | Open Workspace | Notes |
| --- | --- | --- |
| Present menu | A single 24px screen symbol between the camera and reactions opens a 280px menu above the button with an 8px gap. The two rows are at least 48px high. The 56×48 desktop trigger follows the Google Meet measurement above and becomes 44×44 on a phone. | The menu is a workspace addition for the discussion stage. Opening it starts neither action. Each source has its own unavailable reason and Stop action. |
| Present a file | Opens a 480px modal picker for presentable Drive files (`slide`, `sheet`, `doc`, `smartdoc`, `pdf`). Escape dismisses the picker before selection. | File presentation works without a WebRTC media service on desktop and phone. |
| Stage & header | Replaces the tile grid alongside the `25%` participant strip (`mc-presenting`, radius `8px`, `#202124`). Header bar (`min-height: 44px`, `#282a2c`) shows the file name, presenter or following status, "Following presenter" badge / "Follow the presenter" re-sync button (`32px`, `#a8c7fa`), host "Take over" action and "Stop presenting" button | Manual local scroll or slide/sheet navigation detaches the follower until they press "Follow the presenter". Stopping closes every viewer's editor and revokes temporary view access immediately (AGH-131) |
| Deck controls (presenter only) | Footer bar (`44px`, `#282a2c`) with previous/next (`32×32`), slide counter, and toggles for the `280px` slide list and private speaker notes drawer (`AGH-134`) | Built for people first; never rendered for followers. Verified in desktop and phone Chrome by [the browser scenario](../../tests/meet-present.spec.ts). Side-by-side measurement against Google Meet's Slides in-call drawer is still outstanding |
| Narration indicator & host controls | In the header bar (`.mc-file-bar-actions`): "Narrating" / "Narrating {current} / {total}" pill (`28px`, `--ow-color-primary-container` / `--ow-color-on-primary-container`) visible to everyone while the hosting agent narrates, plus "Narrate this slide" / "Narrate this page" and "Stop narration" buttons (`32px`) for the appointer (disabled with the reason when held or speech synthesis is unavailable) | Wraps cleanly within `390px` phone width with zero horizontal overflow (`AGH-133`) |

### In-call interaction (MA7)

Polls, Q&A queue, emoji reactions, breakout rooms and quick quizzes (AGH-160 to AGH-165), built for people and programs with no model and operable by the hosting agent through the same capabilities. Measured in Chrome on 2026-12-05 by [`tests/meet-interaction.spec.ts`](../../tests/meet-interaction.spec.ts) at 1440×900 (desktop) and 390×844 (phone), taking Google Meet's recorded values above for the control bar, reactions strip, side panel, Polls, Q&A, Breakout rooms and Host controls.

| Part | Open Workspace (measured in Chrome) | From Google Meet above |
| --- | --- | --- |
| Control bar | Desktop `1440×80`, phone `390×176` (`0px` horizontal overflow on both `.mc-bar` and the document). Reactions button `56×48` (radius `24px`, `#333537`, active `#a8c7fa` with `#062e6f`, radius `12px`); disabled with reason when the host turns reactions off | Button `56×48` and active colours match Google Meet's control bar; phone wraps controls inside `390px` |
| Reactions strip & overlay | 9 emoji strip (`👍 👎 ❤️ 😂 😮 😢 🎉 👏 🤔`) above the bar: desktop `370×44`, phone `366×44` on `#282a2c`, radius `36px`. Sent reactions rise over the stage for 4.5 s with sender name; kept ephemeral off the database and business event bus | Google Meet measured `360×40` on `#282a2c`, radius `36px`, with rising reactions; "more emoji" is omitted in favor of the fixed 9-emoji set |
| Activities panel | `360×772` at 1440×900 (`border-radius: 16px`, light panel matching the other call side panels), with tabs **Polls**, **Q&A**, **Breakouts** and **Quizzes**. Anonymous polls and quizzes show aggregate bars and scores with zero voter identity; open quizzes hide correct answers from non-hosts | Width matches the workspace's `360×772` side panel (Google Meet's dark panel measured `358px` wide); Google Meet's light-vs-dark panel difference and lack of an independent Quizzes tab are noted |
| Breakout banner & Host toggle | Banner above the stage shows active breakout rooms, countdown, latest host broadcast and help alerts; Host controls adds the **Let participants send reactions** switch | Google Meet's breakout controls and Host controls reactions switch (live breakout room stage itself was listed under "Not measured" above) |

## The hosting agent

MA1, 2026-12-04. Google Meet has no agent that joins a call as a participant: Gemini takes notes and answers from the side, and is never on a tile or in People. What is built for a meeting's hosting agent ([requirements](../requirements-agent-host.md), AGH-100 to AGH-105) therefore takes Google Meet's measured parts, recorded above, and says which. No Google account was opened for this package, and nothing was measured anew in Google Meet.

| Part | Built as | Taken from |
| --- | --- | --- |
| Tile | Meet's tile (24px radius, `#3c4043`), with the agent's face drawn where a camera-off tile draws the letter picture, 96px (64px on a phone), from the face's definition by Copilot's face component: what the agent does moves the face, which stays still while it is held, blocked or reconnecting, and where less motion is asked for. Under the face, what it does in words, 500 14px/20px `#e8eaed`, announced to screen readers. The name 500 16px/24px white at the bottom left, "Mochi · Ada's agent". No video, no muted badge: the agent has no track. "Reconnecting…" at the top right while no worker holds it | The tile, its name and its reconnecting badge, from "The stage and the bar" and R4 above. The face and the words under it are this workspace's own |
| "AI" mark | 20px high, 6px side padding, 4px radius, `#a8c7fa` with `#062e6f`, 500 11px/16px; at the tile's top left (12px, 16px), after the name in People and in Host controls, and on the lobby card and the pill. Its title says "An AI agent, not a person" | The colours of a control that is on in Meet's bar. The nearest Google element, People's "Visitor" badge for someone outside the organization, was seen but not measured |
| Status pill | At the stage's top right, 12px from the top and 16px from the right: 36px high, 48px radius, `#3c4043` with `#e8eaed`, 500 14px/20px, the mark and "Mochi · Ada's agent is hosting". It is the notice in the call of who hosts (AGH-102, AGH-005) | The status pills' height and radius at the top right ("Page" above); their colours were not recorded, and these are the recording pill's |
| People | A 48px row: the face 32px, the name with the mark, and "Co-host · Hosting · Ready" in 12px `#444746` | People's rows, from "Panels" above |
| Host controls | A section "Hosting agent" under the host's other controls: without an agent, a line on what it does and "Let my agent host", a 40px filled button, disabled with the reason under it; with one, its row, switches "Let the agent hear the room" (disabled with the reason when room hearing is unavailable or for non-hosts) and "Take notes", and "Take over" (or "Resume") and "Stop" as 40px outlined pills | Meet's Host controls hold no such section. The disabled-with-a-reason pattern is the recording panel's (R5, above) |
| Lobby | A separate row beneath both the self-view and the join controls offers hosting to the host and attendance to invitees. It uses the AI mark, a 14px/20px title and a 12px/16px description or disabled reason. The host can appoint an agent or cancel an appointment. The host can configure minutes in Settings → After the meeting. The active listening and note-taking notice stays above the Join button for everyone, including late joiners. | Google Meet's lobby card "Use Gemini to take notes" (322×64 on `#f0f4f9`, radius 16px, "Start" 80×40 on `#e9eef6`), from "Home and lobby" above. The full-width row and the disclosure are specific to this workspace. |
| Listening notice | Beside the hosting pill at the stage's top right (wrapping cleanly within `calc(100% - 32px)` on phones): min-height 36px, 48px radius, `#3c4043` with `#e8eaed`, 500 14px/20px, the agent's 24px face, the "AI" mark, and "{name} is listening" or "{name} is listening · Notes are taken" (measured 450×36 at 1440×900 and 358×48 at 390×844 in Chrome). A status banner announces when listening turns on or off. Hidden when hearing is off, when the agent stops, and during personal captions without agent hearing | The status pills' height, radius and colours from above, and AGH-111 / AGH-114 |

## Meeting title, people and notes before joining

The [Google Meet example](https://workspaceupdates.googleblog.com/2026/10/display-custom-policy-in-green-room-before-Google-Meet-Calls.html) shows the meeting name, three faces and +8, a sentence about who is present, an action for AI notes, then both join controls. The local Chrome comparison uses the same meeting name and eleven admitted test participants. At 1440 × 900 the join column measures 340 × 330 px. The avatar row is 138 × 30 px, the notes request 340 × 74 px and the primary button 246 × 56 px. At 320 × 640 the column is 288 px wide and the button remains fully visible. These are local CSS pixel measurements.

Named meetings use their title as the heading. An untitled room keeps the readiness question. A host or co-host can request notes from eligible transcripts when Minutes is installed. Changing this request leaves recording, transcription and the organization's automatic policy alone. Agent delegation stays in its own row. [The browser test](../../tests/meet-after-meeting.spec.ts) checks the heading, one admitted person, the host control, persistence and the narrow layout.

[Google’s desktop green room](https://workspaceupdates.googleblog.com/2026/10/display-custom-policy-in-green-room-before-Google-Meet-Calls.html) shows the microphone, speakers, camera and effects in a row under the preview. The workspace uses the same order, 32 px controls and 8 px gaps. Other ways to join opens a menu with the reason presenting requires joining first. The preview’s More options button opens Audio, Video, Check network and, for the host, After the meeting. Selecting Check network starts the diagnostic. Noise cancellation and studio sound live in Audio. Lighting and touch-up in Video use the same preferences as Appearance in the effects panel. On phones the device choices move into Settings, with a single effects button below the preview.

When Chrome hides device names, each input has a separate access button. The browser releases the test track before refreshing the choices. Joining still starts with both inputs off unless the person turns them on. Following [Google’s device check](https://support.google.com/meet/answer/10409699), an input level bar below the active microphone reads only the local preview. The speaker icon beside the output selector and the Audio settings can both play a local test through the chosen speaker. Incoming speech uses that same output. If routing fails, a warning offers the system default. Browsers without output selection use the system default. The [device test](../../tests/meet-noise.spec.ts) checks consent and test playback. The [two-person call](../../tests/meet-media.spec.ts) checks the output on received speech. These tests use Chrome’s simulated devices and do not measure physical sound levels.

At 1440 × 900, the 740 × 416 preview and 340 px join column sit 48 px apart. The independent agent row spans 1128 px with 24 px above it. The host's default row measures 68 px high. A pending approval appears directly beneath the agent reminder. The host can approve it without opening Settings. The invitee's optional update opens separately and keeps unsent text when collapsed. Neither form submits the other. At 390 and 320 px the actions stack below their descriptions, with the primary join action above the entire row. Chrome checks the positions and keyboard controls in [the lobby tests](../../tests/meet-agent.spec.ts) and exercises the review flow in [the minutes test](../../tests/meet-after-meeting.spec.ts).

What appointing says when it is not possible: only the meeting's host appoints, and only their own agent; the organization does not let agents host; the workspace has no media service; agents in calls are not part of this installation; the host has no agent yet or paused it; another agent hosts the call. Each is a message of its own, in English and Chinese.

Not measured: Google Meet itself for any of this, since it has no such participant; the agent's states other than ready, listening, held and reconnecting, which only the agent's voice (MA3) produces; a call with several cameras beside the agent. The browser scenario ([`tests/meet-agent.spec.ts`](../../tests/meet-agent.spec.ts)) logs the sizes above at 1440×900 and 390×844, and attaches the screens.

## Microphone noise cancellation

[Google Meet's audio guide](https://support.google.com/meet/answer/9919960) puts noise cancellation in Audio settings before or during a meeting. It lists the Business Plus default as on. The workspace initially requests noise suppression and shows the actual device setting as soon as a microphone opens. With a microphone off, changing the choice requests no capture. Screen-share audio has a separate track.

Desktop Chrome at 1440×900 showed a 44px label row and an 18×18 checkbox in the lobby’s Audio settings and the in-call audio menu. The 40×48 settings button and 48×48 microphone button have separate pointer targets across the existing 88×48 group. The [browser test](../../tests/meet-noise.spec.ts) verifies the same producer stays muted while the person's chosen input switches processing. Chrome's synthetic microphone and the native mediasoup worker were used. These figures are workspace measurements. The Google settings panel and acoustic performance on physical microphones were not measured.

## The call while elsewhere (MC1)

While a person in a call opens a Doc or another app in the same tab, the call goes on and stands docked at the foot of the page (RTC-063, [decision 0097](../decisions/0097-the-call-stays-in-the-tab.md)). Google Meet keeps a meeting in a tab of its own and has no such surface to measure, so the dock follows **Material Design 3's components** through the pack's tokens, with Material Symbols. The values were read in Chrome at `1440 × 900` on 2026-12-11 ([`meet-stays.spec.ts`](../../tests/meet-stays.spec.ts) checks them).

| Part | As built |
| --- | --- |
| The surface | Fixed 16px from the foot and from the start of the page, 64px high and as wide as its content (about 514px with a short name), corners of 16px, surface container high, the popup elevation; padding 16px at the start and 12px at the end, 12px between its parts. It stands above the app's page and below its dialogs |
| Name | An 8px dot of the success colour, then the meeting's name in 14px/20px medium, cut with an ellipsis past 200px |
| Microphone, camera, hand | Material 3 icon buttons, 40 × 40 with 20px icons, 8px apart. A microphone or camera that is off takes the error container, as the call's own bar shows it off in red; the raised hand takes the secondary container. One that cannot act now is disabled with the reason as its tooltip |
| Back to meeting | A tonal button: 40px high, corners of 20px, the secondary container, an 18px icon and the label in 14px/20px medium, 16px before the icon and 24px after the label. On a phone it shows the icon alone and keeps its name |
| Leave | A filled error button, 56 × 40 with corners of 20px, as the call's own Leave is wider than its other buttons |
| On a phone | 8px from the edges, as wide as the screen, the name taking what room is left |
| Another tab | The lobby says "You're in a call in another tab of this browser. Leave it there to join here." above a disabled Join now |
| Another meeting in this tab | The page says "You're in another call", with Back to meeting (filled) and Leave that call (outlined) |

Not compared yet: the dock beside Google Chat's and Google Meet's small call surfaces. That needs a Google Meet call joined in the test workspace, which asks for the camera and the microphone, which only the owner may allow.

## Picture-in-picture (MC2)

Google Meet's picture-in-picture, in Chrome on a computer ([Google Meet Help](https://support.google.com/meet/answer/13665919), [decision 0098](../decisions/0098-picture-in-picture-in-the-browser.md)): More options in the call's bar, a 48px round button like the bar's others before Leave, opens a menu with **Open picture-in-picture** and **Settings**. Settings is Google Meet's dialog (the row "Settings" above) with Audio, Video and General. General opens first and **Automatic picture-in-picture** offers, as radio buttons, the four choices Google Meet's settings offer: Never, Only for switching tabs, Only for sharing a window or screen, Always (chosen until the person chooses). The values below were read in Chrome on 2026-12-11 ([`meet-floating.spec.ts`](../../tests/meet-floating.spec.ts) attaches the window's picture).

| Part | As built |
| --- | --- |
| The window | Asked of the browser at 360 × 480, the size of a portrait phone call; the person may move and resize it. Dark like the call: `#131314` |
| Top | 48px: the meeting's name in 14px/20px medium, and Back to tab as a text button, 32px high, `#a8c7fa`, at the end, as Google Meet puts it top right |
| Tiles | A column, 8px apart and from the sides, each `#3c4043` with 8px corners and the person's name at the bottom start in 12px white; a camera fills the tile, a shared screen is fitted on black and named "<name> is presenting". With the camera off, the same avatar as in the room is shown at 48px. The one speaking has a 3px `#a8c7fa` ring. Four at most, what is presented first |
| Caption | While captions are on, the latest one under the tiles: the speaker in bold and the text, white on `rgba(32, 33, 36, .9)`, 8px corners |
| Controls | The docked call's controls (MC1) in a 64px row, centred: microphone, camera, hand and captions as 40px round buttons on `#333537` (`#ea4335` when a device is off, `#a8c7fa` when the hand or captions are on), and Leave, 56 × 40 on `#db372d` |
| Settings | 800 × 650 at most, 8px corners, on the surface; "Settings" in 22px/28px regular with a 48px Close at the end; the tabs 248px wide down the start side, each 48px high, the chosen one on the primary container in the primary colour with its end rounded 36px; the group's name in 16px/24px medium, a line under it in 14px/20px, and each choice a 48px row with its 20px radio button |
| When it cannot open | Where the browser has no floating window the item is disabled with "Picture-in-picture is available in Chrome on a computer."; when the browser refused to open it by itself after sharing, the call says "Picture-in-picture didn't open by itself. Open it from More options." for 8 seconds |

Not compared yet: the window beside Google Meet's. That needs a Google Meet call joined in the test workspace, which asks for the camera and the microphone, which only the owner may allow; the automatic opening on a tab switch also needs a real Chrome with the site's permission.

## Not measured

A call with several cameras on, screen sharing by someone else, a breakout room that is open, live streaming, the notes and recording as they arrive in Drive, and a narrow window.

## Recordings

The Drive reader places video next to its transcript on a desktop at least 1000 px wide. The compact Meet details panel and narrower readers stack the two. Spoken passages have a visible label and a 4 px blue edge. The transcript scrolls within its own 440 px maximum height while following playback. Searching, scrolling or switching off **Follow playback** lets the reader browse. Selecting the sentence or time keeps a camera or presentation that covers the passage. **Listen to original microphone** opens the cited audio. Simultaneous voices appear together on video, and the selected microphone highlights its own voice. Google Drive also highlights spoken text and supports jumping from transcript to video. [Google Drive video transcripts](https://workspaceupdates.googleblog.com/2025/02/google-drive-video-transcripts.html)


R5 adds a checkbox for cameras and shared screens to the start confirmation. For a multi-track recording, the player labels each source with its participant and selects its matching audio or video and download. The existing Meet panel and dialog dimensions apply. Google documents a single recording of the active speaker and presented material. OWS also offers a participant source selector. [Google Meet recording help](https://support.google.com/meet/answer/9308681)

R5, 2026-11-25. Not measured: no Google account was opened for this package, so what is built takes the values already recorded above for Recording (the "Record your video call" panel, the 560×220 dialog on `#e9eef6` with a 28px radius, the 48px "Start recording" button on `#a8c7fa`, the "Make sure everyone is ready" and "Stop recording?" dialogs, and the "Recording" pill at the top). What follows are this build's own values, to be compared with Google Meet at 1440×900 and 390×844 before the package is done.

| Part | Built as | Differs from Google Meet |
| --- | --- | --- |
| The pill | 32px high, radius 16px, `#3c4043` with `#e8eaed` text, a 10px `#ea4335` dot, 12px from the top and 16px from the left of the stage | Its colors and position are not measured; Google folds pills into icons when space is short, which this does not |
| The panel | A side panel of the call, 360px, titled "Recording"; the text says what is recorded (each microphone a track), that the recording is its starter's until shared, and that calls are encrypted in transit, not end to end | Google's panel has an illustration, where the file is saved, a captions language link and the checkboxes for captions, a transcript and Gemini's notes; none of those exist here, and none is shown |
| Starting and stopping | One 48px button, then the dialog, whose confirming button is 40px on `#0b57d0` | Google's dialog offers "Also stop transcription" and "Also stop taking notes"; there is no transcription to stop yet (R6) |
| Not allowed | The button disabled, its title and a line under it giving the reason: the organization's setting, not a host, no recorder, no media service, end-to-end encrypted media | Google hides recording where it is not allowed |
| A meeting's recordings | In Meeting details, under "Recordings": each recording one may open, its start, its state, a note for a partial one, and an audio player that reads through the workspace | Google links recordings from the Calendar event and plays them in Drive's player, with video |

### Private notes for the active recording

In desktop Chrome at 1440 × 900, the workspace’s Recording panel measured 360 × 804 px, 16 px from the right edge and 8 px from the top. **Request private notes** measured 312 × 48 px and had 24 px of side padding inside the panel. At 1280 × 720 the panel measured 360 × 624 px and the button kept the same dimensions. The panel explains that both configured models process the whole selected recording after it finishes. Confirming shows a status in the same panel. Reopening it during the call keeps that status.

The [Google Meet reference above](#gemini-in-the-call) places its notes control in the top-right toolbar. Google lets hosts choose recipients and can take notes in a meeting without a saved recording. OWS places the request in the existing recording’s panel and gives the resulting transcript and cited Smart Doc to the organizer. The recording indicator stays visible to everyone. [Google Meet Help](https://support.google.com/meet/answer/14754931).

### Recorded microphone transcript

At a 1440 × 900 desktop viewport, the transcript occupies the recording player's 960 px content column. It shows a request button until the person requests recognition. Each recognized passage has a microphone identifier and a button showing its position on the recording timeline. The button plays the corresponding source track at that point; the displayed language comes from recognition. Reopening a finished transcript makes no new model request. The production browser scenario, `tests/meeting-transcript.spec.ts`, captures the reader and checks access through the signed-in Drive file on SQLite and PostgreSQL. A side-by-side measurement of Google's post-meeting transcript reader is still outstanding.

While transcription is pending, the status in that same column shows how many queued tasks precede this transcription. The next recording displays “Next in the transcription queue.” If the speech service asks the worker to wait, the reader shows its earliest next attempt in the person's format region and time zone. The reader checks the person's ordinary permission to read the task. When the task status is private, the recording keeps its general progress text. On SQLite and PostgreSQL the desktop reader followed the cancellation of the preceding request, a six-second provider delay and the completed transcript without submitting another job.

In the 1440 × 900 recording reader, the authorized reader can choose **Download subtitles (.vtt)** below the transcript segments. The 960 px transcript panel retains its original width. The installed desktop browser loaded the downloaded file as a native text track on SQLite and PostgreSQL: its one microphone cue began at 1.010 seconds and ended at 1.080 seconds. Downloading and reopening the reader made no additional speech-model call.

A decision or action found in Admin › Apps › Knowledge opens the corresponding minutes item with keyboard focus on the cited text. The recording time plays the original passage. A changed revision asks the reader to return to the current source. [Cited decision browser scenario](../../tests/knowledge-meeting-facts.spec.ts)

The desktop reader lets an editor choose **Correct passage**, change the literal words and confirm or clear a speaker with the existing organization people picker. The microphone stays visible beside the passage. **Previous revision** reopens the original words, their playable times and the earlier minutes and editable Doc. **Next revision** returns to the corrected text and its separately generated draft. In production desktop Chrome, the earlier minutes retained their 960 px region at 1440 × 900 on SQLite and PostgreSQL. The focused scenario captures the original evidence after a correction. [Meeting minutes browser scenario](../../tests/meeting-minutes.spec.ts)

**Find in transcript** searches the revision on screen. A reader can select the time beside a result to hear the original microphone. At 1440 × 900 the panel measured 960 px on SQLite and PostgreSQL. In production desktop Chrome, searching for `resume` found the corrected word `résumé`. Returning to the original revision cleared the search, and the same query yielded no passages. Searching for the original words found their unchanged time. [Recording reader browser scenario](../../tests/meeting-transcript.spec.ts)

The transcript shows **Estimated voice** with a microphone-local number when a speech provider distinguishes voices. **Confirmed speaker** names a member only after an editor chooses one. The existing desktop transcript scenario covers this distinction on both databases; its attachment records the reader at 1440 × 900. An authenticated Google comparison of estimated voices on one shared microphone is still outstanding.

In the 960 px transcript column, a passage can show the speech service’s overlap, inaudible or uncertain-speaker marks. Opening **Original recognition from** shows the Whisper fields with their original units. Desktop Chrome at 1440 × 900 on SQLite and PostgreSQL showed both reported zero values. A separate provider response contained a timed inaudible interval without words. Selecting its time played the original microphone from 0.020 seconds. The [reader test](../../tests/meeting-transcript.spec.ts) retains a capture of the expanded scores. The observed Google reference did not expose comparable model diagnostics.

### Cited meeting minutes

A signed-in person opens a recording, generates its transcript and then chooses **Generate meeting minutes**. At 1440 × 900, production Chrome measured the minutes region at 960 px on SQLite and PostgreSQL. Its topic, decision, disagreement and proposed-action entries include time buttons. Choosing a time plays the cited microphone track at the original passage. The browser scenario reopens the draft and checks that generating it made one text model call. Its desktop capture is attached by [the browser test](../../tests/meeting-minutes.spec.ts).

The reader offers **Uncited transcript passages** after the summary when that revision contains other spoken passages. The disclosure starts closed. With one cited action and one uncited commitment, the expanded minutes region measured 960 × 302 px in desktop Chrome at 1440 × 900. Its time button sought to the original microphone track. The [meeting minutes scenario](../../tests/meeting-minutes.spec.ts) attaches the expanded view and also checks a revision with every spoken passage cited.

An editor can revise one point and download the current draft as Markdown. In production desktop Chrome on both databases, the downloaded file retained the cited recording interval and showed typed markup as literal text. Reopening the recording showed the saved edit. In the same 960px reader, **Create private Doc** copies the current minutes revision and its cited recording times. **Open minutes document** opened the native Docs canvas in production desktop Chrome with both SQLite and PostgreSQL. Returning to the reader kept the same link without another model call.

An employee with proactive work enabled can open **Open recording, transcript and minutes** from their agent's private Chat. In desktop Chrome at 1440 × 900, the link opened the recording's transcript and minutes. An edit appeared in the open conversation and deleting the recording removed both its decision and the link. Chat rechecks visible minutes on source and access changes, on focus, and every 30 seconds while the page is visible, since a person losing access can also lose the source's live events. [Private Chat browser scenario](../../tests/verification/meet/private-chat-minutes.mts)

### Notes

On November 29, 2026, desktop Chrome at 100% zoom displayed an organizer-provided Google Meet document with separate Notes and Transcript tabs. The Notes tab placed the date above the meeting title, followed by links to the meeting records and bold Summary and Details headings. The toolbar showed 12 pt for normal text. This example had too little supported speech for generated notes, so it supplied no next-steps layout to measure. [Google Meet's notes guide](https://support.google.com/meet/answer/14754931?hl=en)

Google's published desktop example shows an action list after Details. It uses an empty checkbox on each row and compact chips for a known person or due date. Measured in the 1600 × 1075 source image, the three checkbox outlines span 17 image pixels horizontally and 17–18 vertically. Their top edges are 44 image pixels apart. These are raster measurements from the published example. The organizer's live document above supplied the toolbar and tab observations. [Google Workspace's illustrated notes example](https://workspaceupdates.googleblog.com/2025/02/google-meet-take-notes-for-me-next-steps.html?hl=en_CA)

OWS opens an editable, pageless Univer Smart Doc from the private recording reader. Supported decisions and topics appear under Summary, proposed actions under Next steps, each with its transcript revision and original time range. The source recording and transcript remain in the permission-checked Meet reader. The desktop test uses a synthetic meeting for its Smart Doc capture.

The action editor uses the workspace person picker and a calendar-date field in the same 960px desktop reader. An action awaiting a person offers **Choose an owner** beside its recording citation. A dated quotation sits above the editor and explicit **Use suggested date** and **Save changes** controls retain the date. The [production browser scenario](../../tests/meeting-minutes.spec.ts) picks a real member, saves the dates and reads them back in the downloaded Markdown on both databases. The Google sources above provide no equivalent measurements for this editor.

When attendance tracking is on, the organizer’s secretary can propose sending the decisions and action items to employees who actually attended. The generic approval shows the recipients and the full text. Approving delivers a workspace notification to each listed employee. Editing the minutes requires a new review. Receiving the notification does not grant access to the recording or minutes.

## Attendance reports

[Google Meet's organizer guide](https://support.google.com/meet/answer/10090454) places attendance tracking in Host controls and describes each person's arrival, exit and total attendance. Workspace follows that control placement. Its organizer opens the report from the meeting's entry under Meetings and downloads a CSV. Google documents delivery by email. Its guide does not give panel or table dimensions.

The Workspace production browser check uses two signed-in people. At 1440×900 it opens the organizer's report, and at 390×844 the 358px-wide dialog leaves a 16px margin on either side. Each participant has labeled arrival, exit and duration rows; Download CSV and Close use the shared 40px actions. Each view uses the existing Meet home and Host controls. A live Google organizer report was unavailable for direct measurement.

## Raised hands in People

On a 1440×900 desktop, the workspace’s People panel measured 360px wide, with a 312×48px row for each raised hand and a 40×40px button to lower it. The existing Google reference above measured a 358px panel. The [moderator’s reference](https://support.google.com/meet/answer/10159750) puts the raised-hand queue in People and offers individual and collective lowering.

The [desktop scenario](../../tests/meet-hands.spec.ts) opens the same call as a host and a participant. Both see the names in raise-time order. Lowering one hand updates that person’s button and lowering the displayed queue clears it in both windows. Actions on an older roster require a refresh if a selected hand changed. Auto-lowering after someone speaks and camera gestures remain separate work.

## A participant's private search

The participant opens **Search privately with** their secretary from the personal agent menu beside People, including when the microphone is off. **This meeting** searches the current call. **My workspace** explicitly widens the search. A citation opens in a separate tab so the participant stays in the call. In the weekly-report rehearsal Bob finds his confirmed quotation and opens the spoken commitment from his own Tasks. Withdrawing the evidence share invalidates the earlier citation. [Meeting rehearsal](../../tests/meeting-report-delivery.spec.ts)

## Hosting by the agenda (MA5)

Google Meet does not ship a built-in live agenda sidebar with per-item time budgets, parked items and host-to-agent instructions, so Open Workspace places **Agenda** in the existing call side panel alongside People and Chat and surfaces the current item and timer as a compact stage pill.

Measured in production Chrome by [the agenda browser scenario](../../tests/meet-agenda.spec.ts):

| Surface | Desktop (`1440 × 900`) | Phone (`390 × 844`) | Notes |
| --- | --- | --- | --- |
| Stage agenda pill (`.mc-agenda-pill`) | `221.7 × 36 px` at `(1202.3, 12)` | `221.7 × 36 px` at `(152.3, 12)` | Shows current item title and elapsed/allocated minutes; turns amber at the warning threshold (`meet.agendaWarningPercent`, default `80%`) and red on overrun |
| Agenda panel (`.mc-panel`) | `360 × 772 px` at `(1064, 40)` | `390 × 844 px` at `(0, 0)` | Full-height side panel on desktop and full-screen sheet on phone with zero horizontal overflow (`scrollWidth <= innerWidth`) |

The panel shows the meeting goal, progress bar, item list with allocated budgets, status badges (`Upcoming`, `Current`, `Done`, `Parked`), recorded decisions and action items (keeping missing owners or dates explicit), the raised-hand queue in raise-time order with **Call next**, parked items with who raised them and an add form, carried-over open items from the previous call, and a host-only instruction box (`meet.agent.instruct`) for the appointed hosting agent. Non-hosts see the live agenda read-only and do not see host mutation controls.

## Sources panel (MA6)

2026-12-04. Google Meet's [Ask Gemini](#gemini-in-the-call) panel (measured above at 360px wide with an "Only you" notice) answers only the asker privately and shows no shared citations for the room. Open Workspace's **Sources** side panel (`modules/meet/client/SourcesPanel.tsx`, requirements [AGH-150 to AGH-154](../requirements-agent-host.md)) sits beside People and In-call messages in the call's 360px panel slot, showing everyone in the call the hosting agent's grounded public answers, clickable citations (each checked against the reader's own current access), open questions noted for minutes, and — in a separate **Only you** section — the signed-in reader's own private answers (never spoken aloud, never shown to other participants, and never included in minutes). In-call chat replies posted by the hosting agent carry the same "AI" mark as its tile.

| Viewport | Part | Measured (Chrome) | Notes |
| --- | --- | --- | --- |
| Desktop 1440×900 | Sources side panel (`.mc-panel`) | 360×772 CSS px | Same 360px width as In-call messages and People (Google Meet reference: 358px), using `--ow-color-surface`, `--ow-color-surface-container-low`, `--ow-color-outline-variant`, `--ow-color-primary`, and `--ow-color-on-surface-variant` tokens |
| Desktop 1440×900 | Ask form (`sources-ask-form`) | 312×162 CSS px | 24px horizontal padding, Public / Private (only you) mode toggle, link to personal agent in private mode |
| Desktop 1440×900 | Cited answer card (`source-answer`) | 312×216 CSS px | Agent name + "AI" mark, channel + timestamp, question, grounded answer, clickable citation cards (`#/file/<id>`) or "Note for minutes" action when no source matched |
| Phone 390×844 | Sources full-screen sheet (`.mc-panel`) | 390×844 CSS px | Full-screen sheet over the call with zero horizontal overflow; ask form 342×106 CSS px, cited answer card 342×188 CSS px; `.mc-bar` wraps panel buttons cleanly inside the viewport |

Verified in production Chrome on both viewports by [`tests/meet-sources.spec.ts`](../../tests/meet-sources.spec.ts) (HAT-47 to HAT-50), which attaches desktop and phone captures. No new Google Meet measurement was taken because Google Meet has no room-wide shared Sources panel.

## Continuous AI lecture (MA4)

The existing file picker includes an opt-in lecture group above the file list. It uses a 12px inset and radius, an 8px gap, 14px labels and 12px disclosure text. The secondary listening control appears only for a lecture and defaults off. The primary selection discloses both co-host appointment and public reading of notes. The desktop and phone widths are exercised by `tests/meet-present.spec.ts`.

The picker uses the existing 480px desktop and 92vw narrow layout, capped at 90dvh with scrolling. A 20px-radius search field with 16px horizontal padding filters the host's own list. A spoken title pre-fills that field. Selecting a row still confirms the public presentation. When listening is enabled a separate checkbox controls continuation after questions.

The presenting host's file bar reuses the existing 32px controls with a 16px radius, 14px horizontal padding and an 8px gap. Start AI lecture sits beside single-page narration. During a lecture the primary action changes between Pause and Resume. Stop discards progress. This workspace-specific control uses the same wrapping group on phones. The isolated presentation case in `tests/meet-present.spec.ts` exercises these transitions.

## Live caption translation and spoken interpretation

[Google Meet's translated captions and speech translation guides](https://support.google.com/meet/answer/16221730) let each participant select a target caption language and optional speech translation without affecting other participants, keeping the speaker's audio low underneath spoken interpretation.

The **Captions and translation** button previews a dark popover on mouse hover. A click, tap or Enter keeps it open. Opening from the caption language chip puts focus on that button. Escape returns focus to the trigger. The popover includes a caption toggle, a target language selector (**Original language** or a target language), a **Spoken interpretation** switch, and a reminder that the meeting transcript always keeps the original spoken language. When no translator or speech model is configured, the corresponding control is disabled and displays the reason inline (HAT-70). When a participant chooses a target language, the 616 px caption band above the control bar shows a language chip, translated lines with a one-click **Show original** disclosure, and — when spoken interpretation is enabled — a **Machine interpretation** badge while remote participant audio is ducked to 20% volume.

Measured in production Chrome ([`tests/meet-live-translation.spec.ts`](../../tests/meet-live-translation.spec.ts)):

| Part | Desktop (1440×900) | Phone (390×844) |
| --- | --- | --- |
| Caption translation popover | 340 × 337 px, centered above the control | 358 × 337 px, 16 px side margins, pinned at top so `.mc-bar` stays unobstructed |
| Translated caption band (expanded with Show original) | 616 × 182 px | Scales to `100% - 32px` |
| Control bar `.mc-bar` overflow | 0 px horizontal overflow | 0 px horizontal overflow |
