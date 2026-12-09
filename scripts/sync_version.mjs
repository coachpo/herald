import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: { check } } = parseArgs({ options: { check: { type: "boolean" } } });
const version = readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim();
if (!version) throw new Error("VERSION is empty");

for (const path of ["frontend/package.json", "worker/package.json"]) {
  const file = new URL(`../${path}`, import.meta.url);
  const metadata = JSON.parse(readFileSync(file, "utf8"));
  if (typeof metadata.version !== "string") throw new Error(`Missing string version in ${path}`);
  if (metadata.version === version) continue;

  if (check) {
    console.error(`${path}: expected ${version}, found ${metadata.version}`);
    process.exitCode = 1;
  } else {
    metadata.version = version;
    writeFileSync(file, JSON.stringify(metadata, null, 2) + "\n");
  }
}

if (!process.exitCode) console.log(`Aligned version: ${version}`);
