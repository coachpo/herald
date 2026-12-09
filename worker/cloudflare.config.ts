import { bindings, defineConfig, triggers, type InferEnv } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const env = {
  // Synthetic ID only. No Cloudflare D1 database is provisioned for this Worker.
  DB: bindings.d1({ id: "00000000-0000-4000-8000-000000000001" }),
  HERALD_ADMIN_TOKEN: bindings.secret(),
  HERALD_INGEST_TOKEN: bindings.secret(),
  HERALD_ENCRYPTION_KEY: bindings.secret(),
};

export type Env = InferEnv<{ env: typeof env }>;

export default defineConfig({
  worker: {
    name: "herald-worker",
    entrypoint,
    compatibilityDate: "2026-12-07",
    env,
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*", "/health"],
    },
  },
});
