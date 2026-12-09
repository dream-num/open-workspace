// Verifies LK0 Section 1.5 (CHAT-129):
//  1. Every module that declares `resourceLinks` patterns has a server-side `RESOURCE_LINKS` resolver registration.
//  2. Every module that registers a `RESOURCE_LINKS` resolver has a test proving a restricted reader receives
//     `state: "restricted"` with no private metadata leaked.
//
// Usage: node --experimental-strip-types --no-warnings=ExperimentalWarning scripts/resource-links.mjs [root]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function walkFiles(dir, predicate) {
  const found = [];
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) found.push(...walkFiles(full, predicate));
    else if (predicate(full)) found.push(full);
  }
  return found;
}

const isCodeFile = (file) => /\.(ts|tsx|mjs)$/.test(file) && !file.endsWith(".test.ts") && !file.endsWith(".spec.ts");
const isTestFile = (file) => /\.(test|spec)\.(ts|tsx|mjs)$/.test(file);

export function verifyResourceLinks(root = defaultRoot) {
  const problems = [];
  const modulesDir = join(root, "modules");
  const apiTests = walkFiles(join(root, "apps", "api", "src"), isTestFile).map((file) => ({
    file,
    text: readFileSync(file, "utf8"),
  }));

  let declaredCount = 0;
  let resolverCount = 0;

  if (existsSync(modulesDir)) {
    for (const mod of readdirSync(modulesDir).sort()) {
      const modDir = join(modulesDir, mod);
      if (!statSync(modDir).isDirectory()) continue;

      const clientFiles = walkFiles(join(modDir, "client"), isCodeFile);
      const serverFiles = walkFiles(join(modDir, "server"), isCodeFile);
      const contractFiles = walkFiles(join(modDir, "contracts"), isCodeFile);
      const modTests = walkFiles(modDir, isTestFile);

      const hasDeclaration = [...clientFiles, ...serverFiles, ...contractFiles].some((file) => {
        const text = readFileSync(file, "utf8");
        return /\bresourceLinks\s*:/.test(text) || /\bregisterResourceLinks\s*\(/.test(text);
      });

      const hasResolver = serverFiles.some((file) => {
        const text = readFileSync(file, "utf8");
        return /\bRESOURCE_LINKS\b/.test(text) && /\.register\s*\(/.test(text);
      });

      if (hasDeclaration) declaredCount++;
      if (hasResolver) resolverCount++;

      if (hasDeclaration && !hasResolver) {
        problems.push(
          `modules/${mod}: declares resource link patterns without registering a RESOURCE_LINKS resolver in modules/${mod}/server/.`,
        );
      }

      if (hasResolver) {
        const moduleTestTexts = modTests.map((file) => readFileSync(file, "utf8"));
        const relevantApiTexts = apiTests
          .filter((entry) => entry.text.includes(`"${mod}.`) || entry.text.includes(`'${mod}.`) || entry.file.includes(mod))
          .map((entry) => entry.text);
        const hasRestrictedTest = [...moduleTestTexts, ...relevantApiTexts].some(
          (text) => /restricted/.test(text) && (/\bRESOURCE_LINKS\b/.test(text) || /resolve\s*\(/.test(text) || /link\.resolve/.test(text) || /resource-links/.test(text)),
        );
        if (!hasRestrictedTest) {
          problems.push(
            `modules/${mod}: registers a RESOURCE_LINKS resolver without a test verifying that a restricted reader receives "restricted" and nothing else.`,
          );
        }
      }
    }
  }

  return { ok: problems.length === 0, problems, declaredCount, resolverCount };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const root = process.argv[2] ? resolve(process.argv[2]) : defaultRoot;
  const result = verifyResourceLinks(root);
  if (!result.ok) {
    console.error("Resource links check failed:\n" + result.problems.map((p) => `  - ${p}`).join("\n"));
    process.exit(1);
  }
  console.log(`Resource links hold: ${result.declaredCount} declared modules, ${result.resolverCount} verified resolvers.`);
}
