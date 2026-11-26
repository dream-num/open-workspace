import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { hintFor, errorForChannel, errorBodySchema, errorCodes, isWorkspaceError, WorkspaceError } from "./errors.ts";

const valid = new Ajv().compile(errorBodySchema);

test("every refusal retains its code and message, with the way out for sign-in and disabled features", () => {
  for (const code of errorCodes) {
    const error = new WorkspaceError(code, "The request failed.");
    assert.ok(error instanceof Error && isWorkspaceError(error));
    assert.equal(error.code, code);
    const detail = code === "unauthenticated" ? { resolution: "sign_in" } : code === "not_enabled" ? { resolution: "not_enabled" } : undefined;
    assert.deepEqual(error.toBody(), { code, message: error.message, ...(detail && { detail }) });
    assert.ok(valid(error.toBody()));
  }
});

test("an invalid sheet exposes the field, available values and a lookup hint to an adapter", () => {
  const detail = { field: "sheet", allowed: ["January", "February"] };
  const hint = "Look up the workbook's sheets and select one of their names.";
  const guidance = { detail, hint, retryable: false, debug: "internal note" };
  const body = new WorkspaceError("invalid_input", "There is no sheet named March.", guidance).toBody();
  assert.deepEqual(body, { code: "invalid_input", message: "There is no sheet named March.", detail, hint, retryable: false });
  assert.ok(valid(JSON.parse(JSON.stringify(body))));
});

test("a retry delay is an optional whole number of seconds, including zero", () => {
  for (const retryAfter of [0, 15]) {
    const guidance = { retryable: true, retryAfter };
    const error = new WorkspaceError("rate_limited", "The queue is full.", guidance);
    guidance.retryAfter = -1;
    assert.deepEqual(error.toBody(), { code: "rate_limited", message: error.message, retryable: true, retryAfter });
    assert.ok(valid(error.toBody()));
  }
  for (const retryAfter of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new WorkspaceError("rate_limited", "Wait.", { retryAfter }), RangeError);
  }
});

test("the wire schema checks standard fields and accepts additive extensions", () => {
  const base = { code: "invalid_input", message: "Choose a sheet." };
  assert.ok(valid({ ...base, detail: "The flow step could not finish.", hint: "Read the run log." }));
  assert.ok(valid({ ...base, futureField: "available to a newer client" }));
  for (const fields of [{ code: "unknown" }, { message: 1 }, { detail: [] }, { hint: 6 }, { retryable: "no" }, { retryAfter: -1 }, { retryAfter: 0.5 }]) {
    assert.equal(valid({ ...base, ...fields }), false);
  }
  assert.equal(valid({ code: "conflict" }), false);
});

test("each protocol presents named capabilities in its own language and preserves explicit retry advice", () => {
  const hint = "Look up the sheets with `office.sheet.read`.";
  const error = new WorkspaceError("invalid_input", "Unknown sheet.", { hint, hintCapabilities: ["office.sheet.read"], detail: { field: "sheet" } });
  assert.deepEqual(errorForChannel(error, "http"), { ...error.toBody(), retryable: false });
  assert.equal(errorForChannel(error, "mcp").hint, "Look up the sheets with `office_sheet_read`.");
  assert.equal(errorForChannel(error, "cli").hint, "Look up the sheets with `open-workspace office sheet read`.");
  assert.equal(errorForChannel(new WorkspaceError("unavailable", "Temporary failure."), "cli").retryable, true);
  assert.equal(errorForChannel(new WorkspaceError("unavailable", "Permanent failure.", { retryable: false }), "cli").retryable, false);
});

test("domains and file names stay intact when a hint also references a capability", () => {
  const hint = "At `accounts.google.com`, open `budget.final.xlsx`, then call `office.sheet.read`.";
  assert.equal(hintFor(hint, "mcp", ["office.sheet.read"]), hint.replace("office.sheet.read", "office_sheet_read"));
  assert.equal(hintFor(hint, "cli", ["office.sheet.read"]), hint.replace("office.sheet.read", "open-workspace office sheet read"));
  assert.equal(hintFor(hint, "cli"), hint);
});

test("AGP-034 requires the deciding rule and level on a policy refusal", () => {
  const body = { code: "forbidden", message: "This rule forbids it." };
  assert.equal(valid({ ...body, detail: { resolution: "forbidden_by_policy", rule: "example", level: "organization" } }), true);
  assert.equal(valid({ ...body, detail: { resolution: "forbidden_by_policy" } }), false);
  assert.equal(valid({ ...body, detail: { resolution: "unknown" } }), false);
});
