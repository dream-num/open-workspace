# 0060 A person adjusts their agent's face within the one style; only pictures of their own are out

Date: 2026-11-23. Status: accepted, by the owner's clarification of that day; point 1 superseded by [decision 0061](0061-the-agents-face-is-an-open-bot-avatar.md), which names what is adjusted on the new face. Amends point 1 of [decision 0058](0058-the-agents-face-is-gaze-and-alive.md); the rest of it stands.

## Context

Decision 0058 read the owner's request as "nobody changes an agent's face": every agent got the one style, Gaze, as drawn from its seed. The owner then said the request had been put too briefly and showed the style's own controls: a shape, a body color from a palette, the eyes, their spacing in five steps, their color in two, a draw at random and a reset. Those are meant to be the person's. What is out is a picture someone uploads, or another style, because neither would be alive.

## Decision

1. **The style is fixed, its options are the person's.** An agent starts with the Gaze face drawn from its id. Its person changes the shape, the color, the eyes, their spacing and their color, draws at random, and resets to the first one. Every result is a Gaze face, so every one moves.
2. **No upload and no other style**, for a person and for an organization alike. The organization's own agent of WA5 is adjusted the same way by its administrators.
3. **Where it is done.** In the agent's introduction of the first run, as a small set of controls beside the face, and afterwards in the agent's settings. A change shows at once on the living face.

## Consequences

- WSA-001 and WAT-01 change with version 1.7 of the Workspace Agent's requirements; SET-012 and SUT-05 with version 1.2 of the first run's.
- The chosen options are kept with the agent and drawn again from them, on the server for the still picture and in the page for the living one.
