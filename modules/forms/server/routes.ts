import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { buildPrefillQuery, respondentPath, type FormAnswers, type PublicChallengeSubmission } from "@open-workspace/forms-contracts";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { ServerContext } from "@open-workspace/server-core/module";
import { parseTrustedProxies } from "@open-workspace/server-core/transport";
import { extractClientIp } from "./challenge.ts";
import type { FormsService } from "./service.ts";

/*
 * Forms HTTP routes (BP56 C.3):
 * - Unauthenticated public endpoints (`/workspace-api/forms/public/:token`, `/challenge`, `/responses`):
 *   strictly enforce org policy, BP30 sensitivity labels, mandatory sign-in rules, trusted-proxy IP rate
 *   limits, and local challenge verification. Never expose responses, editor emails, or internal IDs.
 * - Authenticated file upload endpoint (`/workspace-api/forms/:formId/uploads`):
 *   validates audience, guest policy, size limit, malware scanner, and stores into owner Drive folder.
 * - Authenticated prefill link builder (`/workspace-api/forms/:formId/prefill`).
 */

const HTTP_STATUS: Record<ErrorCode, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  precondition_failed: 412,
  unsupported: 415,
  not_enabled: 403,
  not_configured: 503,
  unavailable: 503,
  rate_limited: 429,
  internal: 500,
};

