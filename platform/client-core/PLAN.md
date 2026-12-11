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

## U2: What a pack is built against

Needs: U1, W1.

1. `ui/arrange.ts`: the catalog of an editor's commands, its own arrangement, and placing by another with the problems found. `editor/arrangement.ts` asks the pack when an editor opens. Done
2. `frames/`: the places of the bar, the editor and the home, and Google's layout as the platform's frames, filled by `home/ProductBar.tsx`, `editor/Editor.tsx` and `home/ProductHome.tsx`. Done; Drive's bar is drawn by Drive
3. `skin.ts`: the components' class names and data attributes, with `skin.test.ts`. Done
4. `interface.ts`: `InterfacePack`, `INTERFACE_CONTRACT`, `installPack`, `currentPack`, `loadSkinPart` (`skin.parts`). Done
5. Google's frames, shell/home stylesheets and all seven chunk-loaded component skins (`editor`, `sharing`, `people`, `panels`, `embed`, `voice`, `knowledge`) move into the pack `google`; the client core keeps the places, frames of its own without a layout (`frames/own.tsx`), `base.css` (with the print-restriction rule) and the non-Google `setup/setup.css`. Done
6. `navigation.ts`: the entries the launcher, the product homes' drawer and Drive's side navigation and New menu offer, placed by the pack's `arrange.navigation`. Done, with `navigation.test.ts` and `apps/web/src/navigation.test.ts`

Done. `ui/arrange.test.ts`, `interface.test.ts`, `navigation.test.ts`, `skin.test.ts` and `direction.test.ts` pass in Node; `pnpm build` keeps the entry script at 4.3 KB gzip; unchanged Chrome Playwright specs (`drive`, `home`, `editors`, `design-tokens`, `languages`, `brand`, `sharing`, `embed`, `people`, `extensions`, `mobile`, `voice-device`, `chat-recipients`) pass.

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

## G5 text, direction and fonts

Needs: G1 and G3.

1. `text.ts`: names isolated where they are drawn and inside messages, key handlers that wait for a composition to end, names limited in graphemes, the order and the search of names by `platform/intl` (`names.ts`). Done, in the shell, the editor shell, the toolbar, the Share dialog, the product homes and the embedded picker
2. Logical sides in every stylesheet of this part but `voice/`, the icons that point along the reading direction mirrored, and `direction.ts` with the test that keeps it so. Done
3. `fonts.ts`: the fonts per script behind the interface pack's own, from sets the application registers or a manifest the deployment's page names. Done with a controlled manifest and a real same-origin font in desktop Chrome. Selection of additional bundled packages remains open ([DESIGN.md](DESIGN.md#open)).

`text.test.ts`, `names.test.ts`, `direction.test.ts` and `fonts.test.ts` run in Node, the last against a stand-in for the few things of a browser it touches. `tests/text.spec.ts` holds GAT-23 to GAT-26 and the fonts on the built page, in Drive: the GAT-32 case records the [system glyphs actually rendered offline](../../docs/parity/release-languages.md#offline-fonts-and-reconnection) and loads the recovered font without reopening the page. Composition is driven through Chrome's `Input.imeSetComposition`; a real input method on a real keyboard, Safari's order of events, and a screen in Arabic or Persian were not tried.

## OD1: A file's parts for the page

Needs: the contracts of `platform/core` (`file-parts.ts`); Drive's routes.

1. `storage/parts.ts`: listing, reading and adding parts through the page's own way of asking the server, handed in so that the file is tested without a browser. Done
2. `storage.ts`: `putFilePart`, `readFilePart`, `listFileParts`, `filePartUrl`, `partsHere`; `FileStore.parts` on the server's store alone. Done

Proves: the requests the page makes and the refusals it passes on, in `src/storage/parts.test.ts`; the routes themselves in `apps/api/src/file-parts.test.ts`.

Leaves for OD2: the editors and the image editor as the first callers.

## OD2, step 1: A save names the parts its content uses

Needs: `FILE_PARTS_USED_FIELD` of `platform/core`; Drive's content route.

1. `storage/parts.ts`: `SaveOptions` and `savedBody`, the body of the page's save with `parts` only when the editor gave them. Done
2. `storage.ts`: `saveContent(id, snapshot, preview, options)`; `FileStore.save` takes the options, and the browser's own store ignores them. Done

Proves: the body with and without parts, in `src/storage/parts.test.ts`; what the server does with it in `apps/api/src/file-parts-unused.test.ts`.

Leaves for OD2's next steps: the image editor as the first caller.

## OD3: The shared picker and the dialog of who cannot open a file

Needs: the contracts of `platform/core` (`file-sending.ts`); Drive's `drive.file.access.check`.

1. `files/picker-logic.ts`: what each tab shows and what may be chosen, by the options. Done
2. `files/FilePicker.tsx`: the dialog, its tabs, search, folders, Upload into the app's folder. Done
3. `files/FileAccessDialog.tsx`: who cannot open which file; share with a role within what the sender may give, go on, or cancel; `driveAccessCheck`, `shareThroughDrive` and `needsAccessDialog`. Done
4. A side-by-side comparison with Google's file picker in the Business Plus test organization, recorded in `docs/ui/drive.md`. Planned: it needs the owner's signed-in browser.

Proves: `src/files/picker-logic.test.ts`, `src/files/access-logic.test.ts`; on the page, `tests/file-picker.spec.ts` (Chat, with the keyboard, the options and a phone's width), `tests/mail.spec.ts` and `tests/mail-core.spec.ts` (Mail), `tests/copilot.spec.ts` (Copilot).

Leaves for OD4: the other apps, Office's Insert › Image from Drive, and mentions in documents through the dialog.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## MW1: phone file lists

The file homes use the existing form-factor choice for a list-first layout, a persistent New action and a modal drawer. A person can open the template gallery from the drawer. Phone and desktop keep separate layout choices. The signed-in Google Docs, Sheets and Slides phone comparisons remain open in [#63](https://github.com/dream-num/open-workspace/issues/63).
