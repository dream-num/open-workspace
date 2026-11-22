import { COVER_CROP, coverUnits, routes, type CoverUnit, type ModuleStatus } from "@open-workspace/core/api";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { Picture, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { createCoversClient, CoverRefused } from "./client.ts";

/**
 * File covers: a picture of a file's first page, drawn from its saved content by the covers service, the optional
 * service under services/covers that runs Univer's render page in a headless Chromium (decision 0016). The workspace
 * reaches it by its address and carries no browser itself. The page asks for a cover after a file was edited and
 * left, and for files whose cover is missing or older than their content; without the service, files show a plain
 * page in their place.
 */
const settings: ConfigDefinition[] = [{
  key: "covers.serviceUrl", version: 1, type: "url", label: "Covers service",
  description: "The address of the service that draws file covers, such as http://covers:3020 (services/covers). Without it, files show a plain page where their cover would be.",
  scopes: [], effect: "restart",
}, {
  key: "covers.serviceToken", version: 1, type: "secret", label: "Covers service token",
  description: "The bearer token the covers service asks for, when it is started with one (its COVERS_TOKEN).",
  scopes: [], effect: "restart",
}];

/** Why covers cannot be drawn here, for a person who can do something about it. */
const missing = (reason: ModuleStatus["covers"]["reason"]) => reason === "service"
  ? "File covers are off: no covers service is reachable. Start services/covers and set WORKSPACE_COVERS_SERVICE_URL to its address; until then files show a plain page."
  : reason === "page"
    ? "File covers are off: the covers service has no render page. Run `pnpm build:render` and give the service the dist-render folder."
    : "File covers are off: the covers service found no Chrome, Chromium or Edge. Set UNIVER_RENDER_BROWSER for the service.";

export const covers: ServerModule = {
  manifest: { id: "covers", version: "0.1.0", platform: 1, optional: [CONFIGURATION], configuration: settings },
  async start({ app, config, allow }, services) {
    const configuration = services.find(CONFIGURATION);
    const url = await configuration?.value<string>("covers.serviceUrl");
    const token = await configuration?.secret("covers.serviceToken");
    const client = createCoversClient({ url: url || undefined, token: token || undefined, license: config.browserLicense });

    app.post<{ Params: { unit: CoverUnit }; Body: Record<string, unknown> }>(routes.cover(":unit"), {
      preHandler: allow("read"),
      bodyLimit: WHOLE_FILE,
      schema: {
        summary: "Draw the first page of a file",
        description: `Takes a file's saved content and answers with a PNG, drawn by the covers service. When only part of the picture is the cover, the ${COVER_CROP} header gives that part as left,top,width,height.`,
        tags: ["covers"],
        params: { type: "object", properties: { unit: { type: "string", enum: [...coverUnits] } }, required: ["unit"] },
        body: { type: "object" },
      },
    }, async (request, reply) => {
      try {
        const image = await client.render(request.params.unit, request.body);
        if (image.crop) reply.header(COVER_CROP, image.crop);
        return reply.type("image/png").send(Buffer.from(image.bytes));
      } catch (error) {
        // 422: this content cannot be drawn, so asking again is pointless. 503: the service is not there or busy.
        const content = error instanceof CoverRefused && error.content;
        if (!content && error instanceof CoverRefused && error.retryAfter) reply.header("Retry-After", String(error.retryAfter));
        return reply.code(content ? 422 : 503).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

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
      // It can run where covers can be drawn: the covers service is set, reachable and ready.
      async availability() {
        const { ready, reason } = await client.status();
        return ready ? { state: "ready" } : { state: reason === "service" && !url ? "not_configured" : "unavailable", reason: missing(reason) };
      },
      async run({ unit, content }) {
        try {
          return new Picture((await client.render(unit, content)).bytes, "image/png");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new WorkspaceError(error instanceof CoverRefused && error.content ? "invalid_input" : "unavailable", message);
        }
      },
    };

    return {
      capabilities: [render as Capability],
      status: (): Promise<ModuleStatus["covers"]> => client.status(),
      async notes() {
        const { ready, reason } = await client.status();
        return ready ? [] : [missing(reason)];
      },
    };
  },
};
