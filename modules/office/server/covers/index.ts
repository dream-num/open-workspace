import { COVER_CROP, coverUnits, routes, type CoverUnit, type ModuleStatus } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import { Picture, type Capability } from "@open-workspace/server-core/capabilities";
import { WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { createCoverRenderer, isContentError } from "./renderer.ts";

/**
 * File covers: a picture of a file's first page, drawn from its saved content by Univer's render page
 * (pnpm build:render) in a headless browser. The page asks for one after a file was edited and left, and for
 * files whose cover is missing or older than their content.
 */
export const covers: ServerModule = {
  manifest: { id: "covers", version: "0.1.0", platform: 1 },
  start({ app, config, allow }) {
    const renderer = createCoverRenderer({ pageRoot: config.renderPage, license: config.browserLicense });

    app.post<{ Params: { unit: CoverUnit }; Body: Record<string, unknown> }>(routes.cover(":unit"), {
      preHandler: allow("read"),
      bodyLimit: WHOLE_FILE,
      schema: {
        summary: "Draw the first page of a file",
        description: `Takes a file's saved content and answers with a PNG. When only part of the picture is the cover, the ${COVER_CROP} header gives that part as left,top,width,height.`,
        tags: ["covers"],
        params: { type: "object", properties: { unit: { type: "string", enum: [...coverUnits] } }, required: ["unit"] },
        body: { type: "object" },
      },
    }, async (request, reply) => {
      try {
        const image = await renderer.render(request.params.unit, request.body);
        // The part of the picture that is the cover, when the renderer could only draw more than that.
        if (image.crop) reply.header(COVER_CROP, [image.crop.left, image.crop.top, image.crop.width, image.crop.height].join(","));
        return reply.type("image/png").send(Buffer.from(image.bytes));
      } catch (error) {
        // 422: this content cannot be drawn, so asking again is pointless. 503: the renderer had trouble (it
        // timed out or lost its browser) and the next request starts a fresh one.
        return reply.code(isContentError(error) ? 422 : 503).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    /** Why covers cannot be drawn here, for a person who can do something about it. */
    const missing = (reason: "page" | "browser" | undefined) => reason === "page"
      ? "File covers are off: run `pnpm build:render` once to build the render page."
      : "File covers are off: no Chrome, Chromium or Edge was found. Set UNIVER_RENDER_BROWSER to a browser executable.";

    const render: Capability<{ unit: CoverUnit; content: Record<string, unknown> }> = {
      definition: {
        id: "office.page.render", version: 1, module: "office", kind: "query", effect: "none", idempotent: true, openWorld: false,
        channels: ["http", "mcp", "cli"], execution: "inline", requires: { scopes: ["read"] },
        leftOut: { automation: "Not a step of flows: a flow's steps hand nothing on to one another, so a picture drawn in one would go nowhere." },
        description: "Draws the first page of a spreadsheet, document, presentation, whiteboard or smart table as a PNG, exactly as the editor shows it. Give the content as a Univer snapshot, the JSON drive.file.read answers with for an editor's file.",
        input: {
          type: "object", required: ["unit", "content"],
          properties: {
            unit: { type: "string", enum: [...coverUnits], description: "What the content is: sheet, doc, slide, board, or base for a smart table." },
            content: { type: "object", description: "The Univer snapshot to draw." },
          },
        },
        output: { type: "string", description: "A PNG picture." },
      },
      // It can run where covers can be drawn: the render page is built and a browser is there.
      async availability() {
        const { ready, reason } = await renderer.status();
        return ready ? { state: "ready" } : { state: "not_configured", reason: missing(reason) };
      },
      async run({ unit, content }) {
        try {
          return new Picture((await renderer.render(unit, content)).bytes, "image/png");
        } catch (error) {
          if (isContentError(error)) throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : String(error));
          throw new WorkspaceError("unavailable", error instanceof Error ? error.message : String(error));
        }
      },
    };

    return {
      capabilities: [render as Capability],
      status: (): Promise<ModuleStatus["covers"]> => renderer.status(),
      async notes() {
        const { ready, reason } = await renderer.status();
        return ready ? [] : [missing(reason)];
      },
      close: () => renderer.close(),
    };
  },
};
