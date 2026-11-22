import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { flowDslVersion, type FlowDocument } from "@open-workspace/automation-contracts";
import addFormats from "ajv-formats";
import { parse } from "yaml";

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
