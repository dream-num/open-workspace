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

Nothing here was measured anew. R3 takes the values recorded above, and was not compared with Google Meet on a screen: the page's calls with real media have not run in a browser yet.

| Part | Open Workspace | From the values above |
| --- | --- | --- |
| Page and tiles | `#131314`. A tile has a 24px radius, the name in 500 16px/24px white at the bottom left and a 28px muted badge at the top right, from the call's own list of tracks. A camera's video fills its tile, one's own as in a mirror unless it is a phone's back camera. A camera that is paused shows the person's picture, not its last frame. A video this browser has no codec for says so on the tile | The colour, the radius, the name and the badge. The tile keeps `#3c4043`, not the person's colour, and the self-view is a tile of the grid, not a floating one |
| Control bar | Buttons 48px high with a 24px radius on `#333537` with `#e3e3e3` icons: the microphone and the camera 48×48 beside a 40×48 settings button in an 88×48 group on `#282a2c` (R4), Present and Raise hand 56×48, Leave call 72×48 on `#db372d`. A button that is on, Present while presenting, turns `#a8c7fa` with `#062e6f` and a 12px radius. On a phone a round 48px button turns the camera, shown while the camera is on, and Present is left out, since a phone's browser shares no screen | The sizes, the radius and the colours. Without reactions, captions and More options, which are not built. Microphone and camera are red (`#ea4335`) when off; Google Meet's own value for that was not recorded |
| Device menus (R4) | The settings half opens a menu above it on `#1e1f20` with a 12px radius and 48px rows, the radius and rows of the More options menu: under "Microphone" the microphones and under "Speakers" the speakers where the browser lets a page choose them, or under "Camera" the cameras, the one in use with a check. Choosing one switches to it at once. Disabled with the reason, as the controls are, while the call has no media. Left out on a phone, which turns its camera instead | Google Meet's own device menu was not measured: its colours, width and the level meter beside the microphone are not taken. Only the More options menu's radius and rows are |
| Reconnecting (R4) | A tile whose person's devices all lost their connection says "Reconnecting…" in a 12px badge at its top right, until the person is back or leaves after the grace period | Not measured |
| Disabled controls | Microphone, camera and Present are disabled, with the reason as their title, while the call has no media, while it is being set up, where this browser cannot carry it, and where the call's rules do not let the person publish that kind. What a host stopped does not disable the control: the person may turn it on again where the rules allow | Not measured |
| Presenting | A pill at the top, 36px high on `#282a2c` with an 18px radius: "You are presenting" and "Stop presenting", 32px high on `#a8c7fa`. A shared screen fills a tile with an 8px radius at the left, one's own too, and the people stand in a column at the right, a quarter of the width. The browser's own picker chooses what is shared | The pill's height, colours and radius, the screen tile's radius, and the column. Without the presentation-audio switch, annotation, and scroll and zoom |
| The state of the media | One line above the stage, only when media is not live: unavailable, being set up, reconnecting, not possible with this browser's formats, or not started by this browser. Further lines say that a host turned a device off, that the browser paused the camera or the microphone, that a device could not be opened and why, and that the browser holds back sound until the person allows it, with a "Turn on sound" action in `#8ab4f8` | Google Meet has no such lines; it shows snackbars, whose measures are not recorded. The action's colour is the snackbar action's |
| Lobby | The microphone and camera that are on when Join is pressed are on in the call, with the devices chosen there. The device pills are the microphone, the speakers and the camera, in Google Meet's order (R4); the speakers chosen are the call's. A browser that cannot choose its speakers shows that pill disabled, "System default", with the reason in its title. "Present" stays disabled: a screen is shared from the call's controls | The pills keep their own 40px height and `#747775` border, not the measured 179×32 and `#c4c7c5`; the speaker pill was not compared on a screen (2026-11-25) |

Still apart from Google Meet in the call: the side panels are light where Google Meet's are dark (`#1e1f20`, 358px, radius 20px), the bar has no time and code at the top left of the page, and the panels' buttons at the bottom right are text.

## Microphone noise cancellation

