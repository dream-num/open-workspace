import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { UniverInstanceType } from "@univerjs/core";
import type { IBoardData } from "@univerjs-pro/boards";
import { UniverCollabEndpoint } from "@univerjs-pro/collaboration-endpoint";
import { UniverExchangeEndpoint } from "@univerjs-pro/collaboration-exchange-endpoint";
import { UniverExchangeService } from "@univerjs-pro/collaboration-exchange-service";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { UniverFileEndpoint } from "@univerjs-pro/collaboration-file-endpoint";
import { UniverFileService } from "@univerjs-pro/collaboration-file-service";
import { UniverCollabService } from "@univerjs-pro/collaboration-service";
import { createNodeTransport } from "@univerjs-pro/collaboration-transport-node";
import { configureExchange, ExchangeFormat, exportToBuffer, getExportQuota } from "@univerjs-pro/exchange-node";
// Registers PDF conversion; without it PDF tasks fail with UNSUPPORTED_FORMAT.
import "@univerjs-pro/exchange-node/pdf";
import { routes, type ModuleStatus } from "@open-workspace/core/api";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { SettingError, WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { COLLABORATION_STORAGE } from "./storage.ts";

/**
 * Where the collaboration service works on open documents. Worker threads keep a heavy document from holding up the
 * server, and are the default. The server's own thread starts at once and uses less memory, which suits a small
 * deployment and the tests: a worker still loading its packages when the process ends takes Node down with it
 * (a Node 22 defect in loading ES modules from CommonJS, which termination interrupts).
 */
const settings: ConfigDefinition[] = [{
  key: "exchange.unitRuntime", version: 1, type: "enum", options: ["worker", "in-process"], label: "Where documents are worked on",
  description: "Where the collaboration service applies changes to open documents and exports read them: worker, in threads of their own, or in-process, in the server's own thread.",
  default: "worker", scopes: [], effect: "restart",
}, {
  key: "exchange.unitWorkers", version: 1, type: "integer", label: "Document threads",
  description: "How many threads work on documents when they are worked on in workers. 0 lets the collaboration service choose from the processors and memory there are.",
  default: 0, minimum: 0, maximum: 64, scopes: [], effect: "restart",
}];

/**
 * Office and PDF conversion. It assembles the Univer Server SDK the way the official exchange example does
 * (dream-num/univer-collaboration-examples, examples/exchange): a collaboration Service, a File Service that
 * keeps uploads and export results, and an Exchange Service that converts files in this process. The editors
 * reach it through the routes under /universer-api, which the SDK's endpoints define. The SDK keeps its records
 * with the database the deployment chose (storage.ts); uploads and results are files in the data directory.
 */
export const exchange: ServerModule = {
  manifest: { id: "exchange", version: "0.1.0", platform: 1, requires: [COLLABORATION_STORAGE, CONFIGURATION], configuration: settings },
  async start({ app, http, config, identify, allow }, services) {
    const storage = services.get(COLLABORATION_STORAGE);
    const configuration = services.get(CONFIGURATION);
    const workers = await configuration.value<number>("exchange.unitWorkers") ?? 0;
    const runtime = await configuration.value<string>("exchange.unitRuntime") === "in-process"
      ? { execution: { mode: "in-process" as const } }
      : { execution: { mode: "worker" as const, ...(workers ? { workerCount: workers } : {}) } };
    // The folder sits directly in the data directory, where it was before the server had modules.
    await mkdir(config.data, { recursive: true });

    // The SDKs are handed the license here, the deployment's own or the development one that comes with
    // the repository.
    const { license, licenseKey, development } = config.serverLicense;
    const refused = await configureExchange({ license, licenseKey }).then(() => undefined,
      (error: unknown) => (error as { code?: string }).code ?? (error instanceof Error ? error.message : String(error)));
    // A deployment's own pair that the SDK refuses was typed wrong, and is put right before anything runs.
    if (refused && !development) throw new SettingError(`The Univer license in UNIVER_LICENSE and UNIVER_LICENSE_KEY was not accepted (${refused}). Correct the pair, or remove both to use the development license.`);
    // The development license is refused only when its files are damaged. A copy of the repository still
    // starts then: files are edited and kept as before, and exports run on the free tier.
    if (refused) await configureExchange({});
    const service = new UniverCollabService({ dbAdapter: storage.database, runtime, ...(refused ? {} : { license, licenseKey }) });
    const fileService = new UniverFileService({
      database: storage.files,
      blobStore: new LocalFileBlobStore({ directory: resolve(config.data, "files") }),
    });
    // Exports materialize documents where the collaboration service works on them.
    const exchangeService = new UniverExchangeService({ collabService: service, fileService, runtime });
    const transport = createNodeTransport();
    // The SDK's routes are told who is asking the same way the workspace's own are.
    transport.use(async (context, next) => {
      const principal = await identify(context.incomingMessage);
      if (!principal) {
        context.response.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "Sign in to use the workspace." }));
        return;
      }
      context.userID = principal.user.id;
      await next();
    });
    transport.useUpgrade(async (context, next) => {
      if (!await identify(context.incomingMessage)) return context.reject(401, "Sign in to use the workspace.");
      await next();
    });
    transport.register(new UniverCollabEndpoint(service));
    // Exchange stores its source files and results through File: register File first.
    transport.register(new UniverFileEndpoint(fileService));
    transport.register(new UniverExchangeEndpoint(exchangeService));
    transport.attach(http);

    // The Exchange Service does not accept boards yet, so this one conversion calls exchange-node itself:
    // the board's active page becomes one editable slide. It counts against the same export quota.
    // The schema lets any object through; whether it is a whiteboard is for the converter to say.
    app.post<{ Body: IBoardData }>(routes.boardExport, {
      preHandler: allow("read"),
      bodyLimit: WHOLE_FILE,
      schema: {
        summary: "Export a whiteboard as PowerPoint",
        description: "Takes a whiteboard's saved content and answers with a .pptx file holding its active page as one slide.",
        tags: ["exchange"],
        body: { type: "object" },
      },
    }, async (request, reply) => {
      try {
        const pptx = await exportToBuffer(request.body, { type: UniverInstanceType.UNIVER_BOARD, format: ExchangeFormat.PPTX });
        return reply.type("application/vnd.openxmlformats-officedocument.presentationml.presentation").send(Buffer.from(pptx));
      } catch (error) {
        return reply.code(422).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    return {
      // The editors ask this before they offer import and export. The license itself never leaves the server.
      async status(): Promise<ModuleStatus["exchange"]> {
        const quota = await getExportQuota().catch(() => undefined);
        return { licensed: quota?.licenseStatus === "valid", exportQuota: quota ?? null };
      },
      // A license that is in order needs no word.
      notes() {
        const { status, expiresAt } = service.license;
        if (!refused && status === "valid") return [];
        const state = refused ? `not accepted (${refused})` : status === "expired" ? `expired${expiresAt ? ` since ${expiresAt.slice(0, 10)}` : ""}` : "not accepted";
        return [development
          ? `The Univer development license that comes with the repository is ${state}, so exports run on the free tier. Run \`pnpm license:sync\` for the current one and start the server again.`
          : `The Univer license in UNIVER_LICENSE and UNIVER_LICENSE_KEY is ${state}, so exports run on the free tier.`];
      },
      async close() {
        // Disposed in reverse order of assembly, as the Server SDK asks. The storage is the server entry's, and
        // is closed after the modules.
        await transport.dispose();
        await exchangeService.dispose();
        await fileService.dispose();
        await service.dispose();
      },
    };
  },
};
