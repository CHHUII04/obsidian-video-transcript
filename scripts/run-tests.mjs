import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const testDir = join(root, "tests");
const entries = await readdir(testDir);
const tests = entries.filter((name) => name.endsWith(".test.js")).sort();

if (!tests.length) {
  throw new Error("No test files found.");
}

for (const test of tests) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(testDir, test)], {
      cwd: root,
      stdio: "inherit"
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${test} failed with exit code ${code}`));
    });
    child.on("error", reject);
  });
}