function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  reply.header("Cache-Control", "no-store");
  if (isWorkspaceError(error) && error.code !== "internal") {
    const body = error.toBody();
    const code = HTTP_STATUS[error.code] ?? 500;
    if (body.retryAfter !== undefined) reply.header("Retry-After", String(body.retryAfter));
    return reply.code(code).send(body);
  }
  request.log.error(error, "Unhandled forms route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

export function registerFormsRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  trustedProxies: readonly string[];
  service: FormsService;
  blobs?: BlobStorage;
}) {
  const { app, allow, service } = options;
  const isTrustedProxy = parseTrustedProxies(options.trustedProxies);
  const ipOf = (request: FastifyRequest) => extractClientIp(request.raw, isTrustedProxy);

  // Display the current form's pictures with the same authentication as the form itself.
  for (const external of [false, true]) {
    const path = external ? "public/:id" : ":id";
    app.get<{ Params: { id: string; name: string } }>(`${API}/forms/${path}/pictures/:name`, {
      ...(!external && { preHandler: allow("read") }),
      schema: { tags: ["forms"], summary: "Read a picture displayed on a form" },
    }, async (request, reply) => {
      try {
        const { id, name } = request.params;
        const part = await service.picture(external ? { token: id, ip: ipOf(request) } : {
          context: contextFor(request.principal!, "http", randomUUID()), id,
        }, name);
        if (!part || !options.blobs) throw new WorkspaceError("not_found", "Picture not found.");
        return reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff")
          .type(part.mediaType).send(await options.blobs.read(part.key));
      } catch (error) {
        return sendError(request, reply, error);
      }
    });
  }

  app.get<{ Params: { token: string } }>(`${API}/forms/public/:token`, {
    schema: {
      summary: "Read a published public form without signing in",
      tags: ["forms"],
      params: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 1 } } },
    },
  }, async (request, reply) => {
    try {
      return await service.getPublicForm(request.params.token, ipOf(request));
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { token: string } }>(`${API}/forms/public/:token/challenge`, {
    bodyLimit: 16 * 1024,
    schema: {
      summary: "Issue a local verification challenge for a public form",
      tags: ["forms"],
      params: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 1 } } },
    },
  }, async (request, reply) => {
    try {
      return await service.issuePublicChallenge(request.params.token, ipOf(request));
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { token: string };
    Body: { answers?: FormAnswers; respondentInputEmail?: string; challenge?: PublicChallengeSubmission };
  }>(`${API}/forms/public/:token/responses`, {
    bodyLimit: 256 * 1024,
    schema: {
      summary: "Submit an unauthenticated response to a published public form",
      tags: ["forms"],
      params: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 1 } } },
      body: {
        type: "object",
        required: ["answers"],
        properties: {
          answers: { type: "object" },
          respondentInputEmail: { type: "string" },
          challenge: {
            type: "object",
            properties: { nonce: { type: "string" }, token: { type: "string" }, answer: { type: "string" } },
          },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const requestId = (request.headers["x-request-id"] as string | undefined) ?? randomUUID();
      return await service.submitPublicResponse({
        publicToken: request.params.token,
        answers: request.body?.answers ?? {},
        respondentInputEmail: request.body?.respondentInputEmail,
        challenge: request.body?.challenge,
        clientIp: ipOf(request),
        requestId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { formId: string };
    Body: { questionId: string; fileName: string; mediaType?: string; contentBase64: string };
  }>(`${API}/forms/:formId/uploads`, {
    preHandler: allow("write"),
    // Align body limit with the 100 MB policy hard cap plus base64 (+33%) and JSON envelope overhead.
    bodyLimit: 140 * 1024 * 1024,
    schema: {
      summary: "Upload a file for a form file_upload question into the form owner's Drive folder",
      tags: ["forms"],
      params: { type: "object", required: ["formId"], properties: { formId: { type: "string", minLength: 1 } } },
      body: {
        type: "object",
        required: ["questionId", "fileName", "contentBase64"],
        properties: {
          questionId: { type: "string", minLength: 1 },
          fileName: { type: "string", minLength: 1 },
          mediaType: { type: "string" },
          contentBase64: { type: "string", minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const context = contextFor(request.principal!, "http", (request.headers["x-request-id"] as string | undefined) ?? randomUUID());
      const cleaned = typeof request.body.contentBase64 === "string"
        ? request.body.contentBase64.replace(/[\r\n\s]/g, "")
        : "";
      if (!cleaned.length || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
        throw new WorkspaceError("invalid_input", "contentBase64 must be valid base64-encoded file bytes.");
      }
      const bytes = Buffer.from(cleaned, "base64");
      return await service.uploadFormFile(context, {
        formId: request.params.formId,
        questionId: request.body.questionId,
        fileName: request.body.fileName,
        mediaType: request.body.mediaType || "application/octet-stream",
        bytes,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { formId: string };
    Body: { values: Record<string, string | number | string[]> };
  }>(`${API}/forms/:formId/prefill`, {
    preHandler: allow("read"),
    schema: {
      summary: "Build a prefilled query link for chosen visible questions of a form",
      tags: ["forms"],
      params: { type: "object", required: ["formId"], properties: { formId: { type: "string", minLength: 1 } } },
      body: { type: "object", required: ["values"], properties: { values: { type: "object" } } },
    },
  }, async (request, reply) => {
    try {
      const context = contextFor(request.principal!, "http", (request.headers["x-request-id"] as string | undefined) ?? randomUUID());
      const info = await service.getForm(context, request.params.formId);
      const source = info.form ?? info.respondentForm;
      if (!source) throw new WorkspaceError("not_found", "Form not found.");
      const publishing = info.form
        ? info.form.publishing
        : {
            audience: { kind: "organization" as const },
            collectIdentity: info.respondentForm!.collectIdentity,
            anonymousInternal: info.respondentForm!.anonymousInternal,
            limitOneResponse: info.respondentForm!.limitOneResponse,
            allowEditAfterSubmit: info.respondentForm!.allowEditAfterSubmit,
            acceptingResponses: info.respondentForm!.acceptingResponses,
            notifyOwners: false,
            ...(info.respondentForm!.prefillableQuestionIds !== undefined
              ? { prefillableQuestionIds: info.respondentForm!.prefillableQuestionIds }
              : {}),
          };
      const query = buildPrefillQuery({ questions: source.questions, publishing }, request.body.values ?? {});
      const baseHash = info.form ? respondentPath(info.form) : `#/forms/${encodeURIComponent(source.id)}/respond`;
      return { query, url: query ? `${baseHash}?${query}` : baseHash };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });
}
