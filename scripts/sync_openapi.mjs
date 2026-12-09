import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: { check } } = parseArgs({ options: { check: { type: "boolean" } } });
const generator = new URL("../worker/src/openapi.ts", import.meta.url);
const output = new URL("../docs/openapi.yaml", import.meta.url);
const generated = execFileSync(process.execPath, [fileURLToPath(generator)]);
const aligned = existsSync(output) && generated.equals(readFileSync(output));

if (check) {
  if (aligned) {
    console.log("docs/openapi.yaml matches the Worker schema");
  } else {
    console.error("docs/openapi.yaml is out of date; run node scripts/sync_openapi.mjs");
    process.exitCode = 1;
  }
} else if (!aligned) {
  writeFileSync(output, generated);
  console.log("Generated docs/openapi.yaml");
}
