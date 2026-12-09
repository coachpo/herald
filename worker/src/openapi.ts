import metadata from "../package.json" with { type: "json" };
import { buildOpenApi } from "./api.ts";

process.stdout.write(JSON.stringify(buildOpenApi(metadata.version), null, 2) + "\n");
