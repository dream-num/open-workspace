# Voice input, compared with Google's microphones

The shared voice input ([design/voice-input.md](../design/voice-input.md), section 6) is one component in `platform/client-core/src/voice/` that every composer mounts. This page holds what Google's products show for speaking, what the workspace takes from each and what differs. The references are the ones [requirements-voice-input.md](../requirements-voice-input.md), section 2, names.

Read on 2026-11-24 in the owner's Business Plus test organization ([references.md](references.md), rule 7), in a window 1440×803 CSS pixels, light theme. Nothing was said into a microphone: the browser's microphone permission for both sites was "ask", and it was left that way. Nothing was changed in the account.

## Where Google has a microphone, in this edition

| Product | What is there |
| --- | --- |
| Google Docs | Tools › Voice typing, ⌘+Shift+S on the Mac it was read on, opens a small palette over the page. Measured below |
| Google Chat, a space's composer | No dictation. The last icon of the composer's row, "Open recording menu", offers "Voice message" and "Video message": a recording that is sent as a message. Measured below |
| Ask Gemini in Chat | No microphone: the composer holds the Workspace tools button, the field, "Upload file" and "Send message" |
| Gemini in Docs, the side panel | No microphone: the composer holds the "Ask Gemini" field, a plus, one more icon button and the send arrow, as seen on the screen (the panel is a frame of its own and was not read) |
| The Gemini web app | Not read. On the first visit it shows a "Terms & Privacy" dialog with "No thanks" and "Use Gemini"; it was declined, since accepting terms in the account is the owner's choice |

## Voice typing in Google Docs

| Part | Google Docs |
| --- | --- |
| Menu entry | "Voice typing" with its shortcut at the right, a row 32px high in the Tools menu |
| Palette | 180×233, white, radius 12px, padding 4px 12px 12px, above the page at its top left (z-index 901); it does not dim or lock the document |
| Head | "Voice typing" 500 14px/20px Google Sans `#1f1f1f`; at the right "Voice typing help" and "Close", icon buttons 32×32, radius 16px, `#444746`, each in a 48px touch target |
| Microphone | A round button 96×96 on `#c2e7ff` with a 24px microphone in `#004a77`; its name is "Start dictation" and its tooltip "Start voice typing (⌘+Shift+S)" |
| Language | An outlined select 156×40 under the microphone, 1px `#747775`, radius 4px, 13px Roboto, showing the language in short ("English (US)"); its name is "Change dictation language" |
| While listening | Not read: it needs the microphone |

## The recording menu in Google Chat

| Part | Google Chat |
| --- | --- |
| Button | "Open recording menu", 32×32, radius 12px, `#444746`, the fifth icon of the row after Formatting options, Add emoji, Add GIF or Sticker and Upload file |
| Menu | 155×80, radius 16px, above the button: "Voice message" with a microphone and "Video message" with a camera, rows 32px high, 16px text |
| Recording | Not read: it needs the microphone |

## The workspace beside them

| Part | The workspace | Why it differs |
| --- | --- | --- |
| Where it is | A microphone in the composer's own row, one component for every composer | Docs puts dictation in a palette because its composer is the page; a message composer has a row for it, as the Gemini app has (requirements, section 2) |
| The button | 40×40, round, the icon in the text color; pressed, the primary color on the primary container. Its name is "Start voice input" and it carries the same shortcut as Docs, Ctrl+Shift+S and ⌘+Shift+S | Sizes and colors come from the interface pack's tokens. Docs' 96px button belongs to its palette, not to a row of 32px to 40px icons |
| What speaking makes | Text in the composer, sent or left for review | Google Chat's microphone records a voice message. In the workspace's Chat, the microphone records audio and its arrow switches to Dictate, which always leaves editable text. See [chat.md](chat.md#voice-messages) (V3) |
| Language | A settings menu beside the microphone holds the language, typed as a language tag, what ending does (review or send) and the seconds of silence that end it | Docs shows a select of languages under its microphone. A composer's row has no room for a select 156px wide; a list of languages to choose from is still missing here |
| While listening | A level meter, the elapsed time, the words as they come, then Cancel, Stop for review, and Send as the filled primary button | From the Gemini app as its published description gives it. Not compared on a screen: see below |
| Turned off | The button stays, disabled, with the reason as its tooltip and in the status line | VOI-010. What Docs shows when an administrator turns voice typing off was not read |
| Heard on the device | The same row and controls; the status line says "Listening on this device", or "Listening with this browser's speech service" where the organization allowed the browser maker's service | Google's products do not let an organization choose where speech is recognized, so they have nothing to say here. A person in an encrypted conversation is told that nothing leaves the device (VOI-032) |
| A language not on the device yet | In an encrypted conversation the button is disabled with "Speech recognition for en-US is not on this device yet. Download it in the voice input settings."; the settings menu then holds one more control, an outlined button 32px high with radius 16px and the label in the primary color, "Download speech recognition for en-US" | Chrome fetches a language's pack only when a page asks, and the page asks only when the person does. The button takes the interface pack's outline and primary tokens; no Google screen has this control |

## What is not compared

- **Any listening state.** Reading one means letting a Google page use the microphone of the owner's computer.
- **The Gemini web app's prompt box.** It opens only after its terms are accepted in the test account.
- **The states of an engine on the device** (V4). They are the listening states with another status text, and the download button in the settings menu; neither has a Google screen to be measured against, and none was opened for them. `tests/voice-device.spec.ts` holds them.

By [decision 0063](../decisions/0063-voice-listening-states-follow-the-design-standard.md) the listening and transcribing states follow the design standard instead: the interface pack's tokens, Material Design 3 where the tokens say nothing, and `tests/voice-composer.spec.ts` to hold them. A later reading is recorded here.
