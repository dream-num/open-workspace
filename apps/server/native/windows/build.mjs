import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stageRuntime } from "../runtime.mjs";

const source = dirname(fileURLToPath(import.meta.url));
const release = "https://github.com/winsw/winsw/releases/download/v2.14.0/";
const license = "https://raw.githubusercontent.com/winsw/winsw/v2.14.0/LICENSE.txt";

async function download(url, digest, file) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error("Cannot download the pinned WinSW file.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("WinSW checksum mismatch.");
  await writeFile(file, bytes);
}

export async function stageWindows(directory, tarball) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build the MSI on Windows x64 with Node 24.");
  const bundle = join(directory, "runtime");
  const version = await stageRuntime(bundle, tarball, "win32");
  await rename(join(bundle, "bin/node.exe"), join(directory, "node.exe"));
  await download(release + "WinSW.NET462.exe", "5099b87c7b2d8ec6441adc477aa9d82aa3cee132b6dd69f95682212ac3b61654", join(bundle, "OpenWorkspaceService.exe"));
  await download(license, "1cdf703c10a70e5973bf3acf2a5eeabe7746237155b92db2034aeae26fdf7802", join(bundle, "WINSW-LICENSE.txt"));
  await archiveWindows(directory);
  return version;
}

export async function archiveWindows(directory) {
  await rm(join(directory, "application.zip"), { force: true });
  const ps = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.IO.Compression.FileSystem;" +
    "[IO.Compression.ZipFile]::CreateFromDirectory($env:OW_ZIP_SOURCE,$env:OW_ZIP_TARGET,'Fastest',$false)"],
    { stdio: "inherit", env: { ...process.env, OW_ZIP_SOURCE: join(directory, "runtime"), OW_ZIP_TARGET: join(directory, "application.zip") } });
}

// Keep the MSI file table small. The service runs a versioned copy of every byte, including its SCM host.
export async function packWindows(directory, output, version, revision) {
  const [major, minor, patch] = version.split(".").map(Number);
  const build = patch * 100 + Number(revision);
  if (!/^\d+\.\d+\.\d+$/u.test(version) || !/^[1-9]\d?$/u.test(revision) || major > 255 || minor > 255 || build > 65535) throw new Error("The version exceeds Windows Installer's product version range.");
  const run = (bin, args) => execFileSync(bin, args, { cwd: directory, stdio: "inherit" });
  const wix = join(process.env.WIX ?? join(process.env["ProgramFiles(x86)"], "WiX Toolset v3.14"), "bin");
  const object = join(directory, "package.wixobj");
  run(join(wix, "candle.exe"), ["-nologo", "-arch", "x64", "-dProductVersion=" + [major, minor, build].join("."), "-dScripts=" + source, "-out", object, join(source, "package.wxs")]);
  await mkdir(output, { recursive: true });
  const file = join(output, `open-workspace-server-${version}-${revision}-x64.msi`);
  run(join(wix, "light.exe"), ["-nologo", "-sval", "-out", file, object]);
  return file;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { tarball: { type: "string" }, output: { type: "string" }, revision: { type: "string", default: "1" } } });
  if (!values.tarball || !values.output) throw new Error("Supply --tarball FILE --output DIRECTORY and optionally --revision NUMBER.");
  const work = await mkdtemp(join(tmpdir(), "ow-msi-"));
  try {
    const version = await stageWindows(work, resolve(values.tarball));
    console.log(await packWindows(work, resolve(values.output), version, values.revision));
  } finally { await rm(work, { recursive: true, force: true }); }
}
