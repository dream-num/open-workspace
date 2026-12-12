// Installations without Cargo may use the matching release asset. Never load a partial download.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { asset, engineFilename, engines, hostPlatform, platforms, root } from "./engines.mjs";

const platform = hostPlatform();
const cache = join(root, ".data/engines-cache");
const optional = process.argv.includes("--optional");
for (const engine of engines()) {
  const filename = engineFilename(engine, platform);
  if (!platforms.includes(platform) || existsSync(join(root, engine.dir, filename))) continue;
  const file = join(cache, asset(engine, platform));
  if (optional && (process.env.CI || process.env.npm_config_offline === "true" || existsSync(file))) continue;
  const require = createRequire(join(root, engine.dir, "package.json"));
  try { require.resolve(engine.npmPrefix + "-" + platform + "/package.json"); continue; } catch { /* Try the release cache. */ }
  const temporary = file + "." + randomUUID();
  try {
    const signal = AbortSignal.timeout(optional ? 5000 : 60_000);
    const release = await fetch("https://api.github.com/repos/dream-num/open-workspace/releases/latest", { signal });
    if (!release.ok) throw new Error("release unavailable");
    const entry = (await release.json()).assets.find(value => value.name === asset(engine, platform));
    if (!entry?.digest?.startsWith("sha256:")) throw new Error("matching verified binary unavailable");
    const response = await fetch(entry.browser_download_url, { signal });
    if (!response.ok) throw new Error("asset unavailable");
    const bytes = Buffer.from(await response.arrayBuffer());
    if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== entry.digest) throw new Error("invalid checksum");
    await mkdir(cache, { recursive: true });
    await writeFile(temporary, bytes, { flag: "wx" });
    if (engine.kind === "binary" && process.platform !== "win32") await chmod(temporary, 0o755);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    if (!optional) throw error;
    console.warn("Optional " + engine.name + " engine unavailable. Using the built-in fallback.");
  }
}
