import { fileURLToPath } from "node:url";
import { runNode } from "./run-node.ts";

const compiler = fileURLToPath(new URL("bin/tsrs", import.meta.resolve("tsrs/package.json")));
const typescript = ["--experimental-strip-types", "--no-warnings=ExperimentalWarning"];

// The production build needs the same generated modules and web type check as the full check.
runNode("scripts/modules.mjs");
runNode(compiler, "--noEmit");
if (process.argv[2] === "--web") process.exit(0);

runNode(compiler, "-p", "tsconfig.server.json");
runNode("scripts/boundaries.mjs");
runNode(...typescript, "scripts/migrations.mjs", "--check");
runNode(...typescript, "scripts/schema-snapshot.mjs", "--check");
runNode(...typescript, "scripts/capabilities.mjs", "--parity", "--contracts");
runNode(...typescript, "scripts/anchors.mjs");
runNode(...typescript, "scripts/resource-links.mjs");
runNode("scripts/capture.mjs");
runNode("scripts/interface-isolation.mjs");
runNode("scripts/docs.mjs");
runNode("scripts/licenses.mjs");
runNode("scripts/messages.mjs");
runNode("interfaces/tools/tokens.mjs");
