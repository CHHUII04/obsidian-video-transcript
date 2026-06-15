import { copyFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const srcMain = join(root, "src", "main.js");
const outMain = join(root, "main.js");
const manifest = join(root, "manifest.json");
const dist = join(root, "dist");
const buildDist = process.argv.includes("--dist");

async function assertFile(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size === 0) {
    throw new Error(`Expected non-empty file: ${path}`);
  }
}

await assertFile(srcMain);
await assertFile(manifest);

const source = await readFile(srcMain, "utf8");
if (!source.includes("module.exports = class VideoTranscriptPlugin")) {
  throw new Error("src/main.js does not export the Obsidian plugin class.");
}

await copyFile(srcMain, outMain);

if (buildDist) {
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await copyFile(outMain, join(dist, "main.js"));
  await copyFile(manifest, join(dist, "manifest.json"));
  await copyFile(join(root, "README.md"), join(dist, "README.md"));
  await copyFile(join(root, "LICENSE"), join(dist, "LICENSE"));
}

console.log(buildDist ? "Built main.js and dist/ release files." : "Built main.js.");
