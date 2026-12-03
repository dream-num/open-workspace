import { spawnSync } from "node:child_process";

// The recorder image accepts only an archive with two runnable tools and a known build configuration.
for (const tool of ["ffmpeg", "ffprobe"]) {
  const version = spawnSync(tool, ["-version"], { encoding: "utf8" });
  const configuration = spawnSync(tool, ["-hide_banner", "-buildconf"], { encoding: "utf8" });
  if (version.status !== 0 || !version.stdout?.startsWith(tool + " version ") ||
      configuration.status !== 0 || !configuration.stdout?.includes("configuration:")) {
    console.error(`The recorder needs a working ${tool} that reports its version and build configuration.`);
    process.exit(1);
  }
  if (/--enable-(gpl|nonfree)\b/.test(configuration.stdout)) {
    console.error(`${tool} is configured with GPL or nonfree components.`);
    process.exit(1);
  }
}