[Google Meet's audio guide](https://support.google.com/meet/answer/9919960) puts noise cancellation in Audio settings before or during a meeting. It lists the Business Plus default as on. The workspace initially requests noise suppression and shows the actual device setting as soon as a microphone opens. With a microphone off, changing the choice requests no capture. Screen-share audio has a separate track.

Desktop Chrome at 1440×900 showed a 44px label row and an 18×18 checkbox in both the lobby and the audio menu. The 40×48 settings button and 48×48 microphone button have separate pointer targets across the existing 88×48 group. The [browser test](../../tests/meet-noise.spec.ts) verifies the same producer stays muted while the person's chosen input switches processing. Chrome's synthetic microphone and the native mediasoup worker were used. These figures are workspace measurements. The Google settings panel and acoustic performance on physical microphones were not measured.

## Not measured

A call with several cameras on, screen sharing by someone else, a breakout room that is open, live streaming, the notes and recording as they arrive in Drive, and a narrow window.

## Recordings

R5, 2026-11-25. Not measured: no Google account was opened for this package, so what is built takes the values already recorded above for Recording (the "Record your video call" panel, the 560×220 dialog on `#e9eef6` with a 28px radius, the 48px "Start recording" button on `#a8c7fa`, the "Make sure everyone is ready" and "Stop recording?" dialogs, and the "Recording" pill at the top). What follows are this build's own values, to be compared with Google Meet at 1440×900 and 390×844 before the package is done.

| Part | Built as | Differs from Google Meet |
| --- | --- | --- |
| The pill | 32px high, radius 16px, `#3c4043` with `#e8eaed` text, a 10px `#ea4335` dot, 12px from the top and 16px from the left of the stage | Its colors and position are not measured; Google folds pills into icons when space is short, which this does not |
| The panel | A side panel of the call, 360px, titled "Recording"; the text says what is recorded (each microphone a track), that the recording is its starter's until shared, and that calls are encrypted in transit, not end to end | Google's panel has an illustration, where the file is saved, a captions language link and the checkboxes for captions, a transcript and Gemini's notes; none of those exist here, and none is shown |
| Starting and stopping | One 48px button, then the dialog, whose confirming button is 40px on `#0b57d0` | Google's dialog offers "Also stop transcription" and "Also stop taking notes"; there is no transcription to stop yet (R6) |
| Not allowed | The button disabled, its title and a line under it giving the reason: the organization's setting, not a host, no recorder, no media service, end-to-end encrypted media | Google hides recording where it is not allowed |
| A meeting's recordings | In Meeting details, under "Recordings": each recording one may open, its start, its state, a note for a partial one, and an audio player that reads through the workspace | Google links recordings from the Calendar event and plays them in Drive's player, with video |

### Recorded microphone transcript

At a 1440 × 900 desktop viewport, the transcript occupies the recording player's 960 px content column. It shows a request button until the person requests recognition. Each recognized passage has a microphone identifier and a button showing its position on the recording timeline. The button plays the corresponding source track at that point; the displayed language comes from recognition. Reopening a finished transcript makes no new model request. The production browser scenario, `tests/meeting-transcript.spec.ts`, captures the reader and checks access through the signed-in Drive file on SQLite and PostgreSQL. A side-by-side measurement of Google's post-meeting transcript reader is still outstanding.

In the 1440 × 900 recording reader, the authorized reader can choose **Download subtitles (.vtt)** below the transcript segments. The 960 px transcript panel retains its original width. The installed desktop browser loaded the downloaded file as a native text track on SQLite and PostgreSQL: its one microphone cue began at 1.010 seconds and ended at 1.080 seconds. Downloading and reopening the reader made no additional speech-model call.

### Cited meeting minutes

A signed-in person opens a recording, generates its transcript and then chooses **Generate meeting minutes**. At 1440 × 900, production Chrome measured the minutes region at 960 px on SQLite and PostgreSQL. Its topic, decision, disagreement and proposed-action entries include time buttons. Choosing a time plays the cited microphone track at the original passage. The browser scenario reopens the draft and checks that generating it made one text model call. Its desktop capture is attached by [the browser test](../../tests/meeting-minutes.spec.ts).

An editor can revise one point and download the current draft as Markdown. In production desktop Chrome on both databases, the downloaded file retained the cited recording interval and showed typed markup as literal text. Reopening the recording showed the saved edit.

Google Meet saves the notes in a Google document and can share it according to the organizer's settings. The workspace currently displays a private structured draft on the recording page. A visual measurement of Google's post-meeting notes document remains open. [Google Meet's notes guide](https://support.google.com/meet/answer/14754931?hl=en)

## Attendance reports

[Google Meet's organizer guide](https://support.google.com/meet/answer/10090454) places attendance tracking in Host controls and describes each person's arrival, exit and total attendance. Workspace follows that control placement. Its organizer opens the report from the meeting's entry under Meetings and downloads a CSV. Google documents delivery by email. Its guide does not give panel or table dimensions.

The Workspace production browser check uses two signed-in people. At 1440×900 it opens the organizer's report, and at 390×844 the 358px-wide dialog leaves a 16px margin on either side. Each participant has labeled arrival, exit and duration rows; Download CSV and Close use the shared 40px actions. Each view uses the existing Meet home and Host controls. A live Google organizer report was unavailable for direct measurement.
