import { readFileSync } from "node:fs";
import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { flowDslVersion, type FlowDocument } from "@open-workspace/automation-contracts";
import type { JsonSchema } from "@open-workspace/core/capability";
import addFormats from "ajv-formats";
import { parse } from "yaml";

/** Database reads return fresh schema objects. Reuse validators by content and bound Ajv's own object cache too. */
export function inputValidators() {
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: false, addUsedSchema: false });
  const compiled = new Map<string, ValidateFunction>();
  const limit = 500;
  let attempts = 0;
  function validator(schema: JsonSchema) {
    const key = JSON.stringify(schema);
    const cached = compiled.get(key);
    if (cached) return cached;
    // Failed compilations can also retain a schema in Ajv.
    if (attempts >= limit) {
      ajv.removeSchema();
      attempts = 0;
    }
    attempts++;
    const valid = ajv.compile(schema);
    if (compiled.size >= limit) {
      const oldest = compiled.keys().next().value;
      if (oldest !== undefined) compiled.delete(oldest);
    }
    compiled.set(key, valid);
    return valid;
  }
  return { validator, errorsText: ajv.errorsText.bind(ajv) };
}

// The pinned upstream workflow schema contains only local references. Load and compile it once, independent of the network.
function compile() {
  const ajv = new Ajv2020({ strict: false, inlineRefs: false });
  addFormats.default(ajv);
  const source = readFileSync(new URL("./schema/workflow.yaml", import.meta.url), "utf8");
  return ajv.compile(parse(source));
}
let validate: ReturnType<typeof compile> | undefined;
export function workflowSchemaError(definition: FlowDocument): { pointer: string; message: string } | undefined {
  if (definition?.document?.dsl !== flowDslVersion) {
    return { pointer: "/document/dsl", message: `must be Open Workflow DSL ${flowDslVersion}` };
  }
  validate ??= compile();
  if (validate(definition)) return;
  // oneOf reports every alternative. Prefer the deepest failing field to a generic failure of the enclosing task.
  const error = validate.errors?.reduce((best, error) => error.instancePath.length > best.instancePath.length ? error : best);
  return { pointer: error?.instancePath || "/", message: error?.message || "does not match the pinned schema" };
}
