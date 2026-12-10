// Verifies CAP-001 and CAP-002: a picture of the screen, a recording and a floating window are reached through
// platform/client-core alone, so that a desktop shell replaces three folders and nothing else.
//
// getDisplayMedia, MediaRecorder and the picture-in-picture calls may appear only under:
//   platform/client-core/src/capture, platform/client-core/src/recorder, platform/client-core/src/floating
//
// Usage: node scripts/capture.mjs [root]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const CAPTURE_HOMES = ["capture", "recorder", "floating"].map((folder) => `platform/client-core/src/${folder}/`);
export const CAPTURE_AREAS = ["platform", "modules", "apps", "interfaces", "protocols", "connectors"];
const CALLS = [
  [/\bgetDisplayMedia\b/, "getDisplayMedia"],
  [/\bnew\s+MediaRecorder\b|\bMediaRecorder\s*\.\s*isTypeSupported\b/, "MediaRecorder"],
  [/\bdocumentPictureInPicture\b/, "documentPictureInPicture"],
  [/\brequestPictureInPicture\b/, "requestPictureInPicture"],
];

function codeFiles(dir) {
  const found = [];
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...codeFiles(full));
    else if (/\.(ts|tsx|mjs)$/.test(entry) && !/\.(test|spec)\.(ts|tsx|mjs)$/.test(entry)) found.push(full);
  }
  return found;
}

/** Comments may name the calls: they explain why the call is elsewhere. */
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " ")).replace(/(^|[^:])\/\/[^\n]*/g, "$1");

export function verifyCapture(root = defaultRoot) {
  const problems = [];
  let files = 0;
  for (const area of CAPTURE_AREAS) {
    for (const file of codeFiles(join(root, area))) {
      const path = relative(root, file).split(sep).join("/");
      if (CAPTURE_HOMES.some((home) => path.startsWith(home))) continue;
      files++;
      const lines = withoutComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        for (const [pattern, name] of CALLS) {
          if (pattern.test(line)) problems.push(`${path}:${index + 1} calls ${name}; reach it through @open-workspace/client-core (capture, recorder or floating)`);
        }
      });
    }
  }
  return { problems, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { problems, files } = verifyCapture(process.argv[2] ? resolve(process.argv[2]) : defaultRoot);
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`Capture, recording and floating windows are reached through client-core alone (${files} files checked).`);
}
