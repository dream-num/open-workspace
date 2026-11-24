# Client core: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become a package

1. Move `platform/client-core/src` into the package with an `exports` map; apps import from the package name
2. The size check keeps working on the first script

Proves: The 21 end-to-end tests and the size budget.

Can run beside: D1.

## W5: Follow capabilities

Needs: W5a of `modules/authorization`.

1. File actions, menus and the editor shell read the capabilities that come with each file
2. A disabled entry says what drew the line

Proves: AT-05 on the page.

Can run beside: W5b.

## W10: Embedding

Needs: W5, W6.

1. An entry for a file picker and one for an editor that take an embedded session and need no home page

The portal entries use a short-lived session for the selected files. The picker returns a Drive reference to its host. The editor opens the installed product directly and saves against the revision it read.

Acceptance: AT-02 in `tests/embed.spec.ts`. The visual reference comparison is tracked in [the picker measurements](../../docs/ui/drive.md#embedded-picker).

## V1 shared voice input

A composer passes its transcription use ID, editor reference and `onText` callback to `VoiceInput` from `@open-workspace/client-core/voice`. The callback receives the complete edited input, the ending (`send` or `review`) and the cursor. Copilot and Chat can attach their usual send paths in V2 and V3.

`tests/voice-composer.spec.ts` loads a production bundle in Chromium and streams synthetic microphone input through a composed Workspace server to a local speech provider. It checks permission denial and revocation, mixed Chinese and Latin text, keyboard actions, touch cancellation, silence, connection loss and the duration limit. The signed-in Google reference comparison at 1440 × 900 and 390 × 844 remains open.

VAT-18 was exercised on Ubuntu 24.04 with Orca 46.1, AT-SPI and headed Chrome 157. Native X11 keyboard input started and stopped recording, including after Chrome returned focus to the document body. Orca announced opening, listening, transcribing, review, cancellation, sending, the duration limit, network loss, microphone interruption or refusal, and refusal by configuration, policy or budget. The test used synthetic audio, a local provider and an emulated missing-device error. The trace includes the reader's actual speech output. [Reproducible qualification and job log](https://github.com/dream-num/open-workspace/actions/runs/45081356086/job/137390005509).

## V4 engines on the device

Needs: V1.

1. `voice/device.ts`: what this browser can recognize by itself for a language, fetching a language's pack when the person asks, and one session's recognition answered in the server's messages. Done
2. `voice/session.ts` takes a session the server gave to the device: no socket, no frame kept or sent, the same timer, meter, silence rule and longest duration, and the end reported for the audit. Done
3. `VoiceInput` sends the browser's recognizers with `models.voice.get` and the start, says where the person is heard, and offers the pack's download in its settings menu. Its props are unchanged. Done

`tests/voice-device.spec.ts` runs the test composer in Chromium with a stand-in for the browser's recognizer and a tone for the microphone, against a composed workspace server. It checks VAT-11 (an encrypted conversation's microphone disabled with the reason, then heard on the device with no socket for audio and no request carrying audio or a word, and the session in the audit), review, cancel, a recognizer that pauses and one that fails, the longest duration and the silence rule, the pack's download, the vendor's switch, a browser without a recognizer, and the two switches in Admin. No real recognizer and no maker's speech service is used: what Chrome's on-device recognizer does with a real voice was not tried.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## MW1: phone file lists

The file homes use the existing form-factor choice for a list-first layout, a persistent New action and a modal drawer. A person can open the template gallery from the drawer. Phone and desktop keep separate layout choices. The signed-in Google Docs, Sheets and Slides phone comparisons remain open in [#63](https://github.com/dream-num/open-workspace/issues/63).
