import { COVER_CROP, coverUnits, routes, type CoverUnit, type ModuleStatus } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import { Picture, type Capability } from "@open-workspace/server-core/capabilities";
import { WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { coverClient } from "./client.ts";

/**
 * The workspace sends the saved snapshot to the deployment's optional cover service. The page asks for one after a file was edited and left, and for
 * files whose cover is missing or older than their content.
 */
export const covers: ServerModule = {
  manifest: { id: "covers", version: "0.1.0", platform: 1 },
  start({ app, config, allow }) {
    const renderer = coverClient(config.coversUrl);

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
        if (image.crop) reply.header(COVER_CROP, image.crop);
        // A cover shows what a file holds: no cache keeps it for anyone after access is taken away (ENT-012).
        return reply.type("image/png").header("Cache-Control", "private, no-store").send(image.bytes);
      } catch (error) {
        // 422: this content cannot be drawn, so asking again is pointless. 503: the renderer had trouble (it
        // timed out or lost its browser) and the next request starts a fresh one.
        return reply.code(error instanceof WorkspaceError && error.code === "invalid_input" ? 422 : 503).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    /** Why covers cannot be drawn here, for a person who can do something about it. */
    const missing = (reason: ModuleStatus["covers"]["reason"]) => {
      if (reason === "unconfigured") return "Set WORKSPACE_COVERS_URL to connect the optional cover service.";
      if (reason === "page") return "The cover service needs its built render page.";
      if (reason === "browser") return "The cover service needs a Chromium browser.";
      return "The cover service is unavailable.";
    };

    const render: Capability<{ unit: CoverUnit; content: Record<string, unknown> }> = {
      definition: {
        id: "office.page.render", version: 1, module: "office", kind: "query", effect: "none", idempotent: true, openWorld: false,
        acts: [{ act: "preview", resource: "office.input", reaches: ["outside"] }],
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
        return ready ? { state: "ready" } : { state: reason === "unavailable" ? "unavailable" : "not_configured", reason: missing(reason) };
      },
      async run({ unit, content }) {
        return new Picture((await renderer.render(unit, content)).bytes, "image/png");
      },
    };

    return {
      capabilities: [render as Capability],
      status: (): Promise<ModuleStatus["covers"]> => renderer.status(),
      async notes() {
        const { ready, reason } = await renderer.status();
        return ready ? [] : [missing(reason)];
      },
    };
  },
};
