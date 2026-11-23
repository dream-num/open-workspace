# 0058 Every agent has one living face, Gaze, moved by an open motion engine, and nobody changes it

Date: 2026-11-23. Status: accepted, by the owner's request of that day; point 1 amended by [decision 0060](0060-the-agents-face-can-be-adjusted.md): a person adjusts the face within the style; points 1 to 3 superseded by [decision 0061](0061-the-agents-face-is-an-open-bot-avatar.md), which takes another library for the face and its motion. Supersedes points 1, 2 and 4 of [decision 0043](0043-agent-faces-and-names.md); its point 3, on names, stands.

## Context

Decision 0043 gave each agent a still picture from five styles, drawn from a seed, which its person could draw again, restyle or replace with an upload, inside a ring that showed what the agent was doing. On 2026-11-23, with the first run meant to show an agent that lives in the workspace ([decision 0057](0057-first-run-led-by-the-agent.md)), the owner asked for a face that moves, named Awesome Agent Avatars with the style Gaze, and said that people should then not make the agent's face themselves, since no picture of their own would be as alive; people set their own picture, name and details, as they do.

Both were read the same day. Awesome Agent Avatars is a motion engine under the MIT license, in plain DOM and CSS, about 24 KB compressed and without dependencies of its own, published to npm; it moves a face through an agent's states (listening, thinking, speaking, searching, reading, working, needing its person, finished, failed, asleep among them), lets its eyes and head follow the pointer, pauses off screen and honors reduced motion ([its page](https://awesome-agent-avatars.stitchable.ai/)). Gaze is a DiceBear style by DiceBear under CC0 1.0, in `@dicebear/styles` 10.6, the package decision 0043 already chose: a pair of eyes on a colored body, drawn from a seed out of eleven silhouettes, eleven pairs of eyes and a palette of six ([its page](https://www.dicebear.com/styles/gaze/)).

## Decision

1. **One style for every agent: Gaze.** An agent's face is drawn from its id, so two agents differ in body, eyes and color without anyone choosing. Nobody draws again, picks a style or uploads a picture for an agent, neither its person nor an organization; the organization's own agent of WA5 has a Gaze face as well.
2. **It moves.** The motion engine drives the face from what the agent is doing, taken from its run's events: idle, listening, thinking, speaking, searching, reading, working, waiting for its person, finished, failed, asleep. Its eyes follow the pointer; the playful reactions to a click or a drag are on where the agent is met, the first run and its panel, and off in lists. This replaces the ring of decision 0043.
3. **A still twin.** Where nothing can move, mail, notifications, exports, an outside client, a system that asks for reduced motion, the same seed's Gaze picture is shown as SVG or as an image.
4. **Behind one component.** The page uses the engine only through a face component of the client core, loaded apart from the first script, so that the engine can be replaced in one place.
5. **A name and a character are still its person's to choose**, as decision 0043 and WSA-001 have them. People keep setting their own picture, name and details.

## Alternatives

- Keeping five styles, restyling and uploads. Not chosen, for the owner's reason: a picture someone uploads does not blink.
- Drawing a character of the project's own. Not chosen: Gaze is CC0, comes in a package already chosen, and the engine that moves it is MIT.
- A face in three dimensions. Not chosen: it would weigh many times more for a face that is mostly seen at 24 pixels.

## Consequences

- WSA-001 and WAT-01 change with version 1.6 of the Workspace Agent's requirements; the first run's SET-012 loses the choice of pictures.
- WA1 adds `awesome-agent-avatars` beside `@dicebear/core` and `@dicebear/styles`, at released versions, with their licenses in `docs/licenses.md`; only the Gaze style is imported.
- An agent is told from another by its face, its name and the "whose agent" that always follows the name.
