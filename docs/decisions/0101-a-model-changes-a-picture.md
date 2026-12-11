# 0101 What a model makes of a picture is a new picture in the same file, and only the asked part of it is kept

Date: 2026-12-11. Status: proposed with the image editor's step P1.4 ([#1273](https://github.com/dream-num/open-workspace/issues/1273)), for the owner to accept. Applies [decision 0054](0054-ai-features-are-turned-on.md) (off until an administrator turns it on, absent without a model), [decision 0016](0016-heavy-work-optional-and-queued.md) (heavy work is optional and queued) and [decision 0092](0092-image-editor-in-phase-1.md), point 6. Builds on [decision 0093](0093-one-drive-file-parts-and-one-picker.md) (a file's parts) and [decision 0100](0100-pictures-drawn-by-the-covers-service.md) (the picture renderer).

## Context

The image editor never redraws its source: a frame lies over it, so an edit can always be taken back. A model that removes a background or repaints a part answers new pixels. They have to live somewhere, the old ones have to stay, and what a model did must be told.

The image models an organization connects draw in a few shapes (OpenAI's: 1024 × 1024, 1536 × 1024, 1024 × 1536), take a mask as guidance, and may redraw what lies outside it. A picture is usually larger and of another proportion.

## Decision

1. **A change a model makes is a new source of the same image file.** It is a part of the file, and the content names the one that arrived as `original`, for good. Undo in the editor takes the change back as one step, and "Reset to the original picture" and `media.image.reset` return to the picture as it arrived. The content stays at version 2: `original` is left out where no model had a part, and whoever asks only for the result needs to know nothing of it.
2. **What is sent is the result as it is shown.** It is turned and cut to its frame first, so what a person cropped away never reaches a provider, and laid whole on a transparent canvas of the nearest shape. The answer is taken from the same place of the canvas. An answer of another shape is refused, since a place in it would mean nothing.
3. **Of a change to a part, only the part is kept.** The part is sent with room around it and a mask. Whatever the model drew outside is thrown away: the workspace lays the part back over the picture with a short soft edge, and every other pixel stays as it was, at the picture's own size up to 4096 pixels on a side. A change to the whole picture comes at the size the model draws.
4. **It needs a model and the covers service, and is absent without either.** The renderer draws what is sent and puts the answer in its place; the workspace's own process decodes no picture. The capabilities are then in no program's list, and the editor has no control, menu entry or notice for them.
5. **Two features, two uses.** Removing a background (`media.backgroundRemoval`) and changing a picture as someone describes (`media.imageEditing`, text in the picture included) are turned on apart, since a company may have a model for the one and not want the other. Both are uses of the kind `image` that say they send documents and typed words, so the organization's policy on private connections, its budgets, and the monthly allowance of images hold as for every other use.
6. **Sending a picture to a model is taking a copy of it.** It asks for the right to change the file and the right to take it out (`export`), so a label that forbids downloads forbids this too, for the owner as well. A protected file's picture is sent to no model.
7. **The new picture says what it is.** It carries the provenance and the visible mark the organization set (BP65), the file is recorded as containing AI-generated content, and what is exported from it passes that on.
8. **The work is one task** on the queue every task capability has. It can be cancelled, saves only at its end, and fails with `conflict` when the file was saved meanwhile. A renderer that is busy once the answer is in hand is asked again and the model is not; a task that runs again after a crash finds its change and asks no model twice. An allowance or a budget that is used up ends the task at once with the reason.

## Alternatives refused

- **A layer over the old picture.** It would keep both in one result and need a model of layers, with their order, visibility and blending, in the content, the renderer, the page and every reader. Google Pics keeps one picture too. The old picture stays one step back, which is what layers were wanted for here.
- **A new image file for each change.** Nothing would be lost and nothing shared either: comments, access, links and the file's place stay with the old one, and three tries leave four files.
- **The transparency of the answer laid on the original's pixels**, for a background. It would keep the subject at its full size and untouched. Image models redraw the subject a little and shift it, so the edge of the one would not be the edge of the other. With a model made for cutting out it is right, and can be added for one.
- **The model's answer as it is, for a part.** Models redraw faces, text and edges outside the mask. Keeping only the part is what makes "change the sky" not change the people.
- **Enlarging (2K and 4K) with the same use.** The image models behind the common interface draw at most 1536 pixels on a side, so they cannot enlarge a photograph. It needs a model made for it, with a use and an engine of its own, and is left for later ([PLAN.md](../../modules/media/PLAN.md)).
