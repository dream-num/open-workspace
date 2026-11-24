# 0063 The voice input's listening states follow the design standard; Google's are not captured

Date: 2026-11-24. Status: accepted, by the owner's answer of that day. Applies point 2 of [decision 0062](0062-phone-layouts-follow-the-design-standard.md) to one more case.

## Context

The shared voice input (V1) was built and its acceptance scenarios pass as tests. What stayed open was the comparison with Google's products on a screen. On 2026-11-24 the idle states were read signed in to the Plus test organization and recorded in [ui/voice-input.md](../ui/voice-input.md): Voice typing in Google Docs and the recording menu of Google Chat. Two readings could not be made. A listening state needs a Google page to use the microphone of the owner's computer. The Gemini web app, the reference for the composer's listening state, opens only after its terms are accepted in the account. In this edition neither Ask Gemini in Chat nor Gemini's panel in Docs has a microphone at all.

Asked whether to arrange the two readings or to settle the listening states as the phone layouts were settled, the owner answered that the standard is enough and that they need not be measured.

## Decision

1. **The idle state is compared** with what was read, part by part, in [ui/voice-input.md](../ui/voice-input.md), each difference with its reason.
2. **The listening and transcribing states follow the design standard**: the interface pack's tokens for colors, type and shapes, and Material Design 3 where the tokens say nothing. Their shape, the level meter, the time, the words, then Cancel, Stop and Send with Send as the filled button, stays as [the design](../design/voice-input.md) describes it from the published descriptions of the Gemini app.
3. **`tests/voice-composer.spec.ts` holds them**, with the keyboard and screen reader cases. It replaces the side-by-side capture as the acceptance for these states.
4. **A later reading informs.** If the Gemini web app or a listening state is read one day, its measures are recorded in the same page, and the component follows them where they agree with the standard.

## Alternatives

- Reading both with the owner at the computer, to allow the microphone and accept the terms. Offered by the owner and not needed for the package; point 4 keeps the door open.
- Leaving V1 open until then. Not chosen: nothing in the code waits for it.

## Consequences

- V1 is done.
- The component has no list of languages to choose from, where Docs has a select. That is a function, not a measure, and is noted in [ui/voice-input.md](../ui/voice-input.md) for the package that mounts the voice input in Chat and in Copilot.
