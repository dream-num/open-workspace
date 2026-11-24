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

On 2026-11-23, the workspace Meet component in Chromium at the same 2560×1313 viewport measured 64px for the top bar, x=20 for the logo, 104×56 for each rail entry, 64×40 for Join and 48×56 for a day. The green New meeting button measured 48px high with a 24px radius and an RGB background of (196, 238, 208). The empty-state heading used a 40px line height. At 390×844 the home fit the viewport horizontally.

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

### Gemini in the call

| Part | Google Meet |
| --- | --- |
| Take notes | Offered in the lobby and by the pen-spark button at the top right. Its panel, under the bar: "Gemini is taking notes — Notes will be available after the meeting"; Settings ▾ with rows on `#333537` (notes go to invited guests in the organization; length Standard; sections Summary, Details, Next steps…; the meeting language); a notice that audio is used and kept temporarily; "✦ Catch me up" (`#004a77`) and "Stop taking notes". A first-time tip explains that Meet follows the conversation to write a summary with action items |
| Ask Gemini | A field at the bottom left (360×58 on `#1e1f20`, radius 28px) with an "Only you" chip: answers are seen by the asker alone. Focused, it grows into a card with that notice and suggestions ("Summarize the discussion so far"). A question opens a panel 360px wide at the left of the stage, with a blue glow: the question in a bubble at the right (`#1e1f20`, radius 16px with the top right corner 4px), "Collecting info…", then the answer 14px/24px with a heading and bullets drawn from what was said and what was shared, a source count, Copy, Report and thumbs, and further suggestions. Catch me up asks the same panel to summarize. With little said, it answers that it found nothing to summarize |
| Speech translation | "Translate speech" asks "What language do you want to hear?" (a select and Next), then "Let Gemini translate what you say for others", which translates one's speech in a voice like one's own, with a note that no voice data is kept, and "Not now" or "Translate me". Each tile then shows a "Not translating ▾" chip, and a tooltip says when others did not allow their voice to be translated. It was not turned on |
| In-person notes | From the home page, a dark page "Take notes" with a card 360×410 on `#282a2c`, radius 16px: "Let Gemini take notes for in-person meetings" in a blue-to-violet gradient, what is captured, "Let everyone know Gemini will be taking notes", Settings, and "Start taking notes" 328×56 on `#a8c7fa`. It was not started |

### What the call shows of its media (R3)

Nothing here was measured anew: R3 uses the values recorded above and the classes R2 made from them, and was not compared with Google Meet on a screen, since no call carries media yet.

| Part | Open Workspace |
| --- | --- |
| Microphone and camera | Two buttons at the start of the control bar, in the bar's own button shape, red when off as Google Meet's are. Without the "^" settings half, which is not built. Disabled, with the reason as their title, while the call has no media, while it is being set up, where the page has no media device, and where the call's rules do not let the person publish |
| The state of the media | One line above the stage, only when media is not live: unavailable, being set up, reconnecting, not possible with this browser's formats, or not possible in this version of the page. Google Meet has no such line; it stands where a call here can be joined without any media |
| Tiles | The muted badge at the top right of a tile whose person has no microphone on, from the call's own list of tracks. A camera's video fills its tile, one's own mirrored. A video this browser has no codec for says so on the tile instead of staying black |
| A host's stop | A line says that a host turned the microphone or camera off, and that the person can turn it on again where the rules allow. Google Meet shows a snackbar; its measures are not recorded |

## Not measured

A call with several cameras on, screen sharing by someone else, a breakout room that is open, live streaming, the notes and recording as they arrive in Drive, and a narrow window.
